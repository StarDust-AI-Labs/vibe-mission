// VibeMission core — entry turn capability gate (参谋对齐 + 重执行隔离).
//
// Canonical implementation lives in core so it can be shipped inside the plugin
// (sync-core copies core/src/**); the ingress layer re-exports it.
//
// 设计原则：
// 1. 废除「3 秒 / 最多 1 次工具调用」的死板硬限制——入口会话承担「参谋对齐 + 上传下达」
//    职责，允许自然多轮思考、轻量只读查册与草案修订，不因思考或查询次数强制打断对话。
// 2. 真正必须隔离的是「能力边界」：凡不在入口白名单内的重执行/改写类动作（写代码、跑构建/
//    测试、部署、长阻塞等待等），一律强制异步派发到独立任务会话，避免阻塞聊天窗口。
// 3. 保留 softLatencyWarnMs 仅用于观测指标告警，不再作为强行切走对话的硬门槛。

export const ENTRY_BUDGET = {
  /** 仅用于观测与体验提醒的软耗时参考线（ms），不触发强制拦截。 */
  softLatencyWarnMs: 8_000,
  /** 兼容旧调用方读取字段；不再作为硬拦截阈值。 */
  maxDurationMs: null,
  maxToolCalls: null,
  enforceHardTimeout: false,
  enforceToolCallCap: false,
};

/** 入口允许的能力白名单（参谋思考、轻量只读、草案更新、异步派工与简短回复）。 */
export const ENTRY_ALLOWED = [
  'recognize-intent',
  'align-intent',
  'read-context',
  'draft-update',
  'register-task',
  'dispatch',
  'short-reply',
];

/**
 * 判定一个动作能否在入口回合内完成（基于能力边界而非死板耗时/次数上限）。
 *
 * @param {{action?: string, estimatedMs?: number, toolCalls?: number, mutatesWorkspace?: boolean, heavy?: boolean}} input
 * @returns {{allowed: boolean, action: 'local'|'dispatch', reason: string,
 *           violations: string[], warnings: string[], budget: typeof ENTRY_BUDGET}}
 */
export function checkEntryBudget(input = {}) {
  const estimatedMs = Number(input.estimatedMs ?? 0);
  const action = input.action;
  const mutatesWorkspace = Boolean(input.mutatesWorkspace);
  const heavy = Boolean(input.heavy);

  const violations = [];
  const warnings = [];

  if (action != null && !ENTRY_ALLOWED.includes(action)) {
    violations.push(`动作 ${action} 不在入口能力白名单内`);
  }
  if (mutatesWorkspace) {
    violations.push('涉及工作区文件改动，禁止在入口会话直接执行');
  }
  if (heavy) {
    violations.push('标记为重执行作业，必须交由独立任务会话异步运行');
  }

  if (estimatedMs > ENTRY_BUDGET.softLatencyWarnMs) {
    warnings.push(`预估耗时 ${estimatedMs}ms 超过软参考线 ${ENTRY_BUDGET.softLatencyWarnMs}ms（仅观测，不拦截对齐对话）`);
  }

  if (violations.length) {
    return {
      allowed: false,
      action: 'dispatch',
      reason: `超出入口能力边界 (${violations.join('; ')}) → 强制派执行会话`,
      violations,
      warnings,
      budget: { ...ENTRY_BUDGET },
    };
  }
  return {
    allowed: true,
    action: 'local',
    reason: '在入口能力边界内：可在入口回合完成参谋对齐或轻量调度',
    violations: [],
    warnings,
    budget: { ...ENTRY_BUDGET },
  };
}

/** 便捷判定：只关心"是否必须派出去"。 */
export function mustDispatch(input = {}) {
  return !checkEntryBudget(input).allowed;
}
