/**
 * TaskPier / VibeMission adapter port declarations (D13, D23, docs/adapters.md §1.2).
 *
 * These are hand-maintained .d.ts for adapter authors; the runtime contract is
 * the same shapes in JSDoc. Core NEVER imports adapters — adapters implement
 * ports, core consumes them via the host plugin wrapper or channel pipeline.
 *
 * Symmetrical architecture:
 *  - Downward (execution side): HostAdapter (ZCode / ACP / WorkBuddy)
 *  - Upward (human interaction side): ChannelAdapter (Feishu / WeChat / WeCom /
 *    Telegram / Slack / generic Webhook / Board)
 *
 * Host capability tiers (runtime-detected via `capabilities()`, never hardcoded):
 *  - Tier 2: dispatch='native'   — host exposes session APIs (e.g. ZCode session tools)
 *  - Tier 1: dispatch='cli'      — host has a CLI/headless mode (spawn + resume via ACP)
 *  - Tier 0: dispatch=null       — observe-only; core degrades to register/track/alert
 */

export type DispatchMode = 'native' | 'cli' | null;
export type SurfaceMode = 'panel' | null;

export interface CapabilitySet {
  dispatch: DispatchMode;
  observe: boolean;
  surface: SurfaceMode;
}

/** Reference to a host-side task session. Opaque to core — adapters own its shape. */
export interface SessionRef {
  readonly host: string;
  /** Tier 2: host session id; Tier 1: process/task record id; Tier 0: never created. */
  readonly sessionId: string;
  readonly workspace?: string;
}

export interface DispatchSpec {
  title: string;
  /** Full instruction injected into the task session. */
  prompt: string;
  workspace?: string;
  project?: string;
}

export interface Ack {
  ok: boolean;
  message?: string;
  messageId?: string;
}

export interface WaitResult {
  /** SessionRefs that satisfied the wait condition. */
  settled: SessionRef[];
  timedOut: boolean;
}

export type HostEventKind =
  | 'session_started'
  | 'activity'
  | 'waiting_on_user'
  | 'blocked'
  | 'stopped'
  | 'failed';

export interface HostEvent {
  kind: HostEventKind;
  ref: SessionRef;
  ts: number;
  detail?: string;
}

export interface DispatchPort {
  create(spec: DispatchSpec): Promise<SessionRef>;
  send(ref: SessionRef, message: string): Promise<Ack>;
  wait(refs: SessionRef[], mode: 'any' | 'all', timeoutMs: number): Promise<WaitResult>;
  interrupt(ref: SessionRef): Promise<Ack>;
  /** Optional capability — implement only if the host can return session context. */
  readContext?(ref: SessionRef): Promise<string>;
}

export interface ObservePort {
  /** Push-based; returns an unsubscribe function. */
  subscribe(handler: (event: HostEvent) => void): () => void;
}

/** Outbound alert channel — orthogonal family to HostAdapter (feishu/wechat/slack/telegram). */
export interface Alert {
  taskId: number;
  displayId: string;
  title: string;
  status: 'waiting_decision' | 'blocked' | 'review';
  summary: string;
  /** What the user should do next, rendered for the channel. */
  ask: string;
}

export interface NotifyPort {
  send(alert: Alert): Promise<Ack>;
}

export interface HostAdapter {
  readonly id: string;
  capabilities(): CapabilitySet;
  dispatch?: DispatchPort;
  observe?: ObservePort;
}

/* ========================================================================== *
 * ChannelAdapter — Channel-Agnostic Human Interaction Port (v0.9.0)
 * ========================================================================== */

export type ChannelIngressMode = 'push' | 'poll' | 'webhook';

/**
 * Runtime-declared channel capabilities so the ingress pipeline automatically
 * degrades replies (e.g. plain-text natural language for WeChat where cards
 * and in-place message edits are unsupported).
 */
export interface ChannelCapabilities {
  supportsQuote: boolean;
  supportsEdit: boolean;
  supportsCard: boolean;
  supportsThread: boolean;
  ingressMode: ChannelIngressMode;
}

export interface InboundAttachment {
  kind: 'image' | 'file' | 'audio' | 'other';
  url?: string;
  name?: string;
  mime?: string;
}

/**
 * Standardized inbound message envelope produced by every ChannelAdapter.
 * The ingress aggregator, L0 router, and core ledger only ever read this shape.
 */
export interface InboundEnvelope {
  /** Channel identifier, e.g. 'feishu' | 'wechat' | 'wecom' | 'telegram' | 'slack' | 'webhook' | 'board'. */
  channel: string;
  /** Channel-private opaque chat/group/DM identifier. */
  conversationId: string;
  /** Channel-private sender identifier. */
  senderId: string;
  /** Stable idempotency key from the channel. */
  messageId: string;
  /** Plain-text message body (mentions/formatting normalized by the adapter). */
  text: string;
  /** Epoch milliseconds when the message was sent or received. */
  ts: number;
  /** Optional channel message ID being replied to / quoted. */
  quotedMessageId?: string;
  /** Optional resolved VibeMission task ID if the channel mapped a quoted card/message. */
  quotedTaskId?: number;
  attachments?: InboundAttachment[];
  /** Optional channel-specific raw payload preserved only for debugging. */
  raw?: unknown;
}

export interface ReplyTarget {
  channel: string;
  conversationId: string;
  replyToMessageId?: string;
  threadId?: string;
}

export interface ReplyPayload {
  /** Always required — plain-text fallback for channels without rich cards. */
  text: string;
  kind: 'ack' | 'clarify' | 'reply' | 'alert';
  taskId?: number;
  /** Optional structured card payload; stripped automatically when capabilities.supportsCard=false. */
  card?: Record<string, unknown>;
}

export interface IngressPort {
  /** Subscribe to normalized inbound envelopes; returns an unsubscribe function. */
  subscribe(handler: (envelope: InboundEnvelope) => void | Promise<void>): () => void;
  start?(): Promise<void>;
  stop?(): Promise<void>;
}

export interface ReplyPort {
  send(target: ReplyTarget, payload: ReplyPayload): Promise<Ack>;
  /** Optional — only implemented when capabilities.supportsEdit=true. */
  edit?(messageId: string, payload: ReplyPayload): Promise<Ack>;
}

export interface ChannelAdapter {
  readonly id: string;
  capabilities(): ChannelCapabilities;
  ingress?: IngressPort;
  reply?: ReplyPort;
  notify?: NotifyPort;
}
