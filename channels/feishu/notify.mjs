// TaskPier — Feishu alert channel (D18-design: only three statuses push).
// Scans the task store for waiting_decision / blocked / review tasks and
// pushes alerts via lark-cli (bot identity). Idempotent: an `alert_sent`
// event per task suppresses re-pushes within the dedup window.
//
// Usage:
//   node channels/feishu/notify.mjs [--db <path>] [--user-id <openId>]
//        [--window-min <minutes=10>] [--force] [--dry-run] [--print]
//
// --print  : render messages and print JSON without contacting lark-cli (tests)
// --dry-run: build+send via lark-cli but with its own --dry-run (no delivery)
// recipient: --user-id > TASKPIER_FEISHU_TO env

import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { resolveDbPath } from '../../core/src/dbpath.mjs';
import { openStore } from '../../core/src/store.mjs';
import { loadWatchdogState, mutateWatchdogState } from './watchdog-state.mjs';

const ALERT_STATUSES = ['waiting_decision', 'blocked', 'review'];

function parseArgs(argv) {
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i !== -1 ? argv[i + 1] : undefined;
  };
  const has = (flag) => argv.includes(flag);
  return {
    db: get('--db'),
    userId: get('--user-id') ?? process.env.TASKPIER_FEISHU_TO,
    windowMin: Number(get('--window-min') ?? 10),
    force: has('--force'),
    dryRun: has('--dry-run'),
    print: has('--print'),
  };
}

function renderMessage(task) {
  const ref = `#${task.id}`; // chat shorthand; core accepts #N / tp-N / N
  const lines = [`【VibeMission】${ref} ${task.title}`];
  if (task.status === 'blocked') {
    lines.push(`⛔ 状态：阻塞`, `原因：${task.blocked_reason ?? '(未填)'}`, `动作：请到 ZCode 解除阻塞（或回复"取消 ${ref}"）`);
  } else if (task.status === 'waiting_decision') {
    lines.push(`❓ 状态：待你拍板`, `问题：${task.decision_question ?? ''}`);
    const opts = Array.isArray(task.decision_options) ? task.decision_options : [];
    if (opts.length) lines.push(`选项：${opts.join(' / ')}（回复选项文字即可）`);
  } else if (task.status === 'review') {
    lines.push(`✅ 状态：已完成，等验收`, `动作：回复"通过 ${ref}"或"打回 ${ref} + 意见"`);
  }
  return lines.join('\n');
}

/** @returns {{pushed: Array, skipped: Array}} */
export function collect(store, { windowMin = 10, force = false } = {}) {
  const pushed = [];
  const skipped = [];
  for (const task of store.listByStatus(ALERT_STATUSES, 50)) {
    const events = store.listEvents(task.id, 30);
    const lastAlert = events.find((e) => e.kind === 'alert_sent');
    if (!force && lastAlert && Date.now() - lastAlert.ts < windowMin * 60_000) {
      skipped.push({ displayId: task.displayId, reason: 'deduped' });
      continue;
    }
    pushed.push({ task, message: renderMessage(task) });
  }
  return { pushed, skipped };
}

function resolveLarkCli() {
  // Prefer the npm entry script (no shell → arguments with spaces/newlines
  // pass intact); fall back to the command on PATH for non-Windows setups.
  const appData = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming');
  const runJs = join(appData, 'npm', 'node_modules', '@larksuite', 'cli', 'scripts', 'run.js');
  if (existsSync(runJs)) return { cmd: process.execPath, base: [runJs] };
  return { cmd: 'lark-cli', base: [] };
}

function sendViaLarkCli(message, userId, dryRun) {
  const { cmd, base } = resolveLarkCli();
  const args = [...base, 'im', '+messages-send', '--as', 'bot', '--user-id', userId, '--text', message];
  if (dryRun) args.push('--dry-run');
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 30_000 });
  if (r.error) return { ok: false, error: r.error.message };
  try {
    const out = JSON.parse(r.stdout);
    return { ok: out.ok === true, data: out.data ?? null, stderr: r.stderr?.slice(0, 300) };
  } catch {
    return { ok: false, error: `unparseable output: ${(r.stdout || r.stderr || '').slice(0, 300)}` };
  }
}

// ---- Watchdog 告警（值守会话用，scripts/watchdog.mjs 的发现 → 直调通道） ------
// watchdog 发现不是任务：无法走 alert_sent 事件幂等（events.task_id NOT NULL，
// 见 docs/implementation-gaps.md G5）。幂等状态持久化在 suppress-state.json
// （channels/feishu/watchdog-state.mjs：原子写 + 锁内原子 claim）：
//  - claim-then-send：先原子 claim 再发送——值守会话重启不重发、并发调用不双发；
//  - 只有确认发送成功才返回可提交 keys；发送失败释放 claim 保留待重试（P2-1）；
//  - 告警键带故障实例指纹（P2-2）：type:object@fingerprint，同对象新故障是新键
//    不会被旧键吞；发现消失或指纹变化 → 旧 incident 自动移入 resolved（恢复即关闭）。
// 只推 immediate 级发现。findings 必须传整份报告的 findings（不要筛选——
// 漏掉的发现会被持久层当作"已恢复"误关闭）。

export function watchdogKey(f) {
  return `${f.type}:${f.object}`;
}

/** 告警键 = type:object@fingerprint（无指纹时退回 type:object，向后兼容）。 */
export function suppressionKey(f) {
  const base = watchdogKey(f);
  return f.fingerprint ? `${base}@${f.fingerprint}` : base;
}

