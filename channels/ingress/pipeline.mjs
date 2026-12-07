// VibeMission — Channel-agnostic ingress pipeline (v0.9.0).
//
// Connects any number of heterogeneous `ChannelAdapter`s (Feishu, WeChat,
// WeCom, Telegram, Slack, generic Webhook, Board) to one unified Router brain:
//   InboundEnvelope → BurstAggregator → L0 Router → Core Entry Ledger
//                   → Capability-Aware Reply Degradation → Dispatch/Align
//
// Core ledger & routing logic NEVER branch on IM vendor names — all channel
// differences are expressed via `ChannelCapabilities` declared by each adapter.

import { buildEntryHandler } from '../../core/src/entry.mjs';
import { checkEntryBudget } from '../../core/src/budget.mjs';
import { percentile } from '../../core/src/metrics.mjs';
import { classifyRoute } from './router.mjs';
import { createBurstAggregator } from './burst-aggregator.mjs';

/**
 * Adapt a reply payload to a channel's declared capabilities.
 * - Channels without rich cards (e.g. WeChat) receive clean plain text only.
 * - Channels without quote support omit `replyToMessageId`.
 * - Channels without thread support omit `threadId`.
 *
 * @param {import('../../core/types/ports.d.ts').ChannelCapabilities} caps
 * @param {import('../../core/types/ports.d.ts').ReplyTarget} target
 * @param {import('../../core/types/ports.d.ts').ReplyPayload} payload
 */
export function degradeReplyForChannel(caps, target, payload) {
  const safeTarget = {
    channel: target.channel,
    conversationId: target.conversationId,
    ...(caps?.supportsQuote && target.replyToMessageId ? { replyToMessageId: target.replyToMessageId } : {}),
    ...(caps?.supportsThread && target.threadId ? { threadId: target.threadId } : {}),
  };

  const safePayload = {
    text: String(payload.text ?? ''),
    kind: payload.kind,
    ...(payload.taskId != null ? { taskId: payload.taskId } : {}),
    ...(caps?.supportsCard && payload.card ? { card: payload.card } : {}),
  };

  return { target: safeTarget, payload: safePayload };
}

/**
 * Build a concise, plain-text-first status summary for `query` turns.
 * @param {any} store
 * @param {number|null} taskRef
 */
function buildQueryReply(store, taskRef) {
  if (taskRef != null) {
    const task = store.getTask(taskRef);
    if (!task) return `未找到任务 #${taskRef}。`;
    return `#${task.id}「${task.title}」当前状态：${task.status}${task.summary ? ` — ${task.summary}` : ''}`;
  }
  const active = store.listTasks().filter((t) => !['done', 'failed', 'cancelled'].includes(t.status));
  if (!active.length) return '当前没有进行中的任务。';
  const lines = active.slice(0, 5).map((t) => `#${t.id} [${t.status}] ${t.title}`);
  return `当前活跃任务（${active.length}）：\n${lines.join('\n')}`;
}

/**
 * Create the channel-agnostic ingress pipeline.
 *
 * @param {{
 *   store: any,
 *   adapters?: Array<import('../../core/types/ports.d.ts').ChannelAdapter>,
 *   aggregatorOptions?: { silenceMs?: number, maxWindowMs?: number, maxMessages?: number, setTimer?: Function, clearTimer?: Function },
 *   onDispatch?: (ctx: any) => Promise<any> | any,
 *   onAlign?: (ctx: any) => Promise<any> | any,
 *   onQuery?: (ctx: any) => Promise<string|null> | string | null,
 *   clock?: () => number,
 * }} options
 */
