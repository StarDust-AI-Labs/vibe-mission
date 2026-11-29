import { randomUUID } from 'node:crypto';
import { DECISION_WORDS, URGENT_WORDS } from './entry-rules.mjs';
import { Codes, TaskPierError } from './errors.mjs';
import { parseTaskRef } from './format.mjs';
import { percentile } from './metrics.mjs';
import { TERMINAL_STATUSES } from './state-machine.mjs';

const CONTEXT_MS = 15 * 60_000;
const CLAIM_MS = 60_000;
const ACK_MS = 3_000;
const DELIVERY_MS = 60_000;
const NEW_TASK = /^(?:另外|顺便|新任务|换一件事|另一件事|重新开一个)/;
const FOLLOWUP = /^(?:只(?:改|做|看|保留|调整)|先只|刚才|接着|继续|再改|再补|改成|换成|补一句|这版|这条|还是(?:改|用)|就按)/;
const CONTROL_WORDS = [...Object.values(DECISION_WORDS).flat(), ...URGENT_WORDS];
const CANCEL_REVISION = /^刚才.+(?:那条|那个要求|这项要求)(?:先)?取消[。！!]*$/;
const FORMAL_CANCEL = /取消(?:整个|这个|该)?任务|取消\s*#\d+/;
const STATUS = /^(?:(?:帮我)?(?:问下|看下|查下|查询|汇报|说下))?(?:当前)?(?:进度|状态|现在怎么样|做到哪|到哪一步|卡在|还要多久|好了吗|完成了吗|有没有完成|什么时候完成|完成了没|卡住了吗)/;

function invalid(message) {
  throw new TaskPierError(Codes.INVALID_INPUT, message);
}

function required(args, key, max = 256) {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim() || value.length > max) invalid(`invalid ${key}`);
  return value.trim();
}

function timestamp(value) {
  if (!Number.isSafeInteger(value) || value < 0) invalid('invalid timestamp');
  return value;
}

