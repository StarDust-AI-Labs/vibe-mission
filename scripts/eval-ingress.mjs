#!/usr/bin/env node
// VibeMission — Minimum Viable Metrics (MVM) evaluator for channel-agnostic ingress (v0.9.0).
//
// Two modes:
//   1. Corpus simulation (default): runs a multi-channel synthetic corpus
//      (WeChat bursts with revisions, Feishu anchored follow-ups, Telegram
//      queries, duplicate deliveries, ambiguous turns) through `createIngressPipeline`
//      + in-memory SQLite ledger and asserts all 4 MVM thresholds.
//   2. Live ledger audit (`--db <path>`): reads real `entry_messages` rows from
//      a production `tasks.sqlite` and prints the 4 MVM metrics without mutating data.

import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { openStore, openStoreReadOnly } from '../core/src/store.mjs';
import { percentile } from '../core/src/metrics.mjs';
import { createIngressPipeline } from '../channels/ingress/pipeline.mjs';
import { createWebhookChannelAdapter } from '../channels/webhook/adapter.mjs';
import { createFeishuChannelAdapter } from '../channels/feishu/adapter.mjs';

/**
 * Compute MVM metrics from a SQLite `entry_messages` table.
 * @param {any} store
 * @param {{ sinceMs?: number }} [opts]
 */
export function evaluateLedgerMetrics(store, opts = {}) {
  const sinceMs = opts.sinceMs ?? 0;
  const rows = store.db.prepare(`
    SELECT scope, message_id, status, reason, target_task_id, received_at, ack_at, duplicates
    FROM entry_messages
    WHERE received_at >= ?
    ORDER BY id ASC
  `).all(sinceMs);

  const total = rows.length;
  const clarifyCount = rows.filter((r) => r.status === 'clarify').length;
  const continuedCount = rows.filter((r) => ['pending', 'sending', 'sent'].includes(r.status)).length;
  const duplicateHits = rows.reduce((sum, r) => sum + Number(r.duplicates ?? 0), 0);
  const ackLatencies = rows
    .filter((r) => r.ack_at != null && r.received_at != null)
    .map((r) => Math.max(0, Number(r.ack_at) - Number(r.received_at)));

  // Proxy for mis-routed new tasks: tasks created and cancelled within 5 minutes with no work done.
  const quickCancelled = store.db.prepare(`
    SELECT COUNT(*) AS n FROM tasks
    WHERE status = 'cancelled'
      AND updated_at - created_at <= 300000
      AND created_at >= ?
  `).get(sinceMs)?.n ?? 0;

  return {
    total_batches: total,
    clarify_count: clarifyCount,
    clarify_rate: total ? clarifyCount / total : null,
    continued_count: continuedCount,
    duplicate_hits: duplicateHits,
    quick_cancelled_proxy: Number(quickCancelled),
    ack_p50_ms: percentile(ackLatencies, 50),
    ack_p95_ms: percentile(ackLatencies, 95),
  };
}

/**
 * Run deterministic multi-channel MVM simulation across WeChat + Feishu + Telegram.
 */
