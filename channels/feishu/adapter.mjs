// VibeMission — Feishu ChannelAdapter (v0.9.0).
//
// Thin protocol translator implementing `ChannelAdapter` for Feishu/Lark:
// - Inbound: translates `im.message.receive_v1` event payloads into standard
//   `InboundEnvelope` objects (strips `@_user_N` mention placeholders, extracts
//   JSON text content, preserves `parent_id` as `quotedMessageId`).
// - Outbound: delegates replies & alerts to an injectable sender (defaulting to
//   `lark-cli im +messages-send` when running live).

import { spawnSync } from 'node:child_process';
import { CHANNEL_PRESETS } from '../webhook/adapter.mjs';

const MENTION_TAG_RE = /@_user_\d+\s*/g;

/**
 * Translate a raw Feishu `im.message.receive_v1` event object into a
 * channel-agnostic `InboundEnvelope`. Returns `null` for non-text or empty events.
 *
 * @param {any} rawEvent
 * @returns {import('../../core/types/ports.d.ts').InboundEnvelope | null}
 */
export function parseFeishuEvent(rawEvent) {
  const event = rawEvent?.event ?? rawEvent;
  const msg = event?.message;
  const sender = event?.sender;
  if (!msg || !msg.message_id || !msg.chat_id) return null;

  let text = '';
  if (typeof msg.content === 'string') {
    try {
      const parsed = JSON.parse(msg.content);
      text = String(parsed?.text ?? '');
    } catch {
      text = msg.content;
    }
  } else if (msg.content && typeof msg.content === 'object') {
    text = String(msg.content.text ?? '');
  }

  text = text.replace(MENTION_TAG_RE, '').trim();
  if (!text) return null;

  const senderId = String(
    sender?.sender_id?.open_id
      ?? sender?.sender_id?.user_id
      ?? sender?.sender_id?.union_id
      ?? 'unknown',
  );
  const tsNum = Number(msg.create_time);
  const ts = Number.isFinite(tsNum) && tsNum > 0
    ? (tsNum < 1e12 ? tsNum * 1000 : tsNum)
    : Date.now();

  return {
    channel: 'feishu',
    conversationId: String(msg.chat_id),
    senderId,
    messageId: String(msg.message_id),
    text,
    ts,
    ...(msg.parent_id ? { quotedMessageId: String(msg.parent_id) } : {}),
    raw: rawEvent,
  };
}

/**
 * Default lark-cli sender for Feishu replies.
 * @param {{conversationId: string, replyToMessageId?: string}} target
 * @param {{text: string}} payload
 */
function defaultLarkCliSend(target, payload) {
  const args = target.replyToMessageId
    ? ['im', '+messages-reply', '--message-id', target.replyToMessageId, '--text', payload.text]
    : ['im', '+messages-send', '--chat-id', target.conversationId, '--text', payload.text];
  const res = spawnSync('lark-cli', args, { encoding: 'utf8', timeout: 15_000 });
  if (res.status !== 0) {
    return { ok: false, message: (res.stderr || res.stdout || 'lark-cli failed').trim() };
  }
  return { ok: true };
}

/**
 * Create a Feishu `ChannelAdapter`.
 *
 * @param {{
 *   sendImpl?: (target: any, payload: any) => Promise<any> | any,
 *   capabilities?: Partial<import('../../core/types/ports.d.ts').ChannelCapabilities>,
 * }} [options]
 */
export function createFeishuChannelAdapter(options = {}) {
  const caps = Object.freeze({ ...CHANNEL_PRESETS.feishu, ...(options.capabilities ?? {}) });
  const sendImpl = options.sendImpl ?? defaultLarkCliSend;
  /** @type {Set<(env: any) => void | Promise<void>>} */
  const listeners = new Set();

  async function ingestRawEvent(rawEvent) {
    const env = parseFeishuEvent(rawEvent);
    if (!env) return null;
    const deliveries = [];
    for (const fn of listeners) {
      deliveries.push(Promise.resolve(fn(env)));
    }
    await Promise.all(deliveries);
    return env;
  }

  return {
    id: 'feishu',
    capabilities: () => caps,
    ingestRawEvent,
    ingress: {
      subscribe(handler) {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
    },
    reply: {
      async send(target, payload) {
        const res = await sendImpl(target, payload);
        return res && typeof res === 'object' && 'ok' in res ? res : { ok: true };
      },
    },
    notify: {
      async send(alert) {
        const text = `[${alert.displayId}] ${alert.title} (${alert.status})\n${alert.summary}\n下一步：${alert.ask}`;
        const res = await sendImpl({ channel: 'feishu', conversationId: 'default' }, { kind: 'alert', taskId: alert.taskId, text });
        return res && typeof res === 'object' && 'ok' in res ? res : { ok: true };
      },
    },
  };
}