export function renderWatchdogMessage(findings, { generatedAt } = {}) {
  const lines = [`【VibeMission 看门狗】${findings.length} 条发现需要 owner 处理`];
  if (generatedAt) lines.push(`报告时间：${generatedAt}`);
  for (const f of findings) {
    lines.push('', `⛔ [${f.type}] ${f.object}`, `证据：${f.evidence}`, `建议：${f.suggestedAction}`);
  }
  return lines.join('\n');
}

/**
 * 值守会话每轮调用：把"需要 owner 处理"的发现推给 owner。
 * @param {Array} findings scripts/watchdog.mjs 报告里的 findings 数组（整份，不要筛选）
 * @param {string} [statePath] 幂等状态文件路径（建议 offices/<product>/reports/watchdog/
 *   suppress-state.json）；传入即启用持久化幂等（重启不重发、并发不双发）
 * @param {string[]} [suppressKeys] 额外的内存抑制清单（watchdogKey/suppressionKey，
 *   与持久层叠加生效；不传 statePath 时它是唯一的幂等手段，无并发保障）
 * @param {Function} [send] 发送实现（默认 sendViaLarkCli，测试注入）
 */
export function notifyWatchdog({ findings = [], userId, dryRun = false, suppressKeys = [], statePath, send = sendViaLarkCli, generatedAt, now = new Date() } = {}) {
  const immediate = findings.filter((f) => f.severity === 'immediate');
  const result = { sent: false, dryRun, message: null, keys: [] };

  if (statePath) {
    // P1-5：加载幂等状态（缺失/损坏 → 空状态：宁可重发，不可吞报）
    const loaded = loadWatchdogState(statePath);
    if (loaded.corrupted) result.corrupted = true;
    // P2-2：恢复关闭——当前发现里已消失、或指纹已变（同对象新故障）的旧 incident
    // 移入 resolved。恢复后再停摆/新故障是新键，不会被旧键吞。
    mutateWatchdogState(statePath, (s) => {
      const bases = new Set(findings.map((f) => `${f.type}:${f.object}`));
      const currentKeys = new Set(immediate.map(suppressionKey));
      for (const [key, meta] of Object.entries(s.active)) {
        if (!bases.has(meta.base ?? key.split('@')[0]) || !currentKeys.has(key)) {
          s.resolved[key] = { ...meta, resolvedAt: now.toISOString() };
          delete s.active[key];
        }
      }
    }, { now });
  }

  const inMemory = new Set(suppressKeys);
  let activeKeys = null;
  if (statePath) activeKeys = loadWatchdogState(statePath).state.active; // 关闭后的最新状态
  const pending = immediate.filter((f) => {
    const key = suppressionKey(f);
    if (inMemory.has(key)) return false;
    if (activeKeys && activeKeys[key]) return false;
    return true;
  });

  if (pending.length === 0) {
    result.reason = immediate.length ? 'suppressed' : 'none-immediate';
    return result;
  }
  if (!userId) {
    // P2-1：缺收件人 = 未发送 → 不返回可提交 keys（保留待重试）
    result.reason = 'recipient-missing';
    return result;
  }

  // P2-1：dry-run 没有真实送达 → 不 claim、不返回可提交 keys
  if (dryRun) {
    result.message = renderWatchdogMessage(pending, { generatedAt });
    result.reason = 'dry-run';
    return result;
  }

  // P1-5：claim-then-send——先原子 claim 再发送，并发两个调用只有一个拿到
  // 发送权（不双发）；发送失败释放本次 claim，保留待重试（下一轮重发）。
  let claimed = null;
  if (statePath) {
    claimed = mutateWatchdogState(statePath, (s) => {
      const got = [];
      for (const f of pending) {
        const key = suppressionKey(f);
        if (!s.active[key]) {
          s.active[key] = { base: `${f.type}:${f.object}`, firstSeen: now.toISOString(), lastSentAt: now.toISOString() };
          got.push(key);
        }
      }
      return got;
    }, { now });
    if (claimed.length === 0) {
      result.reason = 'suppressed'; // 并发对手已 claim（正在发送）
      return result;
    }
  }

  const message = renderWatchdogMessage(pending, { generatedAt });
  result.message = message;
  const r = send(message, userId, dryRun);
  result.result = r;
  if (!(r && r.ok)) {
    if (statePath && claimed.length > 0) {
      // P2-1：发送失败 → 释放本次 claim，保留待重试（下一轮重发，不吞报）
      mutateWatchdogState(statePath, (s) => {
        for (const key of claimed) delete s.active[key];
      }, { now });
    }
    result.reason = 'send-failed';
    return result;
  }

  result.sent = true;
  result.keys = statePath ? claimed : pending.map(suppressionKey);
  return result;
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const dbPath = opts.db ?? resolveDbPath();
  const store = openStore(dbPath);
  const { pushed, skipped } = collect(store, { windowMin: opts.windowMin, force: opts.force });

  if (opts.print) {
    console.log(JSON.stringify({ db: dbPath, messages: pushed.map((p) => ({ displayId: p.task.displayId, message: p.message })), skipped }, null, 2));
    store.close();
    return;
  }

  if (!opts.userId) {
    console.error('recipient missing: pass --user-id <openId> or set TASKPIER_FEISHU_TO');
    store.close();
    process.exit(2);
  }

  const results = [];
  for (const { task, message } of pushed) {
    const r = sendViaLarkCli(message, opts.userId, opts.dryRun);
    if (r.ok && !opts.dryRun) {
      store.appendEvent(task.id, 'alert_sent', 'channel:feishu', { to: opts.userId, messageId: r.data?.message_id ?? null });
    }
    results.push({ displayId: task.displayId, ok: r.ok, dryRun: opts.dryRun, messageId: r.data?.message_id ?? null, error: r.error ?? null });
  }
  console.log(JSON.stringify({ db: dbPath, pushed: results, skipped }, null, 2));
  store.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
