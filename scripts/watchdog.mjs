// VibeMission watchdog — "系统盯着系统，异常才找人"（docs/watchdog.md）。
// 独立巡检脚本：检查任务会话停摆（宿主 JSONL 日志）与 PR/CI 状态（gh），
// 输出发现报告到 stdout。只报可验证事实，不做推断；脚本本身不联网告警，
// 飞书推送由值守会话调 channels/feishu/notify.mjs 的 notifyWatchdog 完成。
//
// Usage:
//   node scripts/watchdog.mjs --config <config.json> [--format md|json]
//
// Config:
//   {
//     "sessions": [{ "name": "#39 支付对账", "sessionId": "sess_0a4e5a6a" }],
//     "logsDir": "C:/Users/24424/.zcode/cli/log",
//     "stallThresholdMinutes": 10,
//     "repos": [{ "owner": "StarDust-AI-Labs", "name": "vibe-mission", "branches": ["feat/x"] }],
//     "ghPath": "C:/Users/24424/tools/gh/bin/gh.exe"          // 可选；默认 PATH 上的 gh
//   }
//
// branches 可省略 = 检查该仓库全部开放 PR（gh 调用不带 --head）。
// Exit codes: 0 = 无发现；1 = 有发现；2 = 配置错误。
// sessionId 支持完整 id 或前缀（宿主日志 sessionId 为 sess_<uuid>，前缀匹配与
// offices 原型 watchdog.sh 的 grep 行为一致），按精确相等或 startsWith 匹配。

import { existsSync, readFileSync, createReadStream } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const SEVERITY = {
  session_stall: 'immediate',
  pr_changes_requested: 'immediate',
  ci_failed: 'immediate',
  monitor_unavailable: 'immediate', // gh 失效 = PR/CI 监控盲区，与发现同级告警
  log_missing: 'immediate',         // 证据源不可用 = 停摆检测盲区，不允许静默降级为日报
  session_unseen: 'daily',
  data_source_anomaly: 'daily',     // 日志时间戳乱序：判据时序证据不可靠
  evidence_invalid: 'daily',        // 时间戳无法解析：相关事件不能作为证据
  clock_skew: 'daily',              // 未来时间戳：疑似时钟回拨/漂移
};

const SUGGESTED_ACTION = {
  session_stall: '通知 owner 处理：被盯会话已停摆（判据见证据），由 owner 决定跟进方式；值守不催办、不向任务会话发指令',
  pr_changes_requested: '通知 owner 处理：PR 被要求返修，由 owner 决定转交方式；值守不代答、不改码',
  ci_failed: '通知 owner 处理：CI 失败（证据含失败 check 链接），由 owner 决定返修安排',
  monitor_unavailable: '通知 owner 处理：gh 不可用，PR/CI 检查盲区，需 owner 修复 gh 或其登录状态',
  log_missing: '通知 owner 处理：监控证据源不可用（宿主日志缺失），停摆检查盲区，需 owner 修复 logsDir 或拉起宿主',
  session_unseen: '通知 owner 处理：核对 sessionId 配置，或将已闭环任务从监控清单移除',
  data_source_anomaly: '通知 owner 处理：日志时间戳乱序，停摆判据的时序证据不可靠',
  evidence_invalid: '通知 owner 处理：日志含无法解析的时间戳，相关事件不能作为停摆证据',
  clock_skew: '通知 owner 处理：日志时间戳来自未来（超出容差），疑似系统时钟回拨/漂移',
};

// 停摆状态机（P1-1）：turn 结束事件只有两个；"已开始未结束"的操作类型来自
// 宿主在崩溃场景下会留下的 started 事件（turn / 工具调用 / 模型请求）。
const TURN_END_EVENTS = new Set(['turn.completed', 'turn.failed']);
const TURN_START_PREFIXES = ['turn.', 'tool.', 'model.'];
// 未来时间戳容差（P2-4）：超出即报 clock_skew，年龄不可信不判停摆
const FUTURE_TOLERANCE_MS = 5 * 60_000;

