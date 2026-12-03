// VibeMission board — lightweight in-memory live session hub (zero dependencies).
// Bridges HostAdapter (e.g. adapters/acp) sessions to board/server.mjs so users
// can inspect real-time task streams, send steering messages, or interrupt runs
// directly from the board drawer without vendor-specific sidebar lock-in.

const MAX_BUFFER = 200;

export function createSessionHub() {
  /** @type {Map<number, { adapter: any, ref: any, unsub: Function, buffer: any[] }>} */
  const attached = new Map();
  /** @type {Map<number, Set<(ev: any) => void>>} */
  const subscribers = new Map();

  function broadcast(taskId, ev) {
    const entry = attached.get(taskId);
    if (entry) {
      entry.buffer.push(ev);
      if (entry.buffer.length > MAX_BUFFER) entry.buffer.shift();
    }
    const subs = subscribers.get(taskId);
    if (!subs) return;
    for (const fn of subs) {
      try { fn(ev); } catch { /* isolate listener failure */ }
    }
  }

  /**
   * Bind a live HostAdapter session to a ledger task id.
   * @param {number} taskId
   * @param {{ adapter: { observe?: { subscribe: Function }, dispatch?: { send: Function, interrupt: Function } }, ref: { host: string, sessionId: string, workspace?: string } }} binding
   */
  function attach(taskId, { adapter, ref }) {
    detach(taskId);
    const buffer = [];
    const unsub = adapter?.observe?.subscribe
      ? adapter.observe.subscribe((ev) => {
          if (ev?.ref?.sessionId !== ref.sessionId) return;
          broadcast(taskId, { kind: ev.kind, ts: ev.ts ?? Date.now(), detail: ev.detail ?? '' });
        })
      : () => {};
    attached.set(taskId, { adapter, ref, unsub, buffer });
    broadcast(taskId, { kind: 'attached', ts: Date.now(), detail: `${ref.host}:${ref.sessionId}` });
    return () => detach(taskId);
  }

  function detach(taskId) {
    const prev = attached.get(taskId);
    if (!prev) return;
    try { prev.unsub(); } catch { /* ignore */ }
    attached.delete(taskId);
  }

  function getState(taskId) {
    const entry = attached.get(taskId);
    if (!entry) return { interactive: false, events: [] };
    return {
      interactive: Boolean(entry.adapter?.dispatch?.send),
      host: entry.ref.host,
      sessionId: entry.ref.sessionId,
      events: [...entry.buffer],
    };
  }

  function subscribe(taskId, fn) {
    let set = subscribers.get(taskId);
    if (!set) {
      set = new Set();
      subscribers.set(taskId, set);
    }
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) subscribers.delete(taskId);
    };
  }

  async function send(taskId, message) {
    const entry = attached.get(taskId);
    if (!entry || !entry.adapter?.dispatch?.send) {
      return { ok: false, status: 409, message: 'no live session attached for this task' };
    }
    const ack = await entry.adapter.dispatch.send(entry.ref, message);
    broadcast(taskId, { kind: 'user_message', ts: Date.now(), detail: message });
    return { ok: Boolean(ack?.ok), status: ack?.ok ? 200 : 500, message: ack?.message ?? 'sent' };
  }

  async function interrupt(taskId) {
    const entry = attached.get(taskId);
    if (!entry || !entry.adapter?.dispatch?.interrupt) {
      return { ok: false, status: 409, message: 'no live session attached for this task' };
    }
    const ack = await entry.adapter.dispatch.interrupt(entry.ref);
    broadcast(taskId, { kind: 'user_interrupt', ts: Date.now(), detail: 'interrupt requested' });
    return { ok: Boolean(ack?.ok), status: ack?.ok ? 200 : 500, message: ack?.message ?? 'interrupted' };
  }

  function close() {
    for (const id of [...attached.keys()]) detach(id);
    subscribers.clear();
  }

  return { attach, detach, getState, subscribe, send, interrupt, close };
}
