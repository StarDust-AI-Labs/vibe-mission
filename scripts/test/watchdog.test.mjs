import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseConfig,
  localDateStr,
  collectSessionFindings,
  collectRepoFindings,
  deriveCiConclusion,
  buildReport,
  renderMd,
} from '../watchdog.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, '..', 'watchdog.mjs');

// ---- fixture 帮助函数 -------------------------------------------------------

let dir;
function freshDir() {
  dir = mkdtempSync(join(tmpdir(), 'watchdog-test-'));
  return dir;
}

function isoMinutesAgo(min) {
  return new Date(Date.now() - min * 60_000).toISOString();
}

function logLine(event, sessionId, minAgo) {
  // 形似宿主 JSONL 的最小事件行（timestamp/event/sessionId 是停摆判据的字段）
  return JSON.stringify({
    timestamp: isoMinutesAgo(minAgo),
    level: event === 'turn.failed' ? 'error' : 'info',
    event,
    module: 'core.runtime',
    message: `fixture ${event}`,
    sessionId,
  });
}

/** 写一份日志目录；entries: [dateOffsetDays, lines[]] */
function writeLogs(logsDir, ...entries) {
  mkdirSync(logsDir, { recursive: true });
  const now = new Date();
  for (const [daysAgo, lines] of entries) {
    const date = localDateStr(new Date(now.getTime() - daysAgo * 86_400_000));
    writeFileSync(join(logsDir, `zcode-${date}.jsonl`), lines.join('\n') + '\n');
  }
}

function writeConfig(obj) {
  const p = join(dir, 'config.json');
  writeFileSync(p, typeof obj === 'string' ? obj : JSON.stringify(obj));
  return p;
}

function runCli(configPath, format = 'json') {
  const args = [SCRIPT, '--config', configPath];
  if (format) args.push('--format', format);
  return spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
}

// ---- 端到端（spawn 真进程，断言退出码与报告） ---------------------------------

test('正常：最后事件非 turn.failed / turn.failed 但未超阈值 → 无发现退出 0', () => {
  freshDir();
  const logsDir = join(dir, 'log');
  writeLogs(logsDir, [0, [
    logLine('model.sdk.stream.completed', 'sess_healthy-1111', 1),
    logLine('turn.failed', 'sess_flaky-2222', 2), // 2 分钟前 < 阈值 10 → 尚不算停摆
    logLine('turn.completed', 'sess_flaky-2222', 1),
  ]]);
  const cfg = writeConfig({
    sessions: [
      { name: '#39 支付对账', sessionId: 'sess_healthy-1111' },
      { name: '#41 书页渲染', sessionId: 'sess_flaky-2222' },
    ],
    logsDir,
    stallThresholdMinutes: 10,
  });
  const r = runCli(cfg);
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.findings.length, 0);
  assert.equal(out.summary.immediate, 0);
});

test('停摆：最后事件 turn.failed 超阈值 → exit 1 + immediate 发现，证据带时间戳', () => {
  freshDir();
  const logsDir = join(dir, 'log');
  writeLogs(logsDir, [0, [
    logLine('turn.completed', 'sess_aaa-1234', 60),
    logLine('turn.failed', 'sess_aaa-1234', 40), // 最后一条=turn.failed，40 分钟前 > 10
  ]]);
  const cfg = writeConfig({
    sessions: [{ name: '#39 支付对账', sessionId: 'sess_aaa-1234' }],
    logsDir,
    stallThresholdMinutes: 10,
  });
  const r = runCli(cfg);
  assert.equal(r.status, 1);
  const out = JSON.parse(r.stdout);
  assert.equal(out.findings.length, 1);
  const f = out.findings[0];
  assert.equal(f.type, 'session_stall');
  assert.equal(f.severity, 'immediate');
  assert.match(f.evidence, /turn\.failed/);
  assert.match(f.evidence, /sess_aaa-1234/);
  assert.match(f.suggestedAction, /通知 owner/); // P1-6：建议一律"通知 owner 处理"
  assert.match(f.fingerprint, /T/); // P2-2：停摆指纹 = 失败事件时间戳
  assert.equal(out.summary.immediate, 1);
});

