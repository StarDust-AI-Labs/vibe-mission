// VibeMission — Generic zero-dependency Webhook / HTTP Bridge ChannelAdapter (v0.9.0).
//
// Designed as the universal plug-in point for any chat platform (WeChat bridges
// like Wechaty / Gewechat, WeCom callbacks, Telegram Bots, Slack Events, Discord,
// or local Web UIs) without coupling VibeMission core to any single IM vendor.
//
// Protocol:
//   POST /ingress   JSON body -> InboundEnvelope (channel defaults to adapter id)
//   GET  /health    -> { ok: true, channel, capabilities }

import { createServer } from 'node:http';

/** Built-in capability presets for common chat platforms. */
export const CHANNEL_PRESETS = Object.freeze({
  wechat: Object.freeze({
    supportsQuote: true,
    supportsEdit: false,
    supportsCard: false,
    supportsThread: false,
    ingressMode: 'webhook',
  }),
  wecom: Object.freeze({
    supportsQuote: false,
    supportsEdit: false,
    supportsCard: true,
    supportsThread: false,
    ingressMode: 'webhook',
  }),
  telegram: Object.freeze({
    supportsQuote: true,
    supportsEdit: true,
    supportsCard: false,
    supportsThread: true,
    ingressMode: 'webhook',
  }),
  slack: Object.freeze({
    supportsQuote: true,
    supportsEdit: true,
    supportsCard: true,
    supportsThread: true,
    ingressMode: 'webhook',
  }),
  feishu: Object.freeze({
    supportsQuote: true,
    supportsEdit: true,
    supportsCard: true,
    supportsThread: true,
    ingressMode: 'push',
  }),
  webhook: Object.freeze({
    supportsQuote: false,
    supportsEdit: false,
    supportsCard: false,
    supportsThread: false,
    ingressMode: 'webhook',
  }),
});

/**
 * Normalize a generic JSON webhook payload into an InboundEnvelope.
 * @param {any} body
 * @param {string} defaultChannel
 * @returns {import('../../core/types/ports.d.ts').InboundEnvelope}
 */
export function normalizeWebhookPayload(body, defaultChannel = 'webhook') {
  if (!body || typeof body !== 'object') {
    throw new Error('Webhook payload must be a JSON object');
  }
  const channel = String(body.channel || defaultChannel).trim();
  const conversationId = String(body.conversationId ?? body.chatId ?? body.roomId ?? '').trim();
  const senderId = String(body.senderId ?? body.userId ?? body.from ?? '').trim();
  const messageId = String(body.messageId ?? body.id ?? '').trim();
  const text = String(body.text ?? body.content ?? '').trim();
  const ts = Number.isFinite(body.ts) ? Number(body.ts) : Date.now();

  if (!conversationId || !senderId || !messageId) {
    throw new Error('Webhook payload requires conversationId, senderId, and messageId');
  }

  return {
    channel,
    conversationId,
    senderId,
    messageId,
    text,
    ts,
    ...(body.quotedMessageId ? { quotedMessageId: String(body.quotedMessageId) } : {}),
    ...(body.quotedTaskId != null ? { quotedTaskId: Number(body.quotedTaskId) } : {}),
    ...(Array.isArray(body.attachments) ? { attachments: body.attachments } : {}),
    raw: body,
  };
}

/**
 * Create a generic Webhook / HTTP Bridge ChannelAdapter.
 *
 * @param {{
 *   id?: string,
 *   preset?: keyof typeof CHANNEL_PRESETS,
 *   capabilities?: Partial<import('../../core/types/ports.d.ts').ChannelCapabilities>,
 *   host?: string,
 *   port?: number,
 *   authToken?: string,
 *   onSendReply?: (target: any, payload: any) => Promise<any> | any,
 *   replyUrl?: string,
 *   fetchImpl?: typeof fetch,
 * }} [options]
 */
export function createWebhookChannelAdapter(options = {}) {
  const id = options.id ?? options.preset ?? 'webhook';
  const baseCaps = CHANNEL_PRESETS[options.preset ?? id] ?? CHANNEL_PRESETS.webhook;
  const caps = Object.freeze({ ...baseCaps, ...(options.capabilities ?? {}) });

  /** @type {Set<(env: any) => void | Promise<void>>} */
  const listeners = new Set();
  /** @type {import('node:http').Server | null} */
  let server = null;
  let boundPort = options.port ?? 0;

  async function emit(body) {
    const env = normalizeWebhookPayload(body, id);
    const deliveries = [];
    for (const fn of listeners) {
      deliveries.push(Promise.resolve(fn(env)));
    }
    await Promise.all(deliveries);
    return env;
  }

  async function sendReply(target, payload) {
    if (options.onSendReply) {
      const res = await options.onSendReply(target, payload);
      return res && typeof res === 'object' && 'ok' in res ? res : { ok: true };
    }
    if (options.replyUrl) {
      const doFetch = options.fetchImpl ?? fetch;
      const resp = await doFetch(options.replyUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(options.authToken ? { authorization: `Bearer ${options.authToken}` } : {}),
        },
        body: JSON.stringify({ target, payload }),
      });
      return { ok: resp.ok, message: resp.ok ? undefined : `HTTP ${resp.status}` };
    }
    return { ok: true, message: 'no-op reply sink' };
  }

  async function start() {
    if (server) return;
    server = createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, channel: id, capabilities: caps }));
        return;
      }
      if (req.method === 'POST' && req.url === '/ingress') {
        if (options.authToken) {
          const auth = req.headers.authorization ?? '';
          if (auth !== `Bearer ${options.authToken}`) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
            return;
          }
        }
        try {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const env = await emit(body);
          res.writeHead(202, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, messageId: env.messageId }));
        } catch (err) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(err?.message ?? err) }));
        }
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') boundPort = addr.port;
        resolve();
      });
    });
  }

  async function stop() {
    if (!server) return;
    const srv = server;
    server = null;
    await new Promise((resolve) => srv.close(() => resolve()));
  }

  return {
    id,
    capabilities: () => caps,
    get port() {
      return boundPort;
    },
    emit,
    ingress: {
      subscribe(handler) {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
      start,
      stop,
    },
    reply: {
      send: sendReply,
    },
    notify: {
      async send(alert) {
        return sendReply(
          { channel: id, conversationId: 'default' },
          { kind: 'alert', taskId: alert.taskId, text: `[${alert.displayId}] ${alert.title} (${alert.status})\n${alert.summary}\n下一步：${alert.ask}` },
        );
      },
    },
  };
}
