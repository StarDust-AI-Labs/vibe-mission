# Changelog

本项目的版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)：`MAJOR.MINOR.PATCH`。
正式版本以 annotated tag `vX.Y.Z` 标记，发布说明取本文件对应条目。

## v0.8.0 — 2026-12-04

### 新增

- **看板轻量实时会话抽屉（Live Session Drawer）**（PR #26）：基于现有零依赖 `board/` 增量升级，打造跨产品统一的透明“侧边栏 + 对讲机”：
  - 新增 `board/session-hub.mjs`：零依赖内存实时会话中枢，桥接任意 `HostAdapter`（如 `adapters/acp`），缓存最近 200 条实时事件并广播给 SSE 客户端；
  - `board/server.mjs` 新增 `GET /api/task/stream`（SSE 实时流）、`POST /api/task/send`（插话纠偏并落库 `session_message` 审计事件）、`POST /api/task/interrupt`（叫停并落库 `session_interrupt` 审计事件）；
  - `board/page.html` 新增右侧滑动实时会话抽屉与 `aligning` 态展示；未绑定实时会话的任务自动优雅降级为只读账本流水视图。

### 验证

- 全仓单元测试 **140/140 全绿**（Node v24.23.0：`core` 68、`board` 17、`channels` 34、`scripts/project-index` 7、`workbuddy` 9、`acp` 5）+ `scripts/validate-plugin.mjs` 校验通过（`vibemission@0.8.0`）。

## v0.7.1 — 2026-12-03

### 文档

- **中英文 README 全面更新与润色**（PR #24）：同步 `README.md` 与 `README.en.md` 至最新架构与能力——新增支持产品矩阵（ZCode Tier 2、Codex / Claude Code / Gemini CLI / 任意 ACP Agent Tier 1、WorkBuddy Tier 0、任意 MCP 宿主 Tier 0），更新参谋对齐模式（`aligning` 态与能力边界隔离）、`adapters/acp/` 仓库目录结构与全仓 138 项测试指引。

### 验证

- `node scripts/sync-core.mjs` 与 `node scripts/validate-plugin.mjs` 通过（`vibemission@0.7.1`）。

## v0.7.0 — 2026-12-03

### 新增

- **零依赖通用 ACP 适配器**（PR #22）：新增 `adapters/acp/`（`presets.mjs`、`client.mjs`、`adapter.mjs`），基于纯 Node 原生 `child_process` + JSON-RPC 2.0 over stdio 实现 `HostAdapter` / `DispatchPort` / `ObservePort`；内置 `codex`（`codex-acp`）、`claude-code`（`claude-code-acp`）、`gemini-cli` 三个预设并支持自定义 ACP 命令；异步派工不阻塞入口，权限请求一律翻译为 `waiting_on_user` 绝不静默代批。

### 修复

- **WorkBuddy 适配器 Node 23.4+ 兼容与路径可移植性**（PR #21）：`install.mjs` 移除写死的 Node `22.22.2-6` 优先逻辑，改为显式校验 Node `>= 23.4.0`（支持 `VIBEMISSION_NODE` 覆盖）；`config/workbuddy.json` 与 `reconcile/observer.mjs` 移除个人硬编码目录，支持 `~/.workbuddy/...` 自动展开。

### 验证

- 全仓单元测试 **138/138 全绿**（Node v24.23.0：`core` 68、`board` 15、`channels` 34、`scripts/project-index` 7、`workbuddy` 9、`acp` 5）+ `scripts/validate-plugin.mjs` 校验通过（`vibemission@0.7.0`）。

## v0.6.0 — 2026-12-01

### 新增

- **参谋对齐模式与能力边界闸门**（#50 / PR #18）：废除入口会话「3 秒 / 最多 1 次工具调用」硬限制与立项「最多问一次」约束；`core/src/budget.mjs` 升级为能力边界闸门（仅对白名单外动作、`mutatesWorkspace`、`heavy` 强制派工，保留 `softLatencyWarnMs` 8s 观测告警）；`core/src/state-machine.mjs` 新增 `aligning` 态（`inbox → aligning → todo`，支持 `todo ↔ aligning`）；Owner `SKILL.md` 重定位为「工程参谋与任务负责人」，`docs/mission-lifecycle.md` 同步更新阶段 2 为「对齐与立项」。
- **MCP 工具行为标注补全**（PR #19）：为 `core/src/tools.mjs` 全部 7 个 MCP 工具显式补全 4 项布尔型 `annotations`（`readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`），消除客户端多余确认弹窗并满足主流 MCP 目录准入规范；复核确认 `task_update` 与 `decision_answer` 均为 `destructiveHint: false`（本地追加式账本保留完整历史）。

### 变更

- **看板站点迁移**（`e30e261`）：`.zcode-site.json` 迁移至 `vibemission-board-4981`。
- 同步 ZCode 插件内置 `core/` 产物（`budget.mjs`、`state-machine.mjs`、`tools.mjs`、`mcp-server.mjs`）。