// ---- P1-1 crash/stale 状态机（fixture 覆盖）-----------------------------------

test('P1-1 crash：turn.started 后无结束事件且超阈值 → session_stall（疑似进程崩溃）', () => {
  freshDir();
  const logsDir = join(dir, 'log');
  writeLogs(logsDir, [0, [logLine('turn.started', 'sess_crash-1a2b', 40)]]);
  const cfg = writeConfig({
    sessions: [{ name: '#43 崩溃检测', sessionId: 'sess_crash-1a2b' }],
    logsDir,
    stallThresholdMinutes: 10,
  });
  const r = runCli(cfg);
  assert.equal(r.status, 1, `stderr: ${r.stderr}`);
  const f = JSON.parse(r.stdout).findings[0];
  assert.equal(f.type, 'session_stall');
  assert.equal(f.severity, 'immediate');
  assert.match(f.evidence, /已开始未结束/);
  assert.match(f.evidence, /turn\.started/);
});

test('P1-1 crash：工具调用 started 后无下文且超阈值 → session_stall', () => {
  freshDir();
  const logsDir = join(dir, 'log');
  writeLogs(logsDir, [0, [logLine('tool.execution.started', 'sess_tool-crash', 35)]]);
  const cfg = writeConfig({
    sessions: [{ name: '#43 工具后崩溃', sessionId: 'sess_tool-crash' }],
    logsDir,
    stallThresholdMinutes: 10,
  });
  const r = runCli(cfg);
  assert.equal(r.status, 1);
  const f = JSON.parse(r.stdout).findings[0];
  assert.equal(f.type, 'session_stall');
  assert.match(f.evidence, /tool\.execution\.started/);
});

test('P1-1 不误报：turn.started 刚发生（正常长任务）→ 无发现退出 0', () => {
  freshDir();
  const logsDir = join(dir, 'log');
  writeLogs(logsDir, [0, [logLine('turn.started', 'sess_running-1', 1)]]);
  const cfg = writeConfig({
    sessions: [{ name: '#43 正常长任务', sessionId: 'sess_running-1' }],
    logsDir,
    stallThresholdMinutes: 10,
  });
  const r = runCli(cfg);
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  assert.equal(JSON.parse(r.stdout).findings.length, 0);
});

test('P1-1 不误报：最后事件是模型流/普通活动（非 started 结尾）→ 不判崩溃', () => {
  freshDir();
  const logsDir = join(dir, 'log');
  // 模型流 completed ≠ turn 结束，但也不能证明"已开始未结束"——保守不报（避免
  // 仅凭长时间静默误报正常长任务）；turn.started 之后的崩溃才留下可验证的 started 证据
  writeLogs(logsDir, [0, [logLine('model.sdk.stream.completed', 'sess_quiet-1', 60)]]);
  const cfg = writeConfig({
    sessions: [{ name: '#43 静默长任务', sessionId: 'sess_quiet-1' }],
    logsDir,
    stallThresholdMinutes: 10,
  });
  const r = runCli(cfg);
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  assert.equal(JSON.parse(r.stdout).findings.length, 0);
});

// ---- P2-3 日志乱序（fixture 覆盖）---------------------------------------------

