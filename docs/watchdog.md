# Watchdog —— 值守机制（系统盯着系统）

> Status: v1 (2026-11-28)。关联任务 #44；固化自办公室原型 `offices/zcode/reports/child-runs/watchdog.sh`。
> 空缺定位：[implementation-gaps.md](implementation-gaps.md) **G9「告警双通道 / 无告警定时器」**——本机制补齐其中"定时巡检 + 停摆检测"半边（Stop 钩子兜底仍未接，见 §7）。
> 落点：`scripts/watchdog.mjs`（巡检+报告）、`channels/feishu/notify.mjs` `notifyWatchdog()`（推送）、owner skill §9（值守会话模板）。

---

## 1. 为什么：把"人盯着系统"反转为"系统盯着系统，异常才找人"

VibeMission 已经把"盯任务"从人转移给 owner；但 owner 自己也是会话——**会话停摆、PR 被要求返修、CI 挂了，这些 owner 不会主动喊人**（turn.failed 之后它不会再产生任何输出，人以为它在跑，实际已经死了）。原型 watchdog.sh 在 2026-11-28 实际抓到过这类事故：轮询各会话日志末条事件，`turn.failed` 超时即拉响。

原型的三个问题（固化动机）：

| 原型（bash） | 固化后（scripts/watchdog.mjs） |
|---|---|
| 阈值 240 秒硬编码、路径/会话 id 硬编码 | 全部进 `--config`，判据可审计 |
| `echo` 一行就走人，没有报告出口 | md/json 报告 + 退出码 0/1/2，报告落 `offices/` 留痕 |
| while+sleep 占住一个 shell | 值守会话按 15–30 分钟一轮跑，生命周期随被盯任务（skill §9） |

对应 SuperAgent 设计的两条：**状态说实话**（正常静默写报告，留痕即报告）与**通知有节奏**（异常才分级打扰，见 §4）。

## 2. 三不变式

1. **独立于被看者**。巡检证据来自宿主 JSONL 日志与 gh，不依赖被盯会话自报——turn.failed 之后会话不会再自报，自报不可信。
2. **只报可验证事实**。每条发现必须带证据（日志时间戳+文件行号、PR/CI 链接）；脚本不推断"可能挂了"，值守会话只转述报告。
3. **异常才分级打扰**。正常轮静默（报告写文件，不推送）；`immediate` 级才推 owner；`daily` 级只进报告，等汇总日报（v0.5）。

## 3. 与 9 态账本 / 看板的互补

| 层 | 谁主动 | 管什么 | 管不到什么 |
|---|---|---|---|
| 账本（9 态状态机） | owner 写，人/owner 查 | 任务**管理态**：todo/running/blocked… + 事件流水 | 会话运行时（turn.failed 是宿主层事实，账本不知道） |
| 看板 | 人**被动查** | 注意力界面：阻塞/待决策/待验收 | 不主动找人；账本同源 |
| **watchdog** | **系统主动巡** | 会话**运行时**（停摆）、仓库**交付线**（PR 返修要求/CI 结论） | 不改任务状态（那是 owner 的职责，值守只有三不铁律） |

一句话：账本管"任务该不该有人管"，watchdog 管"还在跑的东西死没死、交付线绿不绿"。

## 4. 告警分级

| 级别 | 触发（`type`） | 动作 |
|---|---|---|
| **立即**（immediate） | `session_stall`（停摆/疑似崩溃）/ `pr_changes_requested`（返修要求）/ `ci_failed`（CI 挂）/ `monitor_unavailable`（gh 不可用=PR/CI 盲区）/ `log_missing`（日志缺失=停摆检查盲区） | 值守会话每轮调 `notifyWatchdog` 推飞书；幂等状态持久化在 `suppress-state.json`（发送成功才提交，键带故障指纹） |
| **汇总**（daily） | `session_unseen`（会话盲区）/ `data_source_anomaly`（日志时间戳乱序）/ `evidence_invalid`（无效时间戳）/ `clock_skew`（未来时间戳） | 只写报告；v0.5 汇总日报合并输出 |

**监控自身失效不算静默**：`monitor_unavailable` / `log_missing` 与发现同级告警——证据源不可用等于停摆检测盲区，不允许静默降级为日报；两者指纹取当天日期，同一天内不重复打扰，跨天重新提醒。

**停摆判据**（"已开始未结束"状态机 + 时间阈值）：该 sessionId 在**今日**日志（回退**昨日**，与原型一致）的最新事件（按时间戳取最大者，不盲取文件末行）满足其一且距今 > `stallThresholdMinutes`（默认 10）：

