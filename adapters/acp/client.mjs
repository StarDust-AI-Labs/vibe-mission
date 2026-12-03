// VibeMission ACP adapter — minimal zero-dependency JSON-RPC 2.0 stdio client.
// Speaks Agent Client Protocol (ACP v1): initialize, session/new, session/prompt,
// session/cancel, inbound session/update notifications, and session/request_permission.

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const PROTOCOL_VERSION = 1;

/**
 * Create a lightweight stdio JSON-RPC 2.0 client for an ACP agent subprocess.
 * @param {{ command: string, args?: string[], cwd?: string, env?: Record<string, string>, requestTimeoutMs?: number }} opts
 */
export function createAcpClient(opts) {
  const { command, args = [], cwd, env = {}, requestTimeoutMs = 30_000 } = opts;

  let child = null;
  let rl = null;
  let nextId = 1;
  let initialized = false;
  let closed = false;

  /** @type {Map<number, { resolve: Function, reject: Function, timer: NodeJS.Timeout }>} */
  const pending = new Map();
  /** @type {Set<(msg: { method: string, params: any }) => void>} */
  const notificationHandlers = new Set();
  /** @type {Set<(req: { id: number|string, method: string, params: any, respond: (res: any) => void, reject: (code: number, msg: string) => void }) => void>} */
  const requestHandlers = new Set();
  /** @type {Set<(info: { code: number|null, signal: string|null, stderr: string }) => void>} */
  const exitHandlers = new Set();
  let stderrBuf = '';

  function sendJson(obj) {
    if (!child || !child.stdin || child.stdin.destroyed) {
      throw new Error('ACP subprocess stdin is not writable');
    }
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  function handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return; // ignore non-JSON diagnostic noise on stdout
    }

    // Response to our outbound request
    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) {
        const err = new Error(msg.error.message ?? `ACP RPC error ${msg.error.code}`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        waiter.reject(err);
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }

    // Inbound server-initiated request (e.g. session/request_permission)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      let replied = false;
      const respond = (result) => {
        if (replied || closed) return;
        replied = true;
        sendJson({ jsonrpc: '2.0', id: msg.id, result });
      };
      const reject = (code, message) => {
        if (replied || closed) return;
        replied = true;
        sendJson({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
      };
      for (const fn of requestHandlers) {
        try { fn({ id: msg.id, method: msg.method, params: msg.params ?? {}, respond, reject }); }
        catch { /* handler error isolated */ }
      }
      return;
    }

    // Inbound notification (e.g. session/update)
    if (typeof msg.method === 'string') {
      for (const fn of notificationHandlers) {
        try { fn({ method: msg.method, params: msg.params ?? {} }); }
        catch { /* handler error isolated */ }
      }
    }
  }

  function start() {
    if (child) return;
    closed = false;
    stderrBuf = '';
    child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stderr?.on('data', (chunk) => {
      stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-4000);
    });
    rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', handleLine);

    child.on('exit', (code, signal) => {
      const err = new Error(`ACP process exited (code=${code}, signal=${signal})`);
      for (const [id, waiter] of pending) {
        clearTimeout(waiter.timer);
        waiter.reject(err);
        pending.delete(id);
      }
      child = null;
      initialized = false;
      for (const fn of exitHandlers) {
        try { fn({ code, signal, stderr: stderrBuf }); }
        catch { /* isolated */ }
      }
    });
  }

  function request(method, params = {}) {
    if (!child) start();
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`ACP request timeout (${requestTimeoutMs}ms): ${method}`));
      }, requestTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        sendJson({ jsonrpc: '2.0', id, method, params });
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(e);
      }
    });
  }

  async function initialize(clientInfo = { name: 'vibemission', version: '0.7.0' }) {
    if (!child) start();
    if (initialized) return { alreadyInitialized: true };
    const res = await request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo,
    });
    initialized = true;
    return res;
  }

  async function newSession({ cwd: sessionCwd, mcpServers = [] } = {}) {
    if (!initialized) await initialize();
    return request('session/new', {
      cwd: sessionCwd ?? cwd ?? process.cwd(),
      mcpServers,
    });
  }

  function prompt({ sessionId, text }) {
    return request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text }],
    });
  }

  function cancel({ sessionId }) {
    // ACP supports session/cancel as notification or request; send notification so it never hangs.
    if (!child) return;
    sendJson({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
  }

  function close() {
    closed = true;
    if (rl) { try { rl.close(); } catch { /* ignore */ } rl = null; }
    if (child) {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      child = null;
    }
    initialized = false;
    for (const [id, waiter] of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('ACP client closed'));
      pending.delete(id);
    }
  }

  return {
    start,
    initialize,
    newSession,
    prompt,
    cancel,
    close,
    onNotification(fn) { notificationHandlers.add(fn); return () => notificationHandlers.delete(fn); },
    onRequest(fn) { requestHandlers.add(fn); return () => requestHandlers.delete(fn); },
    onExit(fn) { exitHandlers.add(fn); return () => exitHandlers.delete(fn); },
    get isRunning() { return child !== null; },
  };
}
