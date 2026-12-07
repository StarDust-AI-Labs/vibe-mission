// VibeMission — Channel-agnostic silence-window burst aggregator (D21, v0.9.0).
//
// Works identically for Feishu, WeChat, WeCom, Telegram, Slack, Webhook, or
// Board inputs because it only consumes normalized `InboundEnvelope` objects.
//
// Semantics:
// 1. Bucket by `(channel, conversationId, senderId)`.
// 2. Buffer rapid consecutive messages within `silenceMs` (default 2500ms),
//    capped by `maxWindowMs` (default 12000ms) and `maxMessages` (default 10).
// 3. Bypass buffering (flush immediately) for anchored task refs (`#N`/`tp-N`,
//    quoted replies), urgent stop words, or short standalone decision approvals
//    so control turns never pay latency.
// 4. Later-overrides-earlier: detect revision markers ("改成/换成/不对/算了/还是用...")
//    and preserve both the synthesized `mergedText` and original messages for audit.

import { DECISION_WORDS, URGENT_WORDS } from '../../core/src/entry-rules.mjs';

const REF_PATTERN = /(?:tp-|#)\s*0*\d+/i;
const ALL_DECISION_WORDS = Object.values(DECISION_WORDS).flat();
const REVISION_PATTERN = /^(?:不对|不是|算了|不用了|等等|更正|改成|换成|还是(?:用|改|按)|其实|取消刚才|刚才那条(?:算了|取消|作废)|改一下|改下)/;

export const DEFAULT_AGGREGATOR_OPTIONS = {
  silenceMs: 2_500,
  maxWindowMs: 12_000,
  maxMessages: 10,
};

/**
 * Compute channel-agnostic bucket key.
 * @param {{channel: string, conversationId: string, senderId: string}} env
 */
export function makeBucketKey(env) {
  return `${env.channel}:${env.conversationId}:${env.senderId}`;
}

/**
 * Decide whether a single inbound message should bypass the silence window.
 * @param {{text: string, quotedTaskId?: number, quotedMessageId?: string}} env
 * @returns {'urgent'|'anchor'|'decision'|null}
 */
export function immediateFlushReason(env) {
  const text = String(env.text ?? '').trim();
  if (!text) return null;
  if (URGENT_WORDS.some((w) => text.includes(w))) return 'urgent';
  if (env.quotedTaskId != null || env.quotedMessageId || REF_PATTERN.test(text)) return 'anchor';
  if (text.length <= 12 && ALL_DECISION_WORDS.some((w) => text === w || text.startsWith(w))) {
    return 'decision';
  }
  return null;
}

/**
 * Merge a burst of messages from the same bucket, applying later-overrides-earlier
 * semantics while preserving full raw history for audit.
 * @param {Array<{messageId: string, text: string, ts: number}>} messages
 */
export function mergeBurstMessages(messages) {
  if (!messages.length) {
    return { mergedText: '', hasRevision: false, revisions: [] };
  }
  if (messages.length === 1) {
    return { mergedText: messages[0].text.trim(), hasRevision: false, revisions: [] };
  }

  const kept = [];
  const revisions = [];

  for (let i = 0; i < messages.length; i += 1) {
    const text = String(messages[i].text ?? '').trim();
    if (!text) continue;
    if (i > 0 && REVISION_PATTERN.test(text)) {
      const superseded = kept.length ? kept[kept.length - 1] : null;
      revisions.push({ index: i, messageId: messages[i].messageId, text, superseded });
      // Hard reset phrases ("算了，..." / "不对，..." / "取消刚才...") supersede the prior line
      // when they carry a replacement clause; otherwise append as an explicit override note.
      const hasReplacement = /[，,:：\s].+/.test(text) || /^(?:改成|换成|还是)/.test(text);
      if (hasReplacement && kept.length && /^(?:不对|不是|算了|不用了|更正|取消刚才|刚才那条)/.test(text)) {
        kept[kept.length - 1] = text;
      } else {
        kept.push(text);
      }
    } else {
      kept.push(text);
    }
  }

  const mergedText = kept.join('\n');
  return {
    mergedText,
    hasRevision: revisions.length > 0,
    revisions,
  };
}

/**
 * Create a channel-agnostic burst aggregator.
 *
 * @param {{
 *   silenceMs?: number,
 *   maxWindowMs?: number,
 *   maxMessages?: number,
 *   onFlush: (batch: any) => void | Promise<void>,
 *   clock?: () => number,
 *   setTimer?: (fn: () => void, ms: number) => any,
 *   clearTimer?: (handle: any) => void,
 * }} options
 */
export function createBurstAggregator(options) {
  const silenceMs = options?.silenceMs ?? DEFAULT_AGGREGATOR_OPTIONS.silenceMs;
  const maxWindowMs = options?.maxWindowMs ?? DEFAULT_AGGREGATOR_OPTIONS.maxWindowMs;
  const maxMessages = options?.maxMessages ?? DEFAULT_AGGREGATOR_OPTIONS.maxMessages;
  const onFlush = options?.onFlush;
  if (typeof onFlush !== 'function') {
    throw new Error('createBurstAggregator requires an onFlush callback');
  }

  const clock = options?.clock ?? Date.now;
  const setTimer = options?.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options?.clearTimer ?? ((h) => clearTimeout(h));

  /** @type {Map<string, { messages: any[], firstTs: number, silenceTimer: any, maxTimer: any }>} */
  const buckets = new Map();
  let totalIngested = 0;
  let totalFlushedBatches = 0;

  function clearBucketTimers(bucket) {
    if (bucket.silenceTimer != null) {
      clearTimer(bucket.silenceTimer);
      bucket.silenceTimer = null;
    }
    if (bucket.maxTimer != null) {
      clearTimer(bucket.maxTimer);
      bucket.maxTimer = null;
    }
  }

  function flushBucket(bucketKey, flushReason = 'silence') {
    const bucket = buckets.get(bucketKey);
    if (!bucket || !bucket.messages.length) return null;
    clearBucketTimers(bucket);
    buckets.delete(bucketKey);

    const messages = bucket.messages;
    const first = messages[0];
    const last = messages[messages.length - 1];
    const { mergedText, hasRevision, revisions } = mergeBurstMessages(messages);
    const quotedTaskId = [...messages].reverse().find((m) => m.quotedTaskId != null)?.quotedTaskId;
    const quotedMessageId = [...messages].reverse().find((m) => m.quotedMessageId != null)?.quotedMessageId;

    const batch = {
      bucketKey,
      channel: first.channel,
      conversationId: first.conversationId,
      senderId: first.senderId,
      messages,
      messageIds: messages.map((m) => m.messageId),
      primaryMessageId: last.messageId,
      mergedText,
      mergedCount: messages.length,
      hasRevision,
      revisions,
      quotedTaskId,
      quotedMessageId,
      flushReason,
      firstTs: first.ts ?? bucket.firstTs,
      lastTs: last.ts ?? clock(),
      flushedAt: clock(),
    };

    totalFlushedBatches += 1;
    return Promise.resolve(onFlush(batch)).then(() => batch);
  }

  /**
   * Push a normalized InboundEnvelope into the aggregator.
   * @param {any} env
   */
  function push(env) {
    if (!env || !env.channel || !env.conversationId || !env.senderId || !env.messageId) {
      throw new Error('InboundEnvelope requires channel, conversationId, senderId, messageId');
    }
    totalIngested += 1;
    const now = clock();
    const normalized = {
      ...env,
      text: String(env.text ?? '').trim(),
      ts: Number.isFinite(env.ts) ? env.ts : now,
    };

    const bucketKey = makeBucketKey(normalized);
    const immediate = immediateFlushReason(normalized);

    // If an immediate control turn arrives while a prior burst is buffered,
    // flush the prior burst first unless this message explicitly revises it.
    const existing = buckets.get(bucketKey);
    if (immediate && !existing) {
      buckets.set(bucketKey, {
        messages: [normalized],
        firstTs: now,
        silenceTimer: null,
        maxTimer: null,
      });
      return flushBucket(bucketKey, `immediate:${immediate}`);
    }

    if (!existing) {
      const bucket = {
        messages: [normalized],
        firstTs: now,
        silenceTimer: null,
        maxTimer: null,
      };
      buckets.set(bucketKey, bucket);
      bucket.silenceTimer = setTimer(() => flushBucket(bucketKey, 'silence'), silenceMs);
      bucket.maxTimer = setTimer(() => flushBucket(bucketKey, 'max_window'), maxWindowMs);
      if (bucket.messages.length >= maxMessages) {
        return flushBucket(bucketKey, 'max_messages');
      }
      return null;
    }

    existing.messages.push(normalized);
    if (existing.silenceTimer != null) clearTimer(existing.silenceTimer);

    if (immediate) {
      return flushBucket(bucketKey, `immediate:${immediate}`);
    }
    if (existing.messages.length >= maxMessages) {
      return flushBucket(bucketKey, 'max_messages');
    }
    existing.silenceTimer = setTimer(() => flushBucket(bucketKey, 'silence'), silenceMs);
    return null;
  }

  async function flushAll(reason = 'manual') {
    const keys = [...buckets.keys()];
    const results = [];
    for (const key of keys) {
      const res = await flushBucket(key, reason);
      if (res) results.push(res);
    }
    return results;
  }

  function pendingCount() {
    let n = 0;
    for (const b of buckets.values()) n += b.messages.length;
    return n;
  }

  function stats() {
    return {
      totalIngested,
      totalFlushedBatches,
      pendingBuckets: buckets.size,
      pendingMessages: pendingCount(),
      compressionRatio: totalFlushedBatches ? totalIngested / totalFlushedBatches : 1,
    };
  }

  return { push, flushBucket, flushAll, pendingCount, stats };
}