test('P2-3 乱序：旧 turn.failed 延迟写在较新 completed 之后 → 不误报停摆，报 data_source_anomaly', () => {
  freshDir();
  const logsDir = join(dir, 'log');
  // 文件顺序：completed @1min 先写，failed @40min 后写（异步延迟落盘）——
  // 旧实现盲取文件末行会误报停摆；新实现按时间戳取最大者
  writeLogs(logsDir, [0, [
    logLine('turn.completed', 'sess_reorder-1', 1),
    logLine('turn.failed', 'sess_reorder-1', 40),
  ]]);
  const cfg = writeConfig({
    sessions: [{ name: '#43 乱序误报', sessionId: 'sess_reorder-1' }],
    logsDir,
    stallThresholdMinutes: 10,
  });
  const r = runCli(cfg);
  assert.equal(r.status, 1, `stderr: ${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.findings.some((f) => f.type === 'session_stall'), false, '不应误报停摆');
  const anomaly = out.findings.find((f) => f.type === 'data_source_anomaly');
  assert.ok(anomaly, '应报 data_source_anomaly');
  assert.equal(anomaly.severity, 'daily');
  assert.match(anomaly.evidence, /乱序/);
});

test('P2-3 乱序反向：真实最新事件（failed @40min）先写、旧 completed 后写 → 仍判停摆（不漏报）', () => {
  freshDir();
  const logsDir = join(dir, 'log');
  // 文件顺序：failed @40min 先写，completed @1min(时间戳更旧? 不——completed 更新)…
  // 反向乱序：completed 时间戳较旧却后写 → 文件末行不是真实最新事件
  writeLogs(logsDir, [0, [
    logLine('turn.failed', 'sess_reorder-2', 40),
    logLine('turn.completed', 'sess_reorder-2', 50), // 时间戳比 failed 更旧却后写（延迟落盘的旧事件）
  ]]);
  const cfg = writeConfig({
    sessions: [{ name: '#43 乱序漏报', sessionId: 'sess_reorder-2' }],
    logsDir,
    stallThresholdMinutes: 10,
  });
  const r = runCli(cfg);
  assert.equal(r.status, 1);
  const out = JSON.parse(r.stdout);
  assert.equal(out.findings.some((f) => f.type === 'session_stall'), true, '按时间戳取最大者应判停摆（不漏报）');
  assert.ok(out.findings.some((f) => f.type === 'data_source_anomaly'));
});

// ---- P2-4 无效/未来时间戳（fixture 覆盖）---------------------------------------

test('P2-4 无效时间戳：turn.failed 时间戳无法解析 → evidence_invalid，不静默跳过', () => {
  freshDir();
  const logsDir = join(dir, 'log');
  const bad = JSON.stringify({ timestamp: 'not-a-timestamp', level: 'error', event: 'turn.failed', sessionId: 'sess_badts-1' });
  writeLogs(logsDir, [0, [bad]]);
  const cfg = writeConfig({
    sessions: [{ name: '#43 坏时间戳', sessionId: 'sess_badts-1' }],
    logsDir,
    stallThresholdMinutes: 10,
  });
  const r = runCli(cfg);
  assert.equal(r.status, 1, `stderr: ${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.findings.some((f) => f.type === 'session_stall'), false, '无有效时间戳不判停摆');
  const f = out.findings.find((x) => x.type === 'evidence_invalid');
  assert.ok(f, '应报 evidence_invalid');
  assert.equal(f.severity, 'daily');
  assert.match(f.evidence, /not-a-timestamp/);
});

test('P2-4 未来时间戳：turn.failed 来自未来 → clock_skew，不判停摆也不静默', () => {
  freshDir();
  const logsDir = join(dir, 'log');
  writeLogs(logsDir, [0, [logLine('turn.failed', 'sess_future-1', -30)]]); // 30 分钟后
  const cfg = writeConfig({
    sessions: [{ name: '#43 时钟回拨', sessionId: 'sess_future-1' }],
    logsDir,
    stallThresholdMinutes: 10,
  });
  const r = runCli(cfg);
  assert.equal(r.status, 1);
  const out = JSON.parse(r.stdout);
  assert.equal(out.findings.some((f) => f.type === 'session_stall'), false, '未来时间戳年龄不可信，不判停摆');
  const f = out.findings.find((x) => x.type === 'clock_skew');
  assert.ok(f, '应报 clock_skew');
  assert.equal(f.severity, 'daily');
});

test('停摆回退：今日日志缺失、昨日日志末条 turn.failed → 仍报停摆，证据出自昨日文件', () => {
  freshDir();
  const logsDir = join(dir, 'log');
  writeLogs(logsDir, [1, [logLine('turn.failed', 'sess_old-9f2e', 900)]]); // 只写昨日
  const cfg = writeConfig({
    sessions: [{ name: '#40 UI 升级', sessionId: 'sess_old-9f2e' }],
    logsDir,
    stallThresholdMinutes: 10,
  });
  const r = runCli(cfg);
  assert.equal(r.status, 1);
  const f = JSON.parse(r.stdout).findings[0];
  assert.equal(f.type, 'session_stall');
  assert.match(f.evidence, /zcode-\d{4}-\d{2}-\d{2}\.jsonl/);
});

test('日志缺文件：logsDir 为空目录 → log_missing 发现（P1-2 升级 immediate，exit 1）', () => {
  freshDir();
  const logsDir = join(dir, 'log'); // 不写任何日志
  const cfg = writeConfig({
    sessions: [{ name: '#42 关调试开关', sessionId: 'sess_any-0000' }],
    logsDir,
  });
  const r = runCli(cfg);
  assert.equal(r.status, 1);
  const f = JSON.parse(r.stdout).findings[0];
  assert.equal(f.type, 'log_missing');
  assert.equal(f.severity, 'immediate'); // P1-2：证据源不可用=停摆检查盲区，不再只记日报
  assert.match(f.suggestedAction, /通知 owner/);
});

test('日志缺文件（md 格式）+ 会话盲区：日志在但 sessionId 不存在 → session_unseen', () => {
  freshDir();
  const logsDir = join(dir, 'log');
  writeLogs(logsDir, [0, [logLine('turn.completed', 'sess_other-beef', 3)]]);

  const cfgMissing = writeConfig({ sessions: [{ name: 'X', sessionId: 'sess_x-1' }], logsDir: join(dir, 'no-such-dir') });
  const md = runCli(cfgMissing, 'md');
  assert.equal(md.status, 1);
  assert.match(md.stdout, /# VibeMission 看门狗报告/);
  assert.match(md.stdout, /\[log_missing\]/);
  assert.match(md.stdout, /建议：/);

  const cfgUnseen = writeConfig({ sessions: [{ name: '#39 支付对账', sessionId: 'sess_ghost-7777' }], logsDir });
  const r = runCli(cfgUnseen);
  assert.equal(r.status, 1);
  const f = JSON.parse(r.stdout).findings[0];
  assert.equal(f.type, 'session_unseen');
  assert.equal(f.severity, 'daily');
});

test('JSON 坏配置 / 缺 --config / 坏格式 → exit 2', () => {
  freshDir();
  const bad = writeConfig('{ not-json !!!');
  assert.equal(runCli(bad).status, 2);

  const empty = writeConfig({});
  assert.equal(runCli(empty).status, 2); // sessions 与 repos 都没有

  const wrongTypes = writeConfig({ sessions: [{ name: 1 }], logsDir: 42 });
  assert.equal(runCli(wrongTypes).status, 2);

  const good = writeConfig({ sessions: [{ name: 'X', sessionId: 'sess_x-1' }], logsDir: join(dir, 'log') });
  assert.equal(spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' }).status, 2); // 缺 --config
  assert.equal(runCli(good, 'yaml').status, 2); // 未支持的格式
  writeLogs(join(dir, 'log'), [0, [logLine('turn.completed', 'sess_x-1', 1)]]);
  assert.equal(runCli(good).status, 0, '合法配置 + 健康日志 → 无发现退出 0');
});

test('PR：gh 缺失 → monitor_unavailable 发现（P1-4，exit 1）+ skipped 留痕', () => {
  freshDir();
  const logsDir = join(dir, 'log');
  writeLogs(logsDir, [0, [logLine('turn.completed', 'sess_ok-2024', 1)]]);
  const cfg = writeConfig({
    sessions: [{ name: '健康会话', sessionId: 'sess_ok-2024' }],
    logsDir,
    repos: [{ owner: 'StarDust-AI-Labs', name: 'vibe-mission', branches: ['feat/watchdog'] }],
    ghPath: join(dir, 'gh-does-not-exist.exe'),
  });
  const r = runCli(cfg);
  assert.equal(r.status, 1, `stderr: ${r.stderr}`); // P1-4：不再静默 exit 0
  const out = JSON.parse(r.stdout);
  assert.equal(out.findings.length, 1);
  const f = out.findings[0];
  assert.equal(f.type, 'monitor_unavailable');
  assert.equal(f.severity, 'immediate');
  assert.match(f.suggestedAction, /通知 owner/);
  assert.equal(out.skipped.length, 1); // skipped 留痕保留
  assert.equal(out.skipped[0].reason, 'gh_unavailable');
});

// ---- 单元：配置校验 / CI 结论 / PR 发现（注入 fake runner，不碰网络） ----------

test('parseConfig：默认值与非法输入', () => {
  assert.equal(parseConfig('nope').error, 'config 必须是 JSON 对象');
  assert.equal(parseConfig({}).error, 'config 至少要有 sessions[] 或 repos[] 之一');
  assert.equal(parseConfig({ sessions: [{ name: 'a', sessionId: 's' }] }).error, undefined);
  const ok = parseConfig({ repos: [{ owner: 'o', name: 'n' }] }).config;
  assert.equal(ok.stallThresholdMinutes, 10); // 默认 10
  assert.equal(ok.repos[0].branches.length, 0); // branches 可省略 = 检查全部开放 PR
  assert.ok(ok.ghPath.length > 0);
  assert.equal(parseConfig({ sessions: 'x' }).error, 'sessions 必须是 [{name, sessionId}] 数组');
  assert.equal(parseConfig({ repos: [{}] }).error, 'repos 必须是 [{owner, name, branches?}] 数组');
  assert.equal(parseConfig({ repos: [{ owner: 'o', name: 'n' }], stallThresholdMinutes: -1 }).error, 'stallThresholdMinutes 必须是正数');
});

test('P1-3：branches 存在但类型错误 → 配置错误（不许静默归一空数组）', () => {
  assert.match(parseConfig({ repos: [{ owner: 'o', name: 'n', branches: 'feat/x' }] }).error, /branches/);
  assert.match(parseConfig({ repos: [{ owner: 'o', name: 'n', branches: [] }] }).error, /branches/); // 空数组 = 明确写了但为空 → 拒绝
  assert.match(parseConfig({ repos: [{ owner: 'o', name: 'n', branches: [''] }] }).error, /branches/);
  assert.match(parseConfig({ repos: [{ owner: 'o', name: 'n', branches: [1] }] }).error, /branches/);
  // 省略 branches 合法 = 检查全部开放 PR
  assert.equal(parseConfig({ repos: [{ owner: 'o', name: 'n' }] }).error, undefined);
});

test('deriveCiConclusion：failed / pending / success / none', () => {
  assert.equal(deriveCiConclusion([]), 'none');
  assert.equal(deriveCiConclusion([{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }]), 'success');
  assert.equal(deriveCiConclusion([{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://x/run/1' }]), 'failed');
  assert.equal(deriveCiConclusion([{ context: 'ci', state: 'ERROR' }]), 'failed');
  assert.equal(deriveCiConclusion([{ name: 'ci', status: 'IN_PROGRESS' }]), 'pending');
  assert.equal(deriveCiConclusion([{ context: 'ci', state: 'PENDING' }]), 'pending');
});

function fakeGh(responses) {
  // 按 (slug#branch) 返回预置 gh 输出；--version 探针恒成功
  return (cmd, args) => {
    if (args[0] === '--version') return { status: 0, stdout: 'gh version 2.0.0', stderr: '' };
    const branch = args[args.indexOf('--head') + 1];
    const preset = responses[branch];
    if (preset === 'AUTH_FAIL') return { status: 1, stdout: '', stderr: 'gh: To use GitHub CLI in a GitHub Actions workflow, gh auth login' };
    if (preset === 'ERR') return { status: 1, stdout: '', stderr: 'boom' };
    return { status: 0, stdout: JSON.stringify(preset ?? []), stderr: '' };
  };
}

test('collectRepoFindings：changes_requested 与 CI 挂 → immediate 发现；merged/无 PR 只观察', () => {
  const prBody = (over = {}) => ({
    number: 44, title: '固化看门狗值守机制进仓库', state: 'OPEN', url: 'https://github.com/o/n/pull/44',
    reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: [{ name: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    updatedAt: isoMinutesAgo(5), ...over,
  });
  const repos = [{ owner: 'o', name: 'n', branches: ['feat/a', 'feat/b', 'feat/c', 'feat/d'] }];
  const run = fakeGh({
    'feat/a': [prBody({ reviewDecision: 'CHANGES_REQUESTED' })],
    'feat/b': [prBody({ statusCheckRollup: [{ name: 'CI', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://x/run/9' }] })],
    'feat/c': [prBody({ state: 'MERGED' })],
    'feat/d': [],
  });
  const { findings, observed, skipped } = collectRepoFindings({ repos, ghPath: 'gh', run });
  assert.equal(skipped.length, 0);
  const types = findings.map((f) => f.type).sort();
  assert.deepEqual(types, ['ci_failed', 'pr_changes_requested']);
  for (const f of findings) assert.equal(f.severity, 'immediate');
  assert.match(findings.find((f) => f.type === 'ci_failed').evidence, /https:\/\/x\/run\/9/);

  const states = Object.fromEntries(observed.map((o) => [o.object, o]));
  assert.equal(states['o/n#feat/a'].ci, 'success');
  assert.equal(states['o/n#feat/c'].state, 'MERGED'); // closed/merged 只进 observed
  assert.equal(states['o/n#feat/d'].state, 'no_open_pr');
});

test('collectRepoFindings：gh 未登录/执行失败 → monitor_unavailable 发现 + skipped 留痕（P1-4）', () => {
  const repos = [{ owner: 'o', name: 'n', branches: ['feat/a', 'feat/b'] }];
  const run = fakeGh({ 'feat/a': 'AUTH_FAIL', 'feat/b': 'ERR' });
  const { findings, skipped } = collectRepoFindings({ repos, ghPath: 'gh', run });
  assert.deepEqual(findings.map((f) => f.type), ['monitor_unavailable', 'monitor_unavailable']);
  for (const f of findings) {
    assert.equal(f.severity, 'immediate');
    assert.match(f.suggestedAction, /通知 owner/);
  }
  assert.deepEqual(skipped.map((s) => s.reason), ['gh_auth_failed', 'gh_error']);
  const dead = collectRepoFindings({ repos, ghPath: 'no-such-gh', run: () => ({ status: null, stdout: '', stderr: '', error: { code: 'ENOENT' } }) });
  assert.equal(dead.findings[0].type, 'monitor_unavailable');
  assert.equal(dead.skipped[0].reason, 'gh_unavailable');
});

test('P1-3：省略 branches → 检查全部开放 PR（gh 调用不带 --head）', () => {
  const prBody = () => ({
    number: 7, title: 't', state: 'OPEN', url: 'https://github.com/o/n/pull/7',
    reviewDecision: 'CHANGES_REQUESTED', statusCheckRollup: [], updatedAt: isoMinutesAgo(5),
  });
  const calls = [];
  const run = (cmd, args) => {
    calls.push(args);
    if (args[0] === '--version') return { status: 0, stdout: 'gh version 2.0.0', stderr: '' };
    return { status: 0, stdout: JSON.stringify([prBody()]), stderr: '' };
  };
  const repos = [{ owner: 'o', name: 'n' }]; // 省略 branches
  const { findings } = collectRepoFindings({ repos, ghPath: 'gh', run });
  assert.equal(findings.length, 1); // 全部开放 PR 均被检查
  assert.equal(findings[0].type, 'pr_changes_requested');
  assert.equal(findings[0].object, 'o/n'); // 对象不带 #branch 后缀
  const listCall = calls.find((a) => a[0] === 'pr');
  assert.ok(!listCall.includes('--head'), '全部开放 PR 模式不带 --head');
  assert.ok(listCall.includes('--state') && listCall[listCall.indexOf('--state') + 1] === 'open');
});

test('P2-2：ci_failed 指纹含 PR 号与 head SHA——同分支新提交即新指纹', () => {
  const prBody = (over = {}) => ({
    number: 44, title: 't', state: 'OPEN', url: 'https://github.com/o/n/pull/44',
    reviewDecision: 'REVIEW_REQUIRED', updatedAt: isoMinutesAgo(5),
    statusCheckRollup: [{ name: 'CI', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://x/run/9' }],
    ...over,
  });
  const repos = [{ owner: 'o', name: 'n', branches: ['feat/a'] }];
  const r1 = collectRepoFindings({ repos, ghPath: 'gh', run: fakeGh({ 'feat/a': [prBody({ headRefOid: 'abc123' })] }) });
  const r2 = collectRepoFindings({ repos, ghPath: 'gh', run: fakeGh({ 'feat/a': [prBody({ headRefOid: 'def456' })] }) });
  const f1 = r1.findings.find((f) => f.type === 'ci_failed');
  const f2 = r2.findings.find((f) => f.type === 'ci_failed');
  assert.notEqual(f1.fingerprint, f2.fingerprint, '不同 head SHA → 不同指纹');
  assert.match(f1.fingerprint, /44:abc123/);
  // 同一 SHA 失败 check 集变化 → 指纹变化
  const r3 = collectRepoFindings({
    repos, ghPath: 'gh',
    run: fakeGh({ 'feat/a': [prBody({ headRefOid: 'abc123', statusCheckRollup: [{ name: 'CI', status: 'COMPLETED', conclusion: 'FAILURE' }, { name: 'LINT', status: 'COMPLETED', conclusion: 'FAILURE' }] })] }),
  });
  assert.notEqual(r3.findings.find((f) => f.type === 'ci_failed').fingerprint, f1.fingerprint);
});

// ---- 渲染 -------------------------------------------------------------------

test('renderMd：空报告写「本轮无发现」；发现含类型/对象/证据/建议四要素', () => {
  const empty = renderMd(buildReport({ findings: [] }));
  assert.match(empty, /本轮无发现/);

  const report = buildReport({
    findings: [{
      type: 'session_stall', object: '#39 支付对账（sess_aaa-1234）', severity: 'immediate',
      evidence: '最后一条事件 turn.failed @ 2026-11-28T02:00:11Z（距今 40 分钟，阈值 10 分钟）',
      suggestedAction: '通知 owner 处理：被盯会话已停摆（判据见证据），由 owner 决定跟进方式',
    }],
    observed: [{ object: 'o/n#feat/watchdog', pr: '#44 固化看门狗', state: 'OPEN', review: 'REVIEW_REQUIRED', ci: 'success', url: 'https://github.com/o/n/pull/44' }],
    skipped: [{ object: 'o/n', reason: 'gh_unavailable', detail: 'ENOENT' }],
  });
  const md = renderMd(report);
  assert.match(md, /⛔ \*\*\[session_stall\]\*\* #39 支付对账/);
  assert.match(md, /证据：.*turn\.failed @ 2026-11-28T02:00:11Z/);
  assert.match(md, /建议：通知 owner 处理/);
  assert.match(md, /观察到（事实，非发现）/);
  assert.match(md, /#44 固化看门狗/); // observed 事实照实渲染
  assert.match(md, /跳过（本轮无法检查）/);
  assert.match(md, /gh_unavailable/);
});

test('collectSessionFindings：前缀 sessionId 可命中（与原型 grep 行为一致）', async () => {
  freshDir();
  const logsDir = join(dir, 'log');
  writeLogs(logsDir, [0, [logLine('turn.failed', 'sess_0a4e5a6a-1111-2222-3333-444444444444', 30)]]);
  const findings = await collectSessionFindings({
    sessions: [{ name: '#39', sessionId: 'sess_0a4e5a6a' }], // 前缀
    logsDir,
    stallThresholdMinutes: 10,
  });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].type, 'session_stall');
});