### 验证

- 全仓单元测试 **131/131 全绿**（Node v24.23.0：`core` 68、`board` 15、`channels` 34、`scripts/project-index` 7、`workbuddy` 7）+ `scripts/validate-plugin.mjs` 校验通过（`vibemission@0.6.0`）。

## v0.5.0 — 2026-11-29

### 新增

- v0.5 入口续聊。显式任务号、回复引用和近期唯一候选可以命中原任务，候选冲突先澄清。
- 持久化接收和投递状态。消息 ID 去重，同任务按接收顺序转发。结果不明时保留核对记录。
- 每个入口可查看首回复 P50/P95、超时率、60 秒送达率、澄清量和去重命中，并复跑 v0.4.0 规则对照评估。

### 变更

- ZCode 接口人先走入口工具，长等待交给独立值守或后续回合。
- 运行库启动时事务升级。宿主提供真实消息 ID 和回执时间时，可使用持久化投递与完整度量。

### 验证

- 本地对照 15 条场景。8 条标注明确目标的续聊，v0.4.0 独立规则命中 2 条，v0.5.0 在模拟宿主中送对 8 条。4 条歧义被拦住，重复投递为 0。
- 验证范围包括入口工具和模拟宿主。真实飞书首响和原会话送达通过宿主回执实测。

## v0.4.0 — 2026-11-29

### 新增
- **看门狗值守机制固化**（#44/PR #12）：零依赖巡检脚本 scripts/watchdog.mjs——会话停摆检测（turn.failed+阈值、crash 状态机、时钟回拨/乱序防护）+ PR/CI 状态检查，MD/JSON 报告与 0/1/2 退出码；飞书直调告警通道 notifyWatchdog，防重状态持久化+原子 claim（watchdog-state.mjs），故障指纹防漏报；owner skill §9 值守会话模板（三不铁律）。
- **入口与执行分离 PR-A**（#47/PR #14）：入口 3 秒预算闸门、账本层排队可见（queue-view 只读）、回程绑定（entry_session_tasks）、心跳判据（20 分钟报进度/60 秒判失联）、入口回合度量埋点（entry_turns）。忙时输入三档按 Harvis 裁定单列设计文档 docs/entry-busy-modes-design.md，待宿主能力就绪。
- **入口路由 L0**（#38）：对话场景五类路由+三层漏斗，规则表+语料 30 条进 channels/ingress/。

### 修复
- **派工配置卡链路**（#45/PR #13）：todo→waiting_decision 非法转换改为先 running 占槽；decision_answer 签名对齐速查表；去掉重复置 running，取消走 abort。

### 文档
- 响应性预算、实现差距清单、设计哲学、入口与执行分离设计等 5 篇；decisions 新增 D21/D22。
- 看板站点迁移 vibemission-board-jthf；任务卡加复制编号；看板按需刷新。

## v0.3.1 — 2026-11-27

### 新增

- **入向消息聚合与任务会话配置策略总体设计**（[docs/ingress-aggregation.md](docs/ingress-aggregation.md)，v0 待评审）：静默窗口（30s debounce / 120s 硬上限）+ 规则路由先行 + 一次意图抽取（后说覆盖先说）的收敛器机制；任务会话配置策略拍板——AI 自主为默认，重要/大型任务或用户主动要求时用户决定（D21/D22）。

### 修复

- **board snapshot 模板路径移植化**：zcode-site 0.5.1 stage 模板原样 vendor 到 `board/templates/`（`ZCODE_SITE_TEMPLATES` 环境变量可覆盖），移除硬编码本机路径——修复 main 连续三次 Linux CI failure 的根因。

### 验证

- core（27）/ board（9）/ channels（2）/ routing（7）/ workbuddy（7）测试全绿；`validate-plugin` PASS；PR CI（ubuntu-latest）通过。

## v0.3.0 — 2026-11-27

### 新增

- **hosted board**：`board/hosted-server.mjs` 站点直连账本并支持实时推送；`board/publish.mjs` 本地推送脚本；`docs/hosted-board.md` 与 7 项集成测试。
- **设计理念（内部实现版）**：`docs/design-philosophy.md`，集中说明角色模型、窗口≠任务、逐条任务归属、入口不执行高延迟任务、十条原则与反模式、代码落点。

### 修复

- hosted board 对超大请求先 drain 再返回 413，避免 `fetch` 偶发 `ECONNRESET`。

### 变更

- 修正 owner 规则表述：入口窗口可承载多个任务；任务归属逐条判断，不按窗口或消息条数默认同一个任务。

### 验证

- core / board / channels / routing / workbuddy 测试全绿；`validate-plugin` PASS。

## v0.2.0 — 2026-11-26

首个版本化发布（双适配器里程碑，D20）。此后 main 只接受 PR 合入，见 [CONTRIBUTING.md](CONTRIBUTING.md)。

