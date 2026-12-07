// TaskPier / VibeMission WorkBuddy adapter installer (D20 reference-style install,
// updated per D23: default to shared deployment ledger; isolated store requires
// explicit `--isolated` opt-in).
//
// WorkBuddy loads MCP servers from ~/.workbuddy/mcp.json by absolute path —
// unlike the ZCode plugin-marketplace mode there is NO self-containment
// requirement, so this adapter references the repo's core directly
// (core/src/mcp-server.mjs) and needs no bundled core copy.
//
// Modes: dry-run (default, writes nothing) / --apply / --rollback.
// Ledger modes (D23):
//   - default (shared): --db > TASKPIER_DB_PATH > ~/.agents/mcp.json > <repo>/shared/ledger/tasks.sqlite
//   - --isolated      : <adapter>/.taskpier/tasks.sqlite (self-declares VIBEMISSION_LEDGER_MODE=isolated)
//   - --require-shared: refuses `--isolated` (or VIBEMISSION_REQUIRE_SHARED=1)

import { readFileSync, writeFileSync, existsSync, mkdirSync, cpSync, copyFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ADAPTER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = resolve(ADAPTER_ROOT, '..', '..', '..');
const MIN_NODE_MAJOR = 23;
const MIN_NODE_MINOR = 4;

/**
 * Parse a Node version string (e.g. "v24.23.0" or "23.4.0") and check >= 23.4.0
 * (required by `node:sqlite` in core).
 * @param {string|null|undefined} versionStr
 */
export function isSupportedNodeVersion(versionStr) {
  if (typeof versionStr !== 'string') return false;
  const m = versionStr.trim().match(/^v?(\d+)\.(\d+)/);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
}

function probeNodeVersion(bin) {
  try {
    return execFileSync(bin, ['-v'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/**
 * Pick a Node >= 23.4.0 binary for `~/.workbuddy/mcp.json`.
 * Never blindly pick WorkBuddy's bundled Node 22.x (lacks `node:sqlite`).
 * Order: VIBEMISSION_NODE env > current process.execPath > PATH `node`.
 */
export function resolveNodeBinary({
  envNode = process.env.VIBEMISSION_NODE,
  execPath = process.execPath,
  currentVersion = process.version,
  probe = probeNodeVersion,
} = {}) {
  if (envNode) {
    const v = probe(envNode);
    if (isSupportedNodeVersion(v)) return { bin: envNode, version: v, ok: true, source: 'env' };
    return { bin: envNode, version: v, ok: false, source: 'env' };
  }
  if (execPath && isSupportedNodeVersion(currentVersion)) {
    return { bin: execPath, version: currentVersion, ok: true, source: 'execPath' };
  }
  const pathVer = probe('node');
  if (isSupportedNodeVersion(pathVer)) {
    return { bin: 'node', version: pathVer, ok: true, source: 'PATH' };
  }
  return { bin: 'node', version: pathVer ?? currentVersion, ok: false, source: 'fallback' };
}

/**
 * Resolve deployment ledger target per D23 (default shared, explicit `--isolated`).
 * Also inspects whether an isolated local ledger exists alongside the shared ledger.
 */
export function resolveLedgerTarget({
  argv = [],
  env = process.env,
  home = env.USERPROFILE || env.HOME || homedir(),
  adapterRoot = ADAPTER_ROOT,
  repoRoot = REPO_ROOT,
  exists = existsSync,
  readFile = readFileSync,
} = {}) {
  const isolated = argv.includes('--isolated');
  const requireShared = argv.includes('--require-shared') || env.VIBEMISSION_REQUIRE_SHARED === '1';
  const dbIdx = argv.indexOf('--db');
  const flagDb = dbIdx !== -1 && argv[dbIdx + 1] ? resolve(argv[dbIdx + 1]) : null;
  const localIsolatedPath = join(adapterRoot, '.taskpier', 'tasks.sqlite');

  let agentMcpDb = null;
  try {
    const agentMcp = join(home, '.agents', 'mcp.json');
    if (exists(agentMcp)) {
      const conf = JSON.parse(readFile(agentMcp, 'utf8'));
      const mcpEnv = conf?.mcpServers?.vibemission?.env ?? conf?.mcpServers?.taskpier?.env;
      if (mcpEnv?.TASKPIER_DB_PATH) agentMcpDb = mcpEnv.TASKPIER_DB_PATH;
    }
  } catch { /* unreadable or malformed mcp.json — ignore */ }

  const sharedPath = flagDb ?? env.TASKPIER_DB_PATH ?? agentMcpDb ?? join(repoRoot, 'shared', 'ledger', 'tasks.sqlite');
  const source = flagDb
    ? 'flag:--db'
    : env.TASKPIER_DB_PATH
      ? 'env:TASKPIER_DB_PATH'
      : agentMcpDb
        ? 'agents:mcp.json'
        : 'default:shared';

  const warnings = [];
  if (isolated && requireShared) {
    return {
      ok: false,
      mode: 'isolated',
      dbPath: localIsolatedPath,
      source: 'flag:--isolated',
      sharedPath,
      warnings,
      error: '部署策略声明必须共享账本（--require-shared / VIBEMISSION_REQUIRE_SHARED=1），拒绝使用 --isolated 分叉写入。',
    };
  }

  if (isolated) {
    if (exists(sharedPath)) {
      warnings.push(`检测到同机共享账本 ${sharedPath}，当前使用 --isolated 独立库将与共享账本分叉（D23）。`);
    }
    return {
      ok: true,
      mode: 'isolated',
      dbPath: localIsolatedPath,
      source: 'flag:--isolated',
      sharedPath,
      warnings,
    };
  }

  if (exists(localIsolatedPath) && resolve(localIsolatedPath) !== resolve(sharedPath)) {
    warnings.push(`检测到遗留本地独立库 ${localIsolatedPath}；当前已按 D23 默认指向共享账本 ${sharedPath}。`);
  }
  return {
    ok: true,
    mode: 'shared',
    dbPath: sharedPath,
    source,
    sharedPath,
    warnings,
  };
}

function backup(path) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const dst = `${path}.taskpier-bak-${stamp}`;
  copyFileSync(path, dst);
  return dst;
}

export function main(argv = process.argv) {
  const HOME = process.env.USERPROFILE || process.env.HOME || homedir();
  const MCP_JSON = join(HOME, '.workbuddy', 'mcp.json');
  const EXPERT_DEST = join(HOME, '.workbuddy', 'plugins', 'marketplaces', 'my-experts', 'plugins', 'taskpier-foreman');
  const SERVER = join(REPO_ROOT, 'core', 'src', 'mcp-server.mjs');
  const ledger = resolveLedgerTarget({ argv, home: HOME });
  const nodeChoice = resolveNodeBinary();

  const apply = argv.includes('--apply');
  const rollback = argv.includes('--rollback');
  const log = (...a) => console.log(...a);

  if (rollback) {
    const expertOk = existsSync(EXPERT_DEST);
    if (expertOk) rmSync(EXPERT_DEST, { recursive: true, force: true });
    log(`[rollback] 专家包已移除: ${EXPERT_DEST} (${expertOk ? 'existed' : 'not found'})`);
    if (existsSync(MCP_JSON)) {
      const mcp = JSON.parse(readFileSync(MCP_JSON, 'utf8'));
      if (mcp.mcpServers?.taskpier) {
        delete mcp.mcpServers.taskpier;
        writeFileSync(MCP_JSON, JSON.stringify(mcp, null, 2) + '\n');
        log('[rollback] mcp.json 中 taskpier 条目已删除');
      } else log('[rollback] mcp.json 无 taskpier 条目，跳过');
    } else log('[rollback] mcp.json 不存在，跳过');
    log('[rollback] 完成。请重启 WorkBuddy 使 MCP 列表刷新。');
    process.exit(0);
  }

  if (!ledger.ok) {
    log(`[abort] ${ledger.error}`);
    process.exit(1);
  }

  const DB_PATH = ledger.dbPath;
  const MCP_ENTRY = {
    taskpier: {
      type: 'stdio',
      command: nodeChoice.bin,
      args: [SERVER],
      env: {
        TASKPIER_DB_PATH: DB_PATH,
        VIBEMISSION_LEDGER_MODE: ledger.mode,
      },
    },
  };

  log(`模式: ${apply ? 'APPLY（真写）' : 'DRY-RUN（只预览，不写任何文件）'}`);
  log(`node     : ${nodeChoice.bin} (${nodeChoice.version ?? 'unknown'}, via ${nodeChoice.source}) ${nodeChoice.ok ? '[OK >= 23.4]' : '[WARN: core 需要 Node >= 23.4.0]'}`);
  log(`mcp.json : ${MCP_JSON} ${existsSync(MCP_JSON) ? '[OK]' : '[MISSING — apply 时将创建]'}`);
  log(`MCP server: ${SERVER} ${existsSync(SERVER) ? '[OK]' : '[MISSING!]'}`);
  log(`账本模式 : ${ledger.mode} (via ${ledger.source})`);
  log(`部署任务库: ${DB_PATH}（首次调用时自动建库）`);
  log(`专家包源 : ${join(ADAPTER_ROOT, 'expert')}`);
  log(`专家包目标: ${EXPERT_DEST}`);
  log(`MCP 条目 :\n${JSON.stringify(MCP_ENTRY, null, 2).replace(/^/gm, '  ')}\n`);

  for (const warn of ledger.warnings) {
    log(`[warn] ${warn}`);
  }

  if (!nodeChoice.ok) {
    log('[warn] 未检测到 Node >= 23.4.0（core 依赖 node:sqlite）。请安装 Node 23.4+ 或通过 VIBEMISSION_NODE 指定路径后再运行。');
  }

  if (!apply) {
    log('未写入任何文件。确认后加 --apply 执行；如需独立库显式加 --isolated；反悔用 --rollback。');
    process.exit(0);
  }

  if (!nodeChoice.ok) {
    log('[abort] Node 版本不满足 >= 23.4.0，中止安装以免 mcp-server 启动失败。');
    process.exit(1);
  }
  if (!existsSync(SERVER)) { log('[abort] core/src/mcp-server.mjs 不存在，仓库不完整'); process.exit(1); }
  mkdirSync(dirname(DB_PATH), { recursive: true });
  mkdirSync(dirname(EXPERT_DEST), { recursive: true });
  cpSync(join(ADAPTER_ROOT, 'expert'), EXPERT_DEST, { recursive: true });
  log(`[apply] 专家包已安装: ${EXPERT_DEST}`);

  if (existsSync(MCP_JSON)) {
    const bak = backup(MCP_JSON);
    const mcp = JSON.parse(readFileSync(MCP_JSON, 'utf8'));
    mcp.mcpServers = mcp.mcpServers ?? {};
    mcp.mcpServers.taskpier = MCP_ENTRY.taskpier;
    writeFileSync(MCP_JSON, JSON.stringify(mcp, null, 2) + '\n');
    log(`[apply] mcp.json 已写入（备份: ${bak}）`);
  } else {
    mkdirSync(dirname(MCP_JSON), { recursive: true });
    writeFileSync(MCP_JSON, `${JSON.stringify({ mcpServers: MCP_ENTRY }, null, 2)}\n`);
    log('[apply] mcp.json 已创建');
  }
  log('[apply] 完成。请重启 WorkBuddy，然后对包工头说「今天有哪些任务在跑？」验收。');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