1. `turn.failed`（已失败，原型判据）；
2. `turn.started` / `tool.*.started` / `model.*.started`（**已开始未结束**——宿主在这些事件后崩溃/被终止不会留下 `turn.failed`）。

`turn.completed` 与普通活动事件不构成停摆——正常长任务的静默不误报。时间戳无法解析 → `evidence_invalid`；来自未来（超 5 分钟容差）→ `clock_skew`；同会话时间倒序 → `data_source_anomaly`；三者均不据此判停摆，但都会作为 daily 发现留痕。

## 5. 使用

```bash
node scripts/watchdog.mjs --config <config.json> --format md   # 或 json
```

```jsonc
// config.json
{
  "sessions": [{ "name": "#39 支付对账", "sessionId": "sess_0a4e5a6a" }],  // sessionId 支持前缀
  "logsDir": "C:/Users/24424/.zcode/cli/log",
  "stallThresholdMinutes": 10,
  "repos": [{ "owner": "StarDust-AI-Labs", "name": "vibe-mission", "branches": ["feat/x"] }],
  "ghPath": "C:/Users/24424/tools/gh/bin/gh.exe"   // 可选；gh 不可用 → monitor_unavailable 发现（不静默）
}
```

- `repos[].branches` 可省略 = 检查该仓库**全部开放 PR**（gh 调用不带 `--head`）；存在时必须是非空字符串数组——空数组/错误类型是配置错误（exit 2），不允许"看起来在监控、实际零查询"的静默无操作。
- 退出码：**0** 无发现（空报告）；**1** 有发现；**2** 配置错误（坏 JSON/缺字段/坏格式）。报告只在 stdout，不落盘——落盘是值守会话的职责（报告唯一出口=报告文件，见 skill §9）。
- 每条发现四要素：类型 / 对象 / 证据 / 建议动作；建议动作一律是"通知 owner 处理：…"（值守的权限边界只有上报，见 §9）。

## 6. 值守会话（怎么跑起来）

值守会话是 owner 派出的独立执行会话，按 owner skill **§9「值守会话（Watchdog）模板」**拉起：标准 prompt 骨架、停摆判据以脚本为准、**报告唯一出口**为 `offices/<product>/reports/watchdog/YYYY-MM-DD.md`（按轮追加，空发现也写"本轮无发现"）、**三不铁律**（不代答 / 不派工 / 不改码）、**生命周期 = 被盯任务全部闭环即解散**。

推送通道：值守会话对 immediate 级发现调 `channels/feishu/notify.mjs` 的 `notifyWatchdog({ findings, userId, statePath })`，复用 `sendViaLarkCli`（含 dry-run）与既有推送路径，不另起炉灶。`findings` 必须传整份报告的 findings（不要筛选——持久层以"发现消失"判定恢复，漏传会把未列入的发现误关闭）。

## 7. 幂等取舍与 G9/G5 的关系

- **G9（告警双通道/无告警定时器）→ 部分补齐**：watchdog 提供了"定时巡检 + 停摆检测 + 报告出口"这半边；Stop 钩子兜底（owner 空闲/任务会话自结束时直调）仍未接，见 implementation-gaps.md G9。
- **幂等不用 `alert_sent` 事件**：watchdog 发现不是任务，`events.task_id NOT NULL REFERENCES tasks(id)`（G5）使非任务事件写不进账本。v1.1 幂等状态持久化在 `suppress-state.json`（`channels/feishu/watchdog-state.mjs`）：
  - **原子写 + 锁内原子 claim**：同目录临时文件 + rename 落盘；独占锁文件（O_EXCL）互斥——值守会话重启不重发，并发调用不双发；
  - **claim-then-send**：先原子 claim 再发送；**只有确认发送成功才提交**——发送失败释放 claim 保留待重试，dry-run/缺收件人不返回可提交 keys；
  - **故障指纹**：告警键 = `type:object@fingerprint`（`session_stall` 指纹=失败事件时间戳；PR 类指纹=PR head SHA+失败 check 集）——同对象的新故障（新提交再挂、恢复后再停摆）是新键，不会被旧键吞；发现消失或指纹变化时旧 incident 自动移入 `resolved`（恢复即关闭）；
  - 状态文件缺失/损坏 → 重置空状态（宁可重发，不可吞报）。

## 8. 未来（不在本 PR）

- v0.5 汇总日报：daily 级发现按日合并推送，替代逐条；
- 发现落账本（依赖 G5/G6 迁移）→ 看板可渲染"值守发现"；
- worktree/分支级停摆检测（原型有 git rev-parse 对比，暂未固化——PR/CI 检查已覆盖大部分交付线风险）。