function isTurnStartEvent(event) {
  if (event === 'turn.started') return true;
  if (!event.endsWith('.started')) return false;
  return TURN_START_PREFIXES.some((p) => event.startsWith(p));
}

function parseArgs(argv) {
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i !== -1 ? argv[i + 1] : undefined;
  };
  const has = (flag) => argv.includes(flag);
  return {
    config: get('--config'),
    format: get('--format') ?? 'md',
    help: has('--help') || has('-h'),
  };
}

/** 严格校验 config；返回 {config} 或 {error}（配置错误 → exit 2）。 */
export function parseConfig(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'config 必须是 JSON 对象' };
  }
  const { sessions, repos, logsDir, stallThresholdMinutes, ghPath } = raw;
  if (sessions !== undefined && (!Array.isArray(sessions) || sessions.some((s) => !s || typeof s.name !== 'string' || typeof s.sessionId !== 'string'))) {
    return { error: 'sessions 必须是 [{name, sessionId}] 数组' };
  }
  if (repos !== undefined && (!Array.isArray(repos) || repos.some((r) => !r || typeof r.owner !== 'string' || typeof r.name !== 'string'))) {
    return { error: 'repos 必须是 [{owner, name, branches?}] 数组' };
  }
  // P1-3：branches 可省略（= 检查全部开放 PR），但存在时必须是非空字符串数组——
  // 不允许静默归一成空数组导致"看起来在监控、实际零查询"。
  if (repos !== undefined && Array.isArray(repos) && repos.some((r) => r && r.branches !== undefined && (!Array.isArray(r.branches) || r.branches.length === 0 || r.branches.some((b) => typeof b !== 'string' || b.length === 0)))) {
    return { error: 'repos 的 branches 必须是非空字符串数组（省略 branches = 检查该仓库全部开放 PR）' };
  }
  if ((!Array.isArray(sessions) || sessions.length === 0) && (!Array.isArray(repos) || repos.length === 0)) {
    return { error: 'config 至少要有 sessions[] 或 repos[] 之一' };
  }
  if (logsDir !== undefined && (typeof logsDir !== 'string' || logsDir.length === 0)) {
    return { error: 'logsDir 必须是非空字符串' };
  }
  if (stallThresholdMinutes !== undefined && !(Number.isFinite(stallThresholdMinutes) && stallThresholdMinutes > 0)) {
    return { error: 'stallThresholdMinutes 必须是正数' };
  }
  const normalizedRepos = (repos ?? []).map((r) => ({
    owner: r.owner,
    name: r.name,
    branches: Array.isArray(r.branches) ? r.branches : [],
  }));
  return {
    config: {
      sessions: (sessions ?? []).map((s) => ({ name: s.name, sessionId: s.sessionId })),
      logsDir: logsDir ?? null,
      stallThresholdMinutes: stallThresholdMinutes ?? 10,
      repos: normalizedRepos,
      ghPath: typeof ghPath === 'string' && ghPath.length > 0 ? ghPath : (process.env.WATCHDOG_GH ?? 'gh'),
    },
  };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 本地时区日期串，与宿主日志文件名（zcode-YYYY-MM-DD.jsonl）的滚动口径一致。 */