export async function runSimulation() {
  const store = openStore(':memory:');
  let now = 1_700_000_000_000;
  const clock = () => {
    now += 15;
    return now;
  };

  const t1 = store.insertTask({ title: '登录页改版', status: 'running', session_id: 'acp-codex-1' }).id;
  const t2 = store.insertTask({ title: '支付回调修复', status: 'running', session_id: 'acp-claude-2' }).id;

  const sentReplies = [];
  const wechat = createWebhookChannelAdapter({
    id: 'wechat',
    preset: 'wechat',
    onSendReply: (target, payload) => {
      sentReplies.push({ channel: 'wechat', target, payload });
      return { ok: true };
    },
  });
  const feishu = createFeishuChannelAdapter({
    sendImpl: (target, payload) => {
      sentReplies.push({ channel: 'feishu', target, payload });
      return { ok: true };
    },
  });

  const dispatched = [];
  const pipeline = createIngressPipeline({
    store,
    adapters: [wechat, feishu],
    clock,
    aggregatorOptions: {
      silenceMs: 2500,
      maxWindowMs: 12000,
      // Deterministic manual flush in simulation
      setTimer: () => 1,
      clearTimer: () => {},
    },
    onDispatch: (ctx) => {
      dispatched.push(ctx);
      return { ok: true };
    },
  });

  // Bind scopes for continuation tests
  store.bindEntrySession({ entrySessionId: 'wechat:wx_dm_1', taskId: t1, now });
  store.bindEntrySession({ entrySessionId: 'feishu:oc_group_1', taskId: t1, now });
  store.bindEntrySession({ entrySessionId: 'feishu:oc_group_1', taskId: t2, now });

  // 1. WeChat 3-message burst with later-overrides-earlier revision (should compress 3 -> 1)
  await wechat.emit({ conversationId: 'wx_dm_1', senderId: 'u1', messageId: 'wx-1', text: '另外帮我做一个导出功能', ts: now });
  await wechat.emit({ conversationId: 'wx_dm_1', senderId: 'u1', messageId: 'wx-2', text: '导出成 CSV', ts: now });
  await wechat.emit({ conversationId: 'wx_dm_1', senderId: 'u1', messageId: 'wx-3', text: '不对，改成导出 Markdown', ts: now });
  await pipeline.flushAll('silence');

  // 2. WeChat continuation without explicit #id (single active bound task -> #1)
  await wechat.emit({ conversationId: 'wx_dm_1', senderId: 'u1', messageId: 'wx-4', text: '只改手机端样式', ts: now });
  await pipeline.flushAll('silence');

  // 3. Feishu anchored continuation (#2) -> immediate flush, zero waiting
  await feishu.ingestRawEvent({
    event: {
      sender: { sender_id: { open_id: 'ou_1' } },
      message: { message_id: 'om_1', chat_id: 'oc_group_1', create_time: String(now), content: JSON.stringify({ text: `@_user_1 #${t2} 补一下单测` }) },
    },
  });

  // 4. Feishu duplicate message_id -> idempotent dedup
  await feishu.ingestRawEvent({
    event: {
      sender: { sender_id: { open_id: 'ou_1' } },
      message: { message_id: 'om_1', chat_id: 'oc_group_1', create_time: String(now), content: JSON.stringify({ text: `@_user_1 #${t2} 补一下单测` }) },
    },
  });

  // 5. Feishu ambiguous follow-up across 2 active tasks -> clarify
  await feishu.ingestRawEvent({
    event: {
      sender: { sender_id: { open_id: 'ou_1' } },
      message: { message_id: 'om_2', chat_id: 'oc_group_1', create_time: String(now), content: JSON.stringify({ text: '只改按钮颜色' }) },
    },
  });
  await pipeline.flushAll('silence');

  // 6. WeChat status query
  await wechat.emit({ conversationId: 'wx_dm_1', senderId: 'u1', messageId: 'wx-5', text: '进度怎么样了？', ts: now });
  await pipeline.flushAll('silence');

  const pStats = pipeline.stats();
  const lStats = evaluateLedgerMetrics(store);
  store.close();

  // Verify MVM invariants
  assert.equal(pStats.rawMessages, 8, 'total raw messages');
  assert.equal(pStats.batches, 6, '3-msg burst compressed into 1 batch');
  assert.ok(pStats.burstCompressionRatio > 1.2, 'burst compression ratio > 1.2');
  assert.equal(pStats.duplicates, 1, 'duplicate delivery deduped');
  assert.equal(pStats.continued, 2, 'both WeChat & Feishu continuations succeeded');
  assert.equal(pStats.clarify, 1, 'ambiguous 2-task follow-up asked once');
  assert.equal(dispatched.length, 2, 'dispatched exactly 2 continuation turns');

  // Verify WeChat capability degradation: no cards attached
  const wechatReplies = sentReplies.filter((r) => r.channel === 'wechat');
  assert.ok(wechatReplies.length >= 2, 'WeChat received replies');
  assert.ok(wechatReplies.every((r) => r.payload.card === undefined), 'WeChat replies must never include cards');

  return {
    mode: 'simulation',
    channels_tested: Object.keys(pStats.byChannel),
    mvm: {
      l0_direct_rate: Number((pStats.l0DirectRate ?? 0).toFixed(3)),
      clarify_rate: Number((pStats.clarifyRate ?? 0).toFixed(3)),
      continuation_hits: pStats.continued,
      burst_compression_ratio: Number(pStats.burstCompressionRatio.toFixed(2)),
      duplicate_hits: pStats.duplicates,
      ack_p50_ms: pStats.ackP50Ms,
      ack_p95_ms: pStats.ackP95Ms,
    },
    ledger: lStats,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dbIdx = process.argv.indexOf('--db');
  if (dbIdx !== -1 && process.argv[dbIdx + 1]) {
    const store = openStoreReadOnly(process.argv[dbIdx + 1]);
    const report = { mode: 'ledger', db: process.argv[dbIdx + 1], metrics: evaluateLedgerMetrics(store) };
    store.close();
    console.log(JSON.stringify(report, null, 2));
  } else {
    const report = await runSimulation();
    console.log(JSON.stringify(report, null, 2));
  }
}
