// VibeMission — watchdog 告警幂等状态（持久化 + 原子 claim）。
// 状态文件（JSON）：
//   { "active":   { "<key>": { "base": "type:object", "firstSeen": iso, "lastSentAt": iso } },
//     "resolved": { "<key>": { ...meta, "resolvedAt": iso } } }
//
// 原子性：写 = 同目录临时文件 + rename（rename 覆盖既有目标，进程崩溃不会留下半截状态）；
// 并发：同目录独占锁文件（O_EXCL 创建）+ 忙等重试互斥，超过 30s 的残留锁视为崩溃残留可抢。
//
// 键规则：key = "type:object" 或 "type:object@fingerprint"（故障实例指纹，P2-2；
// 指纹不得含 '@'——键解析按第一个 '@' 切 base）。

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const LOCK_STALE_MS = 30_000;

function sleepSync(ms) {
  // Node 无同步 sleep；Atomics.wait 在主线程可用，忙等且让出线程
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function emptyState() {
  return { active: {}, resolved: {} };
}

/** 读取状态；文件缺失/损坏 → 空状态（宁可重发，不可吞报）。 */
export function loadWatchdogState(filePath) {
  if (!existsSync(filePath)) return { state: emptyState(), corrupted: false };
  let raw;
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return { state: emptyState(), corrupted: true };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
    !raw.active || typeof raw.active !== 'object' || Array.isArray(raw.active)) {
    return { state: emptyState(), corrupted: true };
  }
  const resolved = raw.resolved && typeof raw.resolved === 'object' && !Array.isArray(raw.resolved) ? raw.resolved : {};
  return { state: { active: raw.active, resolved }, corrupted: false };
}

/** 原子保存：同目录临时文件 + rename（对既有目标覆盖）。 */
export function saveWatchdogState(filePath, state) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, filePath);
}

/** 独占锁执行 fn：锁文件 O_EXCL 创建；超过 30s 的残留锁视为崩溃残留可抢。 */
export function withStateLock(lockPath, fn, { timeoutMs = 10_000, retryMs = 25 } = {}) {
  mkdirSync(dirname(lockPath), { recursive: true }); // 状态文件父目录可能还不存在
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let fd = null;
    try {
      fd = openSync(lockPath, 'wx');
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let freed = false;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          freed = true;
        }
      } catch {
        // 锁已被释放或被别的等待者抢走 → 重新尝试创建
      }
      if (!freed) {
        if (Date.now() >= deadline) {
          const err = new Error(`watchdog state lock timeout: ${lockPath}`);
          err.code = 'ELOCKED';
          throw err;
        }
        sleepSync(retryMs);
      }
      continue;
    }
    try {
      return fn();
    } finally {
      try { closeSync(fd); } catch { /* 已关闭 */ }
      try { unlinkSync(lockPath); } catch { /* 已释放 */ }
    }
  }
}

/**
 * 锁内读-改-写：mutator(state, now) 原地修改 state，可返回额外信息；
 * 保存后返回 mutator 的结果。整个读-改-写在锁内完成，进程间互斥。
 */
export function mutateWatchdogState(filePath, mutator, { now = new Date() } = {}) {
  return withStateLock(`${filePath}.lock`, () => {
    const { state } = loadWatchdogState(filePath);
    const extra = mutator(state, now);
    saveWatchdogState(filePath, state);
    return extra;
  });
}

/**
 * 原子 claim：把 keys 登记为已发送。返回 { claimed, alreadyClaimed }——
 * 并发下同一 key 只会被一个调用者 claim 成功（唯一性由锁内读-改-写保证）。
 */
export function claimWatchdogKeys(filePath, keys, { now = new Date() } = {}) {
  return mutateWatchdogState(filePath, (state) => {
    const claimed = [];
    const alreadyClaimed = [];
    for (const key of keys) {
      if (state.active[key]) {
        alreadyClaimed.push(key);
        continue;
      }
      state.active[key] = { base: key.split('@')[0], firstSeen: now.toISOString(), lastSentAt: now.toISOString() };
      claimed.push(key);
    }
    return { claimed, alreadyClaimed };
  }, { now });
}