export function createIngressPipeline(options) {
  const { store } = options;
  if (!store) throw new Error('createIngressPipeline requires a store');

  const clock = options.clock ?? Date.now;
  const entryHandler = buildEntryHandler(store, clock);

  /** @type {Map<string, import('../../core/types/ports.d.ts').ChannelAdapter>} */
  const adapterMap = new Map();
  /** @type {Array<() => void>} */
  const unsubscribers = [];

  const metrics = {
    rawMessages: 0,
    batches: 0,
    duplicates: 0,
    l0Direct: 0,
    clarify: 0,
    continued: 0,
    createdOrAligned: 0,
    queried: 0,
    replied: 0,
    ackLatenciesMs: [],
    byChannel: {},
  };

  function bumpChannel(channel) {
    metrics.byChannel[channel] = (metrics.byChannel[channel] ?? 0) + 1;
  }

  async function sendReply(adapter, batch, payload) {
    if (!adapter?.reply?.send) return null;
    const caps = adapter.capabilities?.() ?? {
      supportsQuote: false,
      supportsEdit: false,
      supportsCard: false,
      supportsThread: false,
      ingressMode: 'webhook',
    };
    const { target, payload: degraded } = degradeReplyForChannel(
      caps,
      {
        channel: batch.channel,
        conversationId: batch.conversationId,
        replyToMessageId: batch.primaryMessageId,
      },
      payload,
    );
    const ack = await adapter.reply.send(target, degraded);
    metrics.replied += 1;
    return { ack, target, payload: degraded };
  }

  async function processBatch(batch) {
    metrics.batches += 1;
    const adapter = adapterMap.get(batch.channel);
    const scope = `${batch.channel}:${batch.conversationId}`;
    const route = classifyRoute({
      text: batch.mergedText,
      meta: { quoted: Boolean(batch.quotedTaskId || batch.quotedMessageId) },
    });

    if (!route.needAsk) metrics.l0Direct += 1;

    // 1. Record in core entry ledger (handles idempotency + continuation + clarify).
    const received = entryHandler({
      scope,
      operation: 'receive',
      message_id: batch.primaryMessageId,
      text: batch.mergedText,
      quoted_task_id: batch.quotedTaskId ?? null,
      received_at: Math.min(batch.firstTs, clock()),
    });

    if (received.duplicate) {
      metrics.duplicates += 1;
      return { action: 'duplicate', batch, route, entry: received.message };
    }

    const entry = received.message;
    let action = 'pass';
    let replyResult = null;
    let dispatchResult = null;

    if (entry.status === 'clarify') {
      metrics.clarify += 1;
      action = 'clarify';
      const candidates = entry.candidates?.length
        ? `（候选任务：${entry.candidates.map((id) => `#${id}`).join(' / ')}）`
        : '';
      replyResult = await sendReply(adapter, batch, {
        kind: 'clarify',
        text: `这条消息需要确认归属${candidates}：请直接回复任务号（如 #1）或说明是新任务。`,
      });
    } else if (entry.status === 'pending') {
      metrics.continued += 1;
      action = 'continue';
      const claim = entryHandler({ scope, operation: 'claim', message_id: batch.primaryMessageId });
      const task = entry.target_task_id != null ? store.getTask(entry.target_task_id) : null;
      if (claim.claimed && options.onDispatch) {
        try {
          dispatchResult = await options.onDispatch({ batch, route, entry, task, scope });
          entryHandler({ scope, operation: 'finish', message_id: batch.primaryMessageId, claim_token: claim.claim_token, outcome: 'sent' });
        } catch (err) {
          entryHandler({
            scope,
            operation: 'finish',
            message_id: batch.primaryMessageId,
            claim_token: claim.claim_token,
            outcome: 'failed',
            evidence: String(err?.message ?? err),
          });
          throw err;
        }
      }
      replyResult = await sendReply(adapter, batch, {
        kind: 'ack',
        taskId: entry.target_task_id ?? undefined,
        text: `已续接到任务 #${entry.target_task_id}${batch.mergedCount > 1 ? `（已合并 ${batch.mergedCount} 条连发消息）` : ''}。`,
      });
    } else if (route.route === 'query') {
      metrics.queried += 1;
      action = 'query';
      const customText = options.onQuery ? await options.onQuery({ batch, route, entry, scope }) : null;
      replyResult = await sendReply(adapter, batch, {
        kind: 'reply',
        taskId: route.slots?.taskRef ?? undefined,
        text: customText ?? buildQueryReply(store, route.slots?.taskRef ?? null),
      });
    } else if (route.route === 'create' || route.route === 'dispatch') {
      metrics.createdOrAligned += 1;
      const budget = checkEntryBudget({
        action: route.route === 'create' ? 'align-intent' : 'dispatch',
        heavy: route.route === 'dispatch',
      });
      action = budget.action === 'dispatch' ? 'dispatch' : 'align';
      if (action === 'dispatch' && options.onDispatch) {
        dispatchResult = await options.onDispatch({ batch, route, entry, scope, budget });
      } else if (options.onAlign) {
        dispatchResult = await options.onAlign({ batch, route, entry, scope, budget });
      }
      replyResult = await sendReply(adapter, batch, {
        kind: 'ack',
        text: batch.mergedCount > 1
          ? `收到（已合并 ${batch.mergedCount} 条连发消息${batch.hasRevision ? '，按最新改口为准' : ''}），正在处理。`
          : '收到，正在处理。',
      });
    } else {
      action = route.route;
      replyResult = await sendReply(adapter, batch, {
        kind: 'reply',
        text: '收到。如需新建或推进任务，直接说明目标即可。',
      });
    }

    // Record ACK latency in core entry ledger for MVM reporting.
    const ackAt = Math.max(entry.received_at, clock());
    entryHandler({ scope, operation: 'ack', message_id: batch.primaryMessageId, ack_at: ackAt });
    metrics.ackLatenciesMs.push(ackAt - entry.received_at);

    return { action, batch, route, entry, replyResult, dispatchResult };
  }

  const aggregator = createBurstAggregator({
    ...(options.aggregatorOptions ?? {}),
    clock,
    onFlush: processBatch,
  });

  function registerAdapter(adapter) {
    if (!adapter?.id) throw new Error('ChannelAdapter must declare a non-empty id');
    adapterMap.set(adapter.id, adapter);
    if (adapter.ingress?.subscribe) {
      const unsub = adapter.ingress.subscribe((env) => ingest(env));
      unsubscribers.push(unsub);
    }
    return adapter;
  }

  function ingest(env) {
    metrics.rawMessages += 1;
    bumpChannel(env.channel);
    return aggregator.push(env);
  }

  async function start() {
    for (const adapter of adapterMap.values()) {
      if (adapter.ingress?.start) await adapter.ingress.start();
    }
  }

  async function stop() {
    await aggregator.flushAll('stop');
    for (const unsub of unsubscribers.splice(0)) {
      try { unsub(); } catch { /* ignore */ }
    }
    for (const adapter of adapterMap.values()) {
      if (adapter.ingress?.stop) await adapter.ingress.stop();
    }
  }

  function stats() {
    return {
      ...metrics,
      aggregator: aggregator.stats(),
      l0DirectRate: metrics.batches ? metrics.l0Direct / metrics.batches : null,
      clarifyRate: metrics.batches ? metrics.clarify / metrics.batches : null,
      burstCompressionRatio: metrics.batches ? metrics.rawMessages / metrics.batches : 1,
      ackP50Ms: percentile(metrics.ackLatenciesMs, 50),
      ackP95Ms: percentile(metrics.ackLatenciesMs, 95),
    };
  }

  for (const adapter of options.adapters ?? []) {
    registerAdapter(adapter);
  }

  return {
    registerAdapter,
    ingest,
    flushAll: (reason) => aggregator.flushAll(reason),
    start,
    stop,
    stats,
    aggregator,
  };
}