### 新增

- **core 任务库**：SQLite 账本 + 9 态状态机 + 只追加事件流水；MCP stdio 服务暴露 6 个工具（`task_create` / `task_update` / `task_query` / `task_list` / `board_summary` / `decision_answer`）。
- **adapter-zcode**：ZCode 插件清单（MCP + skill + SessionStart 简报钩子），`marketplace.json` 可直接作为 git 源市场安装。
- **adapter-workbuddy**（Tier 0 包工头）：统一 `task_*` 工具面、reconcile 只读对账、引用式安装（D20）。
- **看板 board**：本地 Web 看板（8 态列 + 仪表盘 + 阻塞/待决策高亮）与 Sites 快照发布。
- **channel-feishu**：`waiting_decision` / `blocked` / `review` 三态告警推送，带幂等去重（D19）。
- **项目索引**：`projects.json` + `scripts/project-index.mjs`，把「用户原话 → 项目 → 执行目录」解析固化。
- **目录脚手架与安装**：`scripts/init-layout.mjs`、`scripts/install-skill.mjs`、`docs/install.md`。
- **任务编号与一句话命名统一**：`#N` 与 `tp-N` 双格式等价；看板/列表显示统一标题。

### 变更

- 仓库与插件标识 `taskpier` → `vibe-mission` / `vibemission`；MCP `serverInfo` 为 `vibemission-core`。
- 目录边界：办公室按产品独立，任务资产放 `shared/`，账本为唯一真相。
- **owner 角色模型**：明确入口会话与任务会话的边界；入口窗口可承载多个任务，连续消息默认同一任务、逐条判断归属；入口会话不执行高延迟任务。
- 入口 session 的消息路由、恢复引导与并发上限规则写入 owner skill。

### 修复

- JSON-RPC 响应统一携带 `jsonrpc: '2.0'`，修复严格 MCP 客户端（官方 SDK zod 校验）断连；e2e 断言锁死该回归。
- MCP 连接 `Failed to connect: taskpier` 的根因修复（同上）。

### 验证

- `npm test` 27 通过（core）；board 2、channels 2、scripts 7、workbuddy 7 全绿。
- `node scripts/validate-plugin.mjs` PASS。
- 运行时 skill 与仓库同步（`node scripts/install-skill.mjs --check` 为 IN SYNC）。

## 未发布

### 修复（watchdog 交叉评审返修，PR #12）

- **P1-1 crash/stale 检测**：停摆判定从"末条 turn.failed"升级为"已开始未结束"状态机——`turn.started` / `tool.*.started` / `model.*.started` 之后无结束事件且超阈值 → `session_stall`（疑似进程崩溃）；`turn.completed` 与普通活动事件不构成停摆（正常长任务静默不误报）。
- **P1-2 证据源不可用升级 immediate**：`log_missing`（日志缺失=停摆检查盲区）不再只记日报，与发现同级告警；`monitor_unavailable`（gh 缺失/超时/未登录/坏输出）同理生成 immediate 发现 + 非零退出码，指纹取当天日期（同日不重发、跨天重提醒）。
- **P1-3 branches 语义**：省略 `branches` = 检查该仓库全部开放 PR（gh 调用不带 `--head`）；显式空数组/错误类型 = 配置错误（exit 2），不再静默归一空数组。
- **P1-5 告警幂等持久化**：新增 `channels/feishu/watchdog-state.mjs`——状态 JSON + 同目录临时文件 rename 原子写 + O_EXCL 锁文件互斥（残留锁可抢）；`notifyWatchdog` 增 `statePath` 持久化模式，claim-then-send：重启不重发、并发不双发；状态缺失/损坏 → 重置重发（宁可重发不可吞报）。
- **P1-6 值守权限收敛**：报告建议动作一律"通知 owner 处理"；SKILL §9.2 模板改为权限允许列表（只读检查/追加报告/调用通知），禁止 task_update / decision_answer / SendToSession 等一切任务写与决策动作。
- **P2-1 抑制键只在发送成功后返回**：发送失败/dry-run/缺收件人 → `keys: []` 保留待重试，不会抑制一条从未送达的告警。
- **P2-2 告警键故障指纹**：键 = `type:object@fingerprint`（session_stall=事件时间戳；PR 类=head SHA+失败 check 集）；恢复后旧 incident 自动关闭（移入 resolved），同对象新故障不被旧键吞。
- **P2-3 日志乱序**：按时间戳取最大者作"最新事件"（不盲取文件末行）；同会话时间倒序 → `data_source_anomaly`（daily）。
- **P2-4 无效/未来时间戳**：`evidence_invalid` / `clock_skew`（未来超 5 分钟容差）作为监控异常上报，不静默跳过、不据此判停摆。

后续特性与优化按 PR 合入 main，发布时在本文件新增条目并打 tag。