export function localDateStr(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function logFilePaths(logsDir, now) {
  const today = localDateStr(now);
  const yesterday = localDateStr(new Date(now.getTime() - 86_400_000));
  return [join(logsDir, `zcode-${today}.jsonl`), join(logsDir, `zcode-${yesterday}.jsonl`)];
}

function matchesSession(lineSessionId, target) {
  return lineSessionId === target || (target.length > 0 && lineSessionId.startsWith(target));
}

/**
 * 在单个日志文件里找每个目标会话的最新事件（流式读取，容忍坏行）。
 * "最新"按时间戳取最大者而非文件末行——异步写日志可能乱序（P2-3）；
 * 同时记录该会话首次出现的时间倒序与无效时间戳，供上层报数据源异常。
 * @returns {Promise<Map<string, {event: string|null, timestamp: string|null, ts: number|null, line: number, anomaly?: object, invalid?: object}>>}
 */
async function scanLogFile(filePath, targets) {
  const last = new Map();
  if (!existsSync(filePath)) return last;
  const rl = createInterface({ input: createReadStream(filePath), crlfDelay: Infinity });
  let lineNo = 0;
  for await (const line of rl) {
    lineNo += 1;
    if (!line.includes('sess_')) continue; // 快速剪枝：会话行必含 sess_
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue; // 坏行不作为证据
    }
    const sid = obj?.sessionId;
    if (typeof sid !== 'string' || typeof obj.event !== 'string' || typeof obj.timestamp !== 'string') continue;
    for (const t of targets) {
      if (!matchesSession(sid, t.sessionId)) continue;
      const cur = { event: obj.event, timestamp: obj.timestamp, line: lineNo, ts: Date.parse(obj.timestamp) };
      let rec = last.get(t.sessionId);
      if (!rec) {
        rec = { event: null, timestamp: null, ts: null, line: 0 };
        last.set(t.sessionId, rec);
      }
      if (Number.isFinite(cur.ts)) {
        // P2-3：文件顺序上出现时间倒序（后写的行时间戳更早）→ 数据源异常
        if (rec.ts !== null && cur.ts < rec.ts && !rec.anomaly) {
          rec.anomaly = { timestamp: cur.timestamp, atLine: cur.line, earlierThan: rec.timestamp, earlierThanLine: rec.line };
        }
        if (rec.ts === null || cur.ts > rec.ts) {
          rec.event = cur.event;
          rec.timestamp = cur.timestamp;
          rec.ts = cur.ts;
          rec.line = cur.line;
        }
      } else if (!rec.invalid) {
        // P2-4：无效时间戳不静默跳过，记录首例供上报
        rec.invalid = { event: cur.event, timestamp: cur.timestamp, line: cur.line };
      }
    }
  }
  return last;
}

/** 组装一条发现；fingerprint 是故障实例指纹（P2-2），进告警键防止旧键吞新故障。 */
function finding(type, object, evidence, fingerprint) {
  return {
    type,
    object,
    severity: SEVERITY[type],
    evidence,
    suggestedAction: SUGGESTED_ACTION[type],
    ...(fingerprint ? { fingerprint } : {}),
  };
}

/**
 * 会话停摆检查（"已开始未结束"状态机 + 时间阈值）。发现类型：
 *  - log_missing          今日与昨日日志文件都不存在（检查不可用，immediate）
 *  - session_unseen       两份日志里都没有该 sessionId（配置疑错或任务已闭环）
 *  - session_stall        最新事件为 turn.failed（已失败）或 turn/tool/model 的
 *                         started 事件（已开始未结束，疑似进程崩溃）且超阈值
 *  - data_source_anomaly  同会话日志时间戳乱序（daily，判据时序证据不可靠）
 *  - evidence_invalid     事件时间戳无法解析（daily）
 *  - clock_skew           事件时间戳来自未来且超容差（daily，不据此判停摆）
 */
