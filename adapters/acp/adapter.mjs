// VibeMission ACP HostAdapter — implements HostAdapter / DispatchPort / ObservePort
// per core/types/ports.d.ts and docs/adapter-acp.md.
//
// Translation only, zero business logic:
//  - dispatch.create()    -> initialize + session/new + async session/prompt
//  - dispatch.send()      -> async session/prompt on existing sessionId
//  - dispatch.interrupt() -> session/cancel
//  - observe.subscribe()  -> ACP session/update & session/request_permission -> HostEvent

import { resolveAcpConfig } from './presets.mjs';
import { createAcpClient } from './client.mjs';

/**
 * Create a HostAdapter backed by any ACP-compatible coding agent.
 * @param {string | Parameters<typeof resolveAcpConfig>[0]} configInput
 */
export function createAcpAdapter(configInput) {
  const cfg = resolveAcpConfig(configInput);
  const client = createAcpClient({
    command: cfg.command,
    args: cfg.args,
    cwd: cfg.cwd,
    env: cfg.env,
    requestTimeoutMs: cfg.requestTimeoutMs,
  });

  /** @type {Set<(e: import('../../core/types/ports.d.ts').HostEvent) => void>} */
  const listeners = new Set();
  /** @type {Map<string, { ref: { host: string, sessionId: string, workspace?: string }, settled: boolean, activePrompt: Promise<void>|null }>} */
  const sessions = new Map();
  /** @type {Set<() => void>} */
  const settleWaiters = new Set();

  function emit(kind, ref, detail) {
    const event = { kind, ref, ts: Date.now(), ...(detail !== undefined ? { detail } : {}) };
    for (const fn of listeners) {
      try { fn(event); } catch { /* listener errors must not crash adapter */ }
    }
    if (kind === 'stopped' || kind === 'failed') {
      const entry = sessions.get(ref.sessionId);
      if (entry) entry.settled = true;
      for (const wake of settleWaiters) wake();
    }
  }

  // Translate ACP streaming updates -> HostEvent(activity)
  client.onNotification(({ method, params }) => {
    if (method !== 'session/update') return;
    const sid = params?.sessionId;
    const entry = sid ? sessions.get(sid) : null;
    if (!entry) return;
    const update = params?.update ?? params;
    const summary = typeof update?.sessionUpdate === 'string'
      ? update.sessionUpdate
      : (typeof update?.text === 'string' ? update.text.slice(0, 120) : 'update');
    emit('activity', entry.ref, summary);
  });

  // Translate ACP permission requests -> HostEvent(waiting_on_user).
  // Hard guardrail (docs/adapters.md): never silently auto-approve permissions.
  client.onRequest(({ method, params }) => {
    if (method !== 'session/request_permission') return;
    const sid = params?.sessionId;
    const entry = sid ? sessions.get(sid) : null;
    if (!entry) return;
    const title = params?.toolCall?.title ?? params?.reason ?? 'permission required';
    emit('waiting_on_user', entry.ref, String(title));
  });

  // Unexpected subprocess exit marks all unsettled sessions as failed
  client.onExit(({ code, signal, stderr }) => {
    const detail = `process exited (code=${code}, signal=${signal})${stderr ? `: ${stderr.slice(0, 200)}` : ''}`;
    for (const entry of sessions.values()) {
      if (!entry.settled) emit('failed', entry.ref, detail);
    }
  });

  function launchPrompt(entry, text) {
    entry.settled = false;
    entry.activePrompt = client
      .prompt({ sessionId: entry.ref.sessionId, text })
      .then((res) => {
        const stopReason = res?.stopReason ?? 'end_turn';
        emit('stopped', entry.ref, `stopReason=${stopReason}`);
      })
      .catch((err) => {
        if (!entry.settled) emit('failed', entry.ref, err?.message ?? String(err));
      });
  }

  /** @type {import('../../core/types/ports.d.ts').DispatchPort} */
  const dispatch = {
    async create(spec) {
      await client.initialize();
      const created = await client.newSession({ cwd: spec.workspace ?? cfg.cwd });
      const sessionId = created?.sessionId;
      if (!sessionId) throw new Error('ACP session/new response missing sessionId');

      const ref = Object.freeze({
        host: cfg.id,
        sessionId,
        workspace: spec.workspace ?? cfg.cwd,
      });
      const entry = { ref, settled: false, activePrompt: null };
      sessions.set(sessionId, entry);
      emit('session_started', ref, spec.title);

      // Fire prompt asynchronously so entry conversation is never blocked
      if (spec.prompt) launchPrompt(entry, spec.prompt);
      return ref;
    },

    async send(ref, message) {
      const entry = sessions.get(ref.sessionId);
      if (!entry) return { ok: false, message: `unknown ACP session: ${ref.sessionId}` };
      launchPrompt(entry, message);
      return { ok: true, message: 'dispatched via session/prompt' };
    },

    async wait(refs, mode = 'any', timeoutMs = 30_000) {
      const check = () => {
        const done = refs.filter((r) => sessions.get(r.sessionId)?.settled);
        if (mode === 'all') return done.length === refs.length ? done : null;
        return done.length > 0 ? done : null;
      };
      const immediate = check();
      if (immediate) return { settled: immediate, timedOut: false };

      return new Promise((resolve) => {
        const onWake = () => {
          const hit = check();
          if (hit) {
            clearTimeout(timer);
            settleWaiters.delete(onWake);
            resolve({ settled: hit, timedOut: false });
          }
        };
        const timer = setTimeout(() => {
          settleWaiters.delete(onWake);
          resolve({ settled: refs.filter((r) => sessions.get(r.sessionId)?.settled), timedOut: true });
        }, timeoutMs);
        settleWaiters.add(onWake);
      });
    },

    async interrupt(ref) {
      const entry = sessions.get(ref.sessionId);
      if (!entry) return { ok: false, message: `unknown ACP session: ${ref.sessionId}` };
      client.cancel({ sessionId: ref.sessionId });
      return { ok: true, message: 'sent session/cancel' };
    },
  };

  /** @type {import('../../core/types/ports.d.ts').ObservePort} */
  const observe = {
    subscribe(handler) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  };

  return {
    id: cfg.id,
    capabilities() {
      return { dispatch: 'cli', observe: true, surface: null };
    },
    dispatch,
    observe,
    close: () => client.close(),
  };
}
