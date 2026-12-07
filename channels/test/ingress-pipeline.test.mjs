import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../../core/src/store.mjs';
import { createIngressPipeline, degradeReplyForChannel } from '../ingress/pipeline.mjs';
import { createWebhookChannelAdapter, CHANNEL_PRESETS } from '../webhook/adapter.mjs';
import { createFeishuChannelAdapter, parseFeishuEvent } from '../feishu/adapter.mjs';
import { runSimulation } from '../../scripts/eval-ingress.mjs';

test('degradeReplyForChannel strips cards/threads for WeChat while keeping them for Feishu', () => {
  const payload = { kind: 'reply', text: '任务 #1 已更新', taskId: 1, card: { title: 'card' } };
  const target = { channel: 'wechat', conversationId: 'wx1', replyToMessageId: 'm1', threadId: 'th1' };

  const wx = degradeReplyForChannel(CHANNEL_PRESETS.wechat, target, payload);
  assert.equal(wx.payload.card, undefined);
  assert.equal(wx.target.threadId, undefined);
  assert.equal(wx.target.replyToMessageId, 'm1', 'wechat supports quote');

  const fs = degradeReplyForChannel(CHANNEL_PRESETS.feishu, { ...target, channel: 'feishu' }, payload);
  assert.deepEqual(fs.payload.card, { title: 'card' });
  assert.equal(fs.target.threadId, 'th1');
});

test('parseFeishuEvent strips mention tags and extracts parent_id as quotedMessageId', () => {
  const env = parseFeishuEvent({
    event: {
      sender: { sender_id: { open_id: 'ou_abc' } },
      message: {
        message_id: 'om_123',
        chat_id: 'oc_999',
        parent_id: 'om_prev',
        create_time: '1700000000',
        content: JSON.stringify({ text: '@_user_1 #5 补个单测' }),
      },
    },
  });
  assert.equal(env.channel, 'feishu');
  assert.equal(env.conversationId, 'oc_999');
  assert.equal(env.senderId, 'ou_abc');
  assert.equal(env.text, '#5 补个单测');
  assert.equal(env.quotedMessageId, 'om_prev');
  assert.equal(env.ts, 1_700_000_000_000);
});

test('Webhook HTTP server accepts POST /ingress with Bearer auth and feeds unified pipeline', async () => {
  const store = openStore(':memory:');
  const replies = [];
  const wechat = createWebhookChannelAdapter({
    id: 'wechat',
    preset: 'wechat',
    authToken: 'secret-token',
    onSendReply: (target, payload) => {
      replies.push({ target, payload });
      return { ok: true };
    },
  });
  const pipeline = createIngressPipeline({
    store,
    adapters: [wechat],
    aggregatorOptions: { silenceMs: 50, maxWindowMs: 500 },
  });

  await pipeline.start();
  try {
    const base = `http://127.0.0.1:${wechat.port}`;
    const health = await fetch(`${base}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.channel, 'wechat');
    assert.equal(health.capabilities.supportsCard, false);

    const unauth = await fetch(`${base}/ingress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: 'c1', senderId: 'u1', messageId: 'm1', text: '进度如何？' }),
    });
    assert.equal(unauth.status, 401);

    const ok = await fetch(`${base}/ingress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret-token' },
      body: JSON.stringify({ conversationId: 'c1', senderId: 'u1', messageId: 'm1', text: '进度如何？' }),
    });
    assert.equal(ok.status, 202);

    await pipeline.flushAll('test');
    assert.equal(replies.length, 1);
    assert.ok(replies[0].payload.text.includes('没有进行中的任务'));
  } finally {
    await pipeline.stop();
    store.close();
  }
});

test('eval-ingress multi-channel MVM simulation passes all assertions', async () => {
  const report = await runSimulation();
  assert.deepEqual(report.channels_tested.sort(), ['feishu', 'wechat']);
  assert.ok(report.mvm.burst_compression_ratio > 1.2);
  assert.equal(report.mvm.duplicate_hits, 1);
});