export async function collectSessionFindings({ sessions, logsDir, stallThresholdMinutes, now = new Date() }) {
  const findings = [];
  if (sessions.length === 0) return findings;
  if (!logsDir) {
    findings.push(finding('log_missing', '(logsDir 未配置)', 'config 缺少 logsDir，无法读取宿主日志', localDateStr(now)));
    return findings;
  }
  const paths = logFilePaths(logsDir, now);
  if (!paths.some((p) => existsSync(p))) {
    findings.push(finding('log_missing', logsDir, `未找到宿主日志：${paths.join(' 与 ')} 均不存在`, localDateStr(now)));
    return findings;
  }
  const seen = new Map(); // 今日优先，昨日只补今日没有的会话
  for (const p of paths) {
    const last = await scanLogFile(p, sessions);
    for (const [sid, ev] of last) if (!seen.has(sid)) seen.set(sid, { ...ev, file: p });
  }
  const thresholdMs = stallThresholdMinutes * 60_000;
  for (const s of sessions) {
    const ev = seen.get(s.sessionId);
    if (!ev) {
      findings.push(finding('session_unseen', `${s.name}（${s.sessionId}）`, `今日与昨日日志中均无该 sessionId：${paths.join(' , ')}`));
      continue;
    }
    if (ev.invalid) {
      findings.push(finding('evidence_invalid', `${s.name}（${s.sessionId}）`, `事件 ${ev.invalid.event} @ ${ev.invalid.timestamp}（${ev.file}:${ev.invalid.line}）时间戳无法解析，不能作为停摆判据`));
    }
    if (ev.anomaly) {
      findings.push(finding('data_source_anomaly', `${s.name}（${s.sessionId}）`, `日志时间戳乱序：${ev.anomaly.timestamp}（行 ${ev.anomaly.atLine}）早于 ${ev.anomaly.earlierThan}（行 ${ev.anomaly.earlierThanLine}），出自 ${ev.file}`));
    }
    if (ev.event === null) continue; // 该会话只有无效时间戳事件，无从判停摆
    // P1-1 状态机：turn.failed = 已失败；started 结尾的操作事件 = 已开始未结束
    const isFailedEnd = ev.event === 'turn.failed';
    const isUnfinishedStart = !TURN_END_EVENTS.has(ev.event) && isTurnStartEvent(ev.event);
    if (!isFailedEnd && !isUnfinishedStart) continue; // turn.completed / 普通活动 → 健康
    const ts = ev.ts;
    if (now.getTime() - ts < -FUTURE_TOLERANCE_MS) {
      // P2-4：未来时间戳 → clock-skew，年龄不可信，不判停摆也不静默
      findings.push(finding('clock_skew', `${s.name}（${s.sessionId}）`, `事件 ${ev.event} @ ${ev.timestamp} 来自未来（超出 ${FUTURE_TOLERANCE_MS / 60_000} 分钟容差），疑似系统时钟回拨/漂移，出自 ${ev.file}:${ev.line}`));
      continue;
    }
    const ageMin = Math.floor((now.getTime() - ts) / 60_000);
    if (now.getTime() - ts > thresholdMs) {
      const reason = isFailedEnd
        ? '最后事件 turn.failed'
        : `已开始未结束（最后事件 ${ev.event} 之后无 turn 结束事件，疑似进程崩溃/被终止）`;
      findings.push(
        finding('session_stall', `${s.name}（${s.sessionId}）`, `${reason} @ ${ev.timestamp}（距今 ${ageMin} 分钟，阈值 ${stallThresholdMinutes} 分钟），sessionId ${s.sessionId}，出自 ${ev.file}:${ev.line}`, ev.timestamp),
      );
    }
  }
  return findings;
}

/** gh statusCheckRollup 的单条 check 是否失败（checks 与 commit-status 两种形态）。 */
function isFailedCheck(c) {
  return (c.conclusion && ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'CANCELLED'].includes(c.conclusion)) ||
    c.state === 'FAILURE' || c.state === 'ERROR';
}

/** 从 gh statusCheckRollup 归纳 CI 结论：failed / pending / success / none。 */
export function deriveCiConclusion(rollup) {
  if (!Array.isArray(rollup) || rollup.length === 0) return 'none';
  if ((rollup ?? []).some(isFailedCheck)) return 'failed';
  const pending = rollup.some((c) =>
    (c.status && c.status !== 'COMPLETED') || c.state === 'PENDING' || c.state === 'EXPECTED');
  return pending ? 'pending' : 'success';
}

