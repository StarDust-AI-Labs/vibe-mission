import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../../core/src/store.mjs';
import { buildTools } from '../../core/src/tools.mjs';
import { createAcpAdapter } from '../../adapters/acp/adapter.mjs';
import { createSessionHub } from '../session-hub.mjs';
import { createBoardServer } from '../server.mjs';

let dir;
let store;
let server;
let port;
let hub;

function createMockAcpScript(baseDir) {
  const p = join(baseDir, 'mock-acp.mjs');
  writeFileSync(p, `
import { createInterface } from 'node:readline';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let seq = 0;
const pending = new Map();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  const m = JSON.parse(t);
  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
  if (m.method === 'session/new') {
    seq += 1;
    return send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'live_sess_' + seq } });
  }
  if (m.method === 'session/prompt') {
    const sid = m.params.sessionId;
    const text = m.params.prompt?.[0]?.text ?? '';
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'echo:' + text } } });
    if (text.includes('HOLD')) {
      pending.set(sid, m.id);
      return;
    }
    setTimeout(() => send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }), 15);
    return;
  }
  if (m.method === 'session/cancel') {
    const id = pending.get(m.params.sessionId);
    if (id !== undefined) {
      pending.delete(m.params.sessionId);
      send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
    }
  }
});
`);
  return p;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vm-board-live-'));
  store = openStore(join(dir, 'tasks.sqlite'));
  hub = createSessionHub();
  server = createBoardServer(store, { sessionHub: hub });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});

afterEach(async () => {
  hub.close();
  await new Promise((r) => server.close(r));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test('board server exposes live SSE stream, send steering, and interrupt wired to ACP adapter', async () => {
  const { handlers } = buildTools(store);
  const { task } = handlers.task_create({ title: '实时抽屉联调', keywords: ['drawer'] });
  handlers.task_update({ id: task.id, status: 'running' });

  const script = createMockAcpScript(dir);
  const adapter = createAcpAdapter({ id: 'codex-mock', command: process.execPath, args: [script] });

  try {
    const ref = await adapter.dispatch.create({ title: task.title, prompt: 'HOLD initial', workspace: dir });
    hub.attach(task.id, { adapter, ref });

    // 1. /api/task reports live.interactive = true
    const detail = await (await fetch(`http://127.0.0.1:${port}/api/task?id=${task.id}`)).json();
    assert.equal(detail.live.interactive, true);
    assert.equal(detail.live.host, 'codex-mock');

    // 2. Open SSE /api/task/stream and verify init + live events on send & interrupt
    const ac = new AbortController();
    const sseResp = await fetch(`http://127.0.0.1:${port}/api/task/stream?id=${task.id}`, { signal: ac.signal });
    assert.equal(sseResp.status, 200);
    assert.match(sseResp.headers.get('content-type') ?? '', /text\/event-stream/);

    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const readUntil = async (needle, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (!buf.includes(needle) && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      assert.ok(buf.includes(needle), `expected SSE stream to contain ${needle}, got: ${buf}`);
    };

    await readUntil('event: init');

    // 3. POST /api/task/send steers the live ACP session and logs audit event
    const sendRes = await fetch(`http://127.0.0.1:${port}/api/task/send?id=${task.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'switch to plan B' }),
    });
    assert.equal(sendRes.status, 200);
    await readUntil('echo:switch to plan B');

    // 4. POST /api/task/interrupt cancels the live ACP session and logs audit event
    const stopRes = await fetch(`http://127.0.0.1:${port}/api/task/interrupt?id=${task.id}`, { method: 'POST' });
    assert.equal(stopRes.status, 200);
    await readUntil('user_interrupt');

    ac.abort();

    const { events } = handlers.task_query({ id: task.id, events_limit: 20 });
    const kinds = events.map((e) => e.kind);
    assert.ok(kinds.includes('session_message'), 'send logged in ledger events');
    assert.ok(kinds.includes('session_interrupt'), 'interrupt logged in ledger events');
  } finally {
    adapter.close();
  }
});

test('read-only task without live session degrades gracefully (interactive=false, 409 on send/interrupt)', async () => {
  const { handlers } = buildTools(store);
  const { task } = handlers.task_create({ title: '只读任务', keywords: ['ro'] });

  const detail = await (await fetch(`http://127.0.0.1:${port}/api/task?id=${task.id}`)).json();
  assert.equal(detail.live.interactive, false);

  const sendRes = await fetch(`http://127.0.0.1:${port}/api/task/send?id=${task.id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'hi' }),
  });
  assert.equal(sendRes.status, 409);

  const stopRes = await fetch(`http://127.0.0.1:${port}/api/task/interrupt?id=${task.id}`, { method: 'POST' });
  assert.equal(stopRes.status, 409);

  const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  assert.ok(html.includes('id="drawer"'));
  assert.ok(html.includes('/api/task/stream'));
});
