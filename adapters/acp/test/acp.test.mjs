import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAcpConfig, ACP_PRESETS } from '../presets.mjs';
import { createAcpAdapter } from '../adapter.mjs';

function createMockAcpServer(dir) {
  const scriptPath = join(dir, 'mock-acp-server.mjs');
  writeFileSync(scriptPath, `
import { createInterface } from 'node:readline';

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let seq = 0;
const pendingPrompts = new Map();

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    seq += 1;
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_sess_' + seq } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? '';

    if (text.includes('CRASH')) {
      process.exit(2);
    }
    if (text.includes('NEED_PERM')) {
      send({ jsonrpc: '2.0', id: 9001, method: 'session/request_permission', params: { sessionId: sid, toolCall: { title: 'Run shell rm -rf' } } });
      setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }), 40);
      return;
    }
    if (text.includes('WAIT_CANCEL')) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk' } } });
      pendingPrompts.set(sid, msg.id);
      return;
    }

    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call' } } });
    setTimeout(() => {
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }, 20);
    return;
  }
  if (msg.method === 'session/cancel') {
    const sid = msg.params.sessionId;
    const reqId = pendingPrompts.get(sid);
    if (reqId !== undefined) {
      pendingPrompts.delete(sid);
      send({ jsonrpc: '2.0', id: reqId, result: { stopReason: 'cancelled' } });
    }
  }
});
`);
  return scriptPath;
}

test('resolveAcpConfig resolves built-in codex / claude-code / gemini-cli presets and custom commands', () => {
  assert.ok(ACP_PRESETS.codex);
  const codex = resolveAcpConfig('codex');
  assert.equal(codex.id, 'codex');
  assert.equal(codex.command, 'codex-acp');

  const custom = resolveAcpConfig({ id: 'my-agent', command: 'node', args: ['agent.mjs'] });
  assert.equal(custom.id, 'my-agent');
  assert.deepEqual(custom.args, ['agent.mjs']);

  assert.throws(() => resolveAcpConfig('nonexistent'), /Unknown ACP preset/);
});

test('ACP adapter end-to-end: create session, stream activity, send follow-up, wait settles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vm-acp-'));
  const script = createMockAcpServer(dir);
  const adapter = createAcpAdapter({ id: 'codex-mock', command: process.execPath, args: [script] });

  const events = [];
  const unsub = adapter.observe.subscribe((e) => events.push(e));
  assert.deepEqual(adapter.capabilities(), { dispatch: 'cli', observe: true, surface: null });

  try {
    const ref = await adapter.dispatch.create({ title: 'build feature', prompt: 'hello', workspace: dir });
    assert.equal(ref.host, 'codex-mock');
    assert.equal(ref.sessionId, 'acp_sess_1');

    const w1 = await adapter.dispatch.wait([ref], 'all', 3000);
    assert.equal(w1.timedOut, false);
    assert.equal(w1.settled.length, 1);

    // Follow-up turn via dispatch.send
    const ack = await adapter.dispatch.send(ref, 'follow-up');
    assert.equal(ack.ok, true);
    const w2 = await adapter.dispatch.wait([ref], 'all', 3000);
    assert.equal(w2.timedOut, false);

    const kinds = events.map((e) => e.kind);
    assert.ok(kinds.includes('session_started'));
    assert.ok(kinds.includes('activity'));
    assert.ok(kinds.includes('stopped'));
  } finally {
    unsub();
    adapter.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ACP permission request translates to waiting_on_user (never auto-approved)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vm-acp-perm-'));
  const script = createMockAcpServer(dir);
  const adapter = createAcpAdapter({ id: 'codex-mock', command: process.execPath, args: [script] });

  const events = [];
  adapter.observe.subscribe((e) => events.push(e));
  try {
    const ref = await adapter.dispatch.create({ title: 'perm check', prompt: 'NEED_PERM', workspace: dir });
    await adapter.dispatch.wait([ref], 'all', 3000);
    const permEv = events.find((e) => e.kind === 'waiting_on_user');
    assert.ok(permEv, 'expected waiting_on_user event');
    assert.match(permEv.detail, /Run shell rm -rf/);
  } finally {
    adapter.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ACP interrupt sends session/cancel and settles cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vm-acp-cancel-'));
  const script = createMockAcpServer(dir);
  const adapter = createAcpAdapter({ id: 'codex-mock', command: process.execPath, args: [script] });

  const events = [];
  adapter.observe.subscribe((e) => events.push(e));
  try {
    const ref = await adapter.dispatch.create({ title: 'long job', prompt: 'WAIT_CANCEL', workspace: dir });
    await new Promise((r) => setTimeout(r, 30));
    const ack = await adapter.dispatch.interrupt(ref);
    assert.equal(ack.ok, true);
    const w = await adapter.dispatch.wait([ref], 'all', 3000);
    assert.equal(w.timedOut, false);
    const stopEv = events.find((e) => e.kind === 'stopped');
    assert.match(stopEv.detail, /cancelled/);
  } finally {
    adapter.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ACP subprocess crash emits failed event and unblocks wait', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vm-acp-crash-'));
  const script = createMockAcpServer(dir);
  const adapter = createAcpAdapter({ id: 'codex-mock', command: process.execPath, args: [script] });

  const events = [];
  adapter.observe.subscribe((e) => events.push(e));
  try {
    const ref = await adapter.dispatch.create({ title: 'crash job', prompt: 'CRASH', workspace: dir });
    const w = await adapter.dispatch.wait([ref], 'all', 3000);
    assert.equal(w.timedOut, false);
    const failEv = events.find((e) => e.kind === 'failed');
    assert.ok(failEv, 'expected failed event on crash');
  } finally {
    adapter.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