function failingCheckUrl(rollup) {
  const bad = (rollup ?? []).find(isFailedCheck);
  return bad?.detailsUrl ?? bad?.targetUrl ?? null;
}

const PR_FIELDS = 'number,title,state,url,reviewDecision,statusCheckRollup,updatedAt,headRefOid';

/** PR 级故障指纹（P2-2）：head SHA 优先，退回 updatedAt——同分支新提交即新指纹。 */
function prFingerprint(pr) {
  return `${pr.number}:${pr.headRefOid ?? pr.updatedAt ?? ''}`;
}

/**
 * PR/CI 检查。gh 探针失败、执行失败、未登录、输出不可解析——一律生成
 * monitor_unavailable 发现（immediate）并保留 skipped 留痕（P1-4）：
 * 无法检查 ≠ 没有异常，静默跳过会让 PR/CI 长期失察。
 * @param {Function} [run] spawnSync 同形函数（(cmd,args,opts)=>{status,stdout,stderr,error}），测试注入用
 * @returns {{findings: Array, observed: Array, skipped: Array}}
 */
export function collectRepoFindings({ repos, ghPath, now = new Date(), run = (cmd, args, opts) => spawnSync(cmd, args, opts) }) {
  const findings = [];
  const observed = [];
  const skipped = [];
  if (repos.length === 0) return { findings, observed, skipped };

  const dailyFp = localDateStr(now); // 监控自身失效的指纹：同日不重发，跨天重提醒
  const monitorUnavailable = (object, reason, detail) => {
    findings.push(finding('monitor_unavailable', object, `gh ${reason}：${detail}，PR/CI 检查本轮不可用`, dailyFp));
    skipped.push({ object, reason, detail });
  };

  const ghProbe = run(ghPath, ['--version'], { encoding: 'utf8', timeout: 15_000 });
  if (ghProbe.error || ghProbe.status !== 0) {
    monitorUnavailable(
      repos.map((r) => `${r.owner}/${r.name}`).join(', '),
      'gh_unavailable',
      ghProbe.error ? String(ghProbe.error.code ?? ghProbe.error.message) : `exit ${ghProbe.status}`,
    );
    return { findings, observed, skipped };
  }

  for (const repo of repos) {
    const slug = `${repo.owner}/${repo.name}`;
    // P1-3：省略 branches → 检查该仓库全部开放 PR（gh 调用不带 --head）
    const branches = (repo.branches && repo.branches.length > 0) ? repo.branches : [null];
    for (const branch of branches) {
      const object = branch ? `${slug}#${branch}` : slug;
      const args = branch
        ? ['pr', 'list', '--repo', slug, '--head', branch, '--state', 'all', '--limit', '5', '--json', PR_FIELDS]
        : ['pr', 'list', '--repo', slug, '--state', 'open', '--limit', '20', '--json', PR_FIELDS];
      const r = run(ghPath, args, { encoding: 'utf8', timeout: 30_000 });
      if (r.error) {
        monitorUnavailable(object, 'gh_unavailable', String(r.error.code ?? r.error.message));
        continue;
      }
      if (r.status !== 0) {
        const err = (r.stderr || '').slice(0, 200);
        monitorUnavailable(object, /auth|login/i.test(err) ? 'gh_auth_failed' : 'gh_error', err || `exit ${r.status}`);
        continue;
      }
      let prs;
      try {
        prs = JSON.parse(r.stdout);
      } catch {
        monitorUnavailable(object, 'gh_error', 'unparseable output');
        continue;
      }
      const open = prs.filter((p) => p.state === 'OPEN');
      if (open.length === 0) {
        const closed = prs[0]; // 最新一条（可能 MERGED/CLOSED）
        observed.push(closed
          ? { object, pr: `#${closed.number} ${closed.title}`, state: closed.state, ci: null, url: closed.url }
          : { object, state: 'no_open_pr' });
        continue;
      }
      for (const pr of open) {
        const ci = deriveCiConclusion(pr.statusCheckRollup);
        observed.push({ object, pr: `#${pr.number} ${pr.title}`, state: pr.state, review: pr.reviewDecision, ci, url: pr.url });
        if (pr.reviewDecision === 'CHANGES_REQUESTED') {
          findings.push(finding('pr_changes_requested', object, `PR #${pr.number} ${pr.title} reviewDecision=CHANGES_REQUESTED，${pr.url}`, prFingerprint(pr)));
        }
        if (ci === 'failed') {
          const url = failingCheckUrl(pr.statusCheckRollup);
          const failingNames = (pr.statusCheckRollup ?? []).filter(isFailedCheck)
            .map((c) => c.name ?? c.context ?? '').sort().join(',');
          findings.push(finding('ci_failed', object, `PR #${pr.number} ${pr.title} CI 失败${url ? `，失败 check：${url}` : ''}，${pr.url}`, `${prFingerprint(pr)}:${failingNames}`));
        }
      }
    }
  }
  return { findings, observed, skipped };
}