function mutate(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function resolveTarget(store, scope, text, quotedTaskId, now) {
  const references = [...text.matchAll(/(?:tp-|#)\s*\d+/gi)];
  const ids = [...new Set(references.map(([ref]) => parseTaskRef(ref.replace(/\s+/g, '').toLowerCase())).filter(Number.isSafeInteger))];
  const body = text.replace(/(?:tp-|#)\s*\d+/gi, '').trim();
  if (NEW_TASK.test(text)) return { status: 'pass', reason: 'new_task' };
  if (ids.length > 1 || (ids.length === 1 && quotedTaskId && ids[0] !== quotedTaskId)) {
    return { status: 'clarify', reason: 'conflicting_targets', candidates: [...new Set([...ids, quotedTaskId].filter(Boolean))] };
  }
  const explicit = ids[0] ?? quotedTaskId;
  if (references.length && !ids.length) return { status: 'clarify', reason: 'invalid_task_ref' };
  const scopeRevision = CANCEL_REVISION.test(body) && !FORMAL_CANCEL.test(text);
  const ownerAction = CONTROL_WORDS.some((word) => body.includes(word) && (word !== '取消' || !scopeRevision));
  if (!body || ownerAction || STATUS.test(body)) {
    return { status: 'pass', reason: 'owner_action', taskId: explicit };
  }
  if (explicit) {
    const task = store.getTask(explicit);
    if (!task || TERMINAL_STATUSES.has(task.status)) {
      return { status: 'unavailable', reason: 'inactive_task', taskId: task?.id };
    }
    return { status: 'pending', reason: ids.length ? 'explicit' : 'quote', taskId: task.id };
  }
  if (!FOLLOWUP.test(body)) return { status: 'pass', reason: 'ordinary_message' };

  const recent = store.db.prepare(`
    SELECT t.id FROM entry_session_tasks b JOIN tasks t ON t.id = b.task_id
    WHERE b.entry_session_id = ? AND b.last_seen_at >= ? AND b.last_seen_at <= ?
      AND t.status NOT IN ('done', 'failed', 'cancelled')
    ORDER BY b.last_seen_at DESC, t.id DESC LIMIT 5
  `).all(scope, now - CONTEXT_MS, now).map(({ id }) => id);
  if (recent.length !== 1) {
    return { status: 'clarify', reason: recent.length ? 'multiple_recent_tasks' : 'no_recent_task', candidates: recent };
  }
  return { status: 'pending', reason: 'recent_task', taskId: recent[0] };
}

function publicMessage(row) {
  const { claim_token, candidates, ...message } = row;
  return { ...message, candidates: JSON.parse(candidates) };
}

function report(db, scope, since, now) {
  const counts = db.prepare(`
    SELECT COUNT(*) AS received,
           COALESCE(SUM(duplicates), 0) AS duplicate_events,
           COUNT(ack_at) AS acknowledged,
           COUNT(CASE WHEN received_at <= ? OR ack_at IS NOT NULL THEN 1 END) AS ack_due,
           COUNT(CASE WHEN ack_at - received_at <= ? THEN 1 END) AS ack_on_time,
           COUNT(CASE WHEN target_task_id IS NOT NULL AND status IN ('pending','sending','uncertain','sent','abandoned') THEN 1 END) AS followups,
           COUNT(CASE WHEN status = 'sent' THEN 1 END) AS sent,
           COUNT(delivered_at) AS delivery_time_measured,
           COUNT(CASE WHEN status = 'abandoned' THEN 1 END) AS abandoned,
           COUNT(CASE WHEN status IN ('sending','uncertain') THEN 1 END) AS in_flight_or_uncertain,
           COUNT(CASE WHEN status = 'clarify' THEN 1 END) AS clarifications,
           COUNT(CASE WHEN status = 'unavailable' THEN 1 END) AS unavailable,
           COUNT(CASE WHEN status IN ('pending','sending','uncertain','sent','abandoned')
                       AND (received_at <= ? OR status IN ('sent','abandoned')) THEN 1 END) AS delivery_due,
           COUNT(CASE WHEN delivered_at - received_at <= ? THEN 1 END) AS delivered_on_time
    FROM entry_messages WHERE scope = ? AND received_at BETWEEN ? AND ?
  `).get(now - ACK_MS, ACK_MS, now - DELIVERY_MS, DELIVERY_MS, scope, since, now);
  const latencies = db.prepare(`
    SELECT ack_at - received_at AS ms FROM entry_messages
    WHERE scope = ? AND received_at BETWEEN ? AND ? AND ack_at IS NOT NULL
  `).all(scope, since, now).map(({ ms }) => ms);
  return {
    ...counts,
    ack_p50_ms: percentile(latencies, 0.50),
    ack_p95_ms: percentile(latencies, 0.95),
    ack_late_rate: counts.ack_due ? (counts.ack_due - counts.ack_on_time) / counts.ack_due : null,
    delivery_within_60s_rate: counts.delivery_due ? counts.delivered_on_time / counts.delivery_due : null,
  };
}

export function buildEntryHandler(store, clock = Date.now) {
  const { db } = store;
  const get = (scope, id) => db.prepare('SELECT * FROM entry_messages WHERE scope = ? AND message_id = ?').get(scope, id);

  return function entryMessage(args) {
    const scope = required(args, 'scope');
    const now = clock();
    const operation = args.operation;
    if (operation === 'report') return report(db, scope, timestamp(args.since ?? Math.max(0, now - 7 * 86400_000)), now);
    if (operation === 'bind') {
      const taskId = parseTaskRef(args.task_id);
      const task = Number.isSafeInteger(taskId) ? store.getTask(taskId) : null;
      if (!task || TERMINAL_STATUSES.has(task.status)) invalid('bind requires an active task');
      return store.bindEntrySession({ entrySessionId: scope, taskId: task.id, now });
    }
    if (operation === 'pending') {
      db.prepare("UPDATE entry_messages SET status = 'uncertain' WHERE scope = ? AND status = 'sending' AND claimed_at <= ?")
        .run(scope, now - CLAIM_MS);
      const messages = db.prepare(`
        SELECT * FROM entry_messages WHERE scope = ? AND status IN ('pending','sending','uncertain')
        ORDER BY id LIMIT 50
      `).all(scope).map(publicMessage);
      return { messages };
    }

    // Preview supports hosts that expose a stable entry key but no message ID.
    // A preview does not claim delivery or create a measurement.
    if (operation === 'receive' || operation === 'preview') {
      const text = required(args, 'text', 32_000);
      const quotedTaskId = args.quoted_task_id == null ? null : parseTaskRef(args.quoted_task_id);
      if (args.quoted_task_id != null && quotedTaskId == null) invalid('invalid quoted_task_id');
      if (operation === 'preview') return resolveTarget(store, scope, text, quotedTaskId, now);
      const messageId = required(args, 'message_id');
      const receivedAt = timestamp(args.received_at ?? now);
      if (receivedAt > now) invalid('received_at is in the future');
      return mutate(db, () => {
        const before = get(scope, messageId);
        if (before) {
          db.prepare('UPDATE entry_messages SET duplicates = duplicates + 1 WHERE id = ?').run(before.id);
          return { message: publicMessage(get(scope, messageId)), duplicate: true };
        }
        const outcome = resolveTarget(store, scope, text, quotedTaskId, now);
        const target = outcome.taskId == null ? null : store.getTask(outcome.taskId);
        db.prepare(`
          INSERT INTO entry_messages (scope, message_id, text, received_at, status, reason, target_task_id, target_session_id, candidates)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(scope, messageId, ['pending', 'clarify'].includes(outcome.status) ? text : '', receivedAt, outcome.status, outcome.reason, target?.id ?? null,
          outcome.status === 'pending' ? (target?.session_id ?? null) : null, JSON.stringify(outcome.candidates ?? []));
        if (outcome.status === 'pending') {
          store.bindEntrySession({ entrySessionId: scope, taskId: target.id, now });
        }
        return { message: publicMessage(get(scope, messageId)), duplicate: false };
      });
    }

    const messageId = required(args, 'message_id');
    if (!['ack', 'claim', 'finish', 'reconcile', 'resolve', 'rebind', 'drop'].includes(operation)) invalid('unknown entry operation');
    return mutate(db, () => {
      const row = get(scope, messageId);
      if (!row) invalid('unknown entry message');
      if (operation === 'ack') {
        const ackAt = timestamp(args.ack_at ?? now);
        if (ackAt < row.received_at || ackAt > now) invalid('ack_at is outside the measured interval');
        db.prepare('UPDATE entry_messages SET ack_at = MIN(COALESCE(ack_at, ?), ?) WHERE id = ?').run(ackAt, ackAt, row.id);
      }
      if (operation === 'resolve') {
        if (row.status !== 'clarify') invalid('resolve requires a message awaiting clarification');
        const taskId = parseTaskRef(args.task_id);
        const task = Number.isSafeInteger(taskId) ? store.getTask(taskId) : null;
        const candidates = JSON.parse(row.candidates);
        if (!task || TERMINAL_STATUSES.has(task.status) || (candidates.length && !candidates.includes(task.id))) {
          invalid('resolve requires a confirmed active task');
        }
        db.prepare(`
          UPDATE entry_messages SET status = 'pending', reason = 'confirmed', target_task_id = ?, target_session_id = ? WHERE id = ?
        `).run(task.id, task.session_id, row.id);
        store.bindEntrySession({ entrySessionId: scope, taskId: task.id, now });
      }
      if (operation === 'drop') {
        const evidence = required(args, 'evidence', 2000);
        if (row.status !== 'pending') invalid('drop requires a pending message with no active send');
        db.prepare("UPDATE entry_messages SET status = 'abandoned', evidence = ? WHERE id = ?").run(evidence, row.id);
      }
      if (operation === 'rebind') {
        const evidence = required(args, 'evidence', 2000);
        const task = store.getTask(row.target_task_id);
        if (row.status !== 'pending' || !task?.session_id || TERMINAL_STATUSES.has(task.status) || task.session_id === row.target_session_id) {
          invalid('rebind requires a pending message and a different active session');
        }
        db.prepare('UPDATE entry_messages SET target_session_id = ?, evidence = ? WHERE id = ?')
          .run(task.session_id, evidence, row.id);
      }
      if (operation === 'claim') {
        if (row.status === 'sending' && now - row.claimed_at >= CLAIM_MS) {
          db.prepare("UPDATE entry_messages SET status = 'uncertain' WHERE id = ?").run(row.id);
        }
        if (row.status === 'pending') {
          const task = store.getTask(row.target_task_id);
          if (!task || TERMINAL_STATUSES.has(task.status)) return { claimed: false, reason: 'inactive_task', message: publicMessage(row) };
          if (!task.session_id) return { claimed: false, reason: 'awaiting_session', message: publicMessage(row) };
          if (row.target_session_id && task.session_id !== row.target_session_id) {
            return { claimed: false, reason: 'session_changed', message: publicMessage(row) };
          }
          const earlier = db.prepare(`
            SELECT 1 FROM entry_messages WHERE target_task_id = ? AND id < ?
              AND status IN ('pending','sending','uncertain') LIMIT 1
          `).get(task.id, row.id);
          if (earlier) return { claimed: false, reason: 'earlier_message_pending', message: publicMessage(row) };
          const token = randomUUID();
          db.prepare(`
            UPDATE entry_messages SET status = 'sending', claim_token = ?, claimed_at = ?, target_session_id = ? WHERE id = ?
          `).run(token, now, task.session_id, row.id);
          return { claimed: true, claim_token: token, message: publicMessage(get(scope, messageId)) };
        }
        return { claimed: false, message: publicMessage(get(scope, messageId)) };
      }
      if (operation === 'finish' || operation === 'reconcile') {
        const outcome = args.outcome;
        if (!['sent', 'retry', 'uncertain'].includes(outcome)) invalid('invalid delivery outcome');
        if (operation === 'finish') {
          if (!['sending', 'uncertain'].includes(row.status) || row.claim_token !== required(args, 'claim_token')) {
            invalid('delivery claim is no longer active');
          }
        } else {
          required(args, 'evidence', 2000);
          if (row.status !== 'uncertain' || outcome === 'uncertain') invalid('reconcile requires an uncertain delivery and a confirmed outcome');
        }
        const status = outcome === 'retry' ? 'pending' : outcome;
        const deliveredAt = status === 'sent' ? (args.delivered_at ?? (operation === 'finish' ? now : null)) : null;
        if (deliveredAt != null && (timestamp(deliveredAt) < row.received_at || deliveredAt > now)) {
          invalid('delivered_at is outside the measured interval');
        }
        db.prepare(`
          UPDATE entry_messages SET status = ?, delivered_at = ?, claim_token = ?, evidence = COALESCE(?, evidence) WHERE id = ?
        `).run(status, deliveredAt, status === 'uncertain' ? row.claim_token : null,
          operation === 'reconcile' ? args.evidence : null, row.id);
      }
      return publicMessage(get(scope, messageId));
    });
  };
}