/** 组装报告对象（渲染前的单一事实源）。 */
export function buildReport({ findings, observed = [], skipped = [], configPath = null, now = new Date() }) {
  return {
    generatedAt: now.toISOString(),
    config: configPath,
    summary: {
      findings: findings.length,
      immediate: findings.filter((f) => f.severity === 'immediate').length,
    },
    findings,
    observed,
    skipped,
  };
}

export function renderMd(report) {
  const { generatedAt, summary, findings, observed, skipped } = report;
  const lines = [`# VibeMission 看门狗报告 — ${generatedAt}`, ''];
  lines.push(`发现 ${summary.findings} 条（需立即处理 ${summary.immediate} 条）`);
  if (findings.length === 0) lines.push('', '本轮无发现：被盯会话无停摆，PR/CI 无异常。');
  for (const f of findings) {
    const mark = f.severity === 'immediate' ? '⛔' : '•';
    lines.push('', `- ${mark} **[${f.type}]** ${f.object}`, `  - 证据：${f.evidence}`, `  - 建议：${f.suggestedAction}`);
  }
  if (observed.length) {
    lines.push('', '## 观察到（事实，非发现）');
    for (const o of observed) {
      const detail = o.pr ? ` ${o.pr} · state=${o.state}${o.review ? ` · review=${o.review}` : ''}${o.ci ? ` · ci=${o.ci}` : ''}${o.url ? ` · ${o.url}` : ''}` : ` ${o.state ?? ''}`;
      lines.push(`- ${o.object}${detail.trimEnd()}`);
    }
  }
  if (skipped.length) {
    lines.push('', '## 跳过（本轮无法检查）');
    for (const s of skipped) lines.push(`- ${s.object}：${s.reason}${s.detail ? `（${s.detail}）` : ''}`);
  }
  return lines.join('\n');
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help || !opts.config) {
    console.error('用法：node scripts/watchdog.mjs --config <config.json> [--format md|json]');
    process.exit(opts.help ? 0 : 2);
  }
  if (!['md', 'json'].includes(opts.format)) {
    console.error(`未知格式：--format ${opts.format}（可选 md|json）`);
    process.exit(2);
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(opts.config, 'utf8'));
  } catch (e) {
    console.error(`配置读取/解析失败：${e.message}`);
    process.exit(2);
  }
  const { config, error } = parseConfig(raw);
  if (error) {
    console.error(`配置错误：${error}`);
    process.exit(2);
  }

  const sessionFindings = await collectSessionFindings(config);
  const { findings: repoFindings, observed, skipped } = collectRepoFindings(config);
  const report = buildReport({ findings: [...sessionFindings, ...repoFindings], observed, skipped, configPath: opts.config });

  console.log(opts.format === 'json' ? JSON.stringify(report, null, 2) : renderMd(report));
  process.exit(report.findings.length > 0 ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
