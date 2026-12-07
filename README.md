# VibeMission

> **一个产品，一个接口人；先当参谋聊透思路，再异步派工不阻塞。** ／ *One product, one interface agent. Align first, dispatch async.*

[English](README.en.md) · 简体中文

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Release](https://img.shields.io/badge/release-v0.8.0-blue.svg)](https://github.com/StarDust-AI-Labs/vibe-mission/releases/tag/v0.8.0)
[![Node](https://img.shields.io/badge/node-%E2%89%A523.4-brightgreen.svg)](package.json)
[![Dependencies](https://img.shields.io/badge/dependencies-zero-brightgreen.svg)](package.json)

VibeMission 是一个**零第三方依赖、纯本地运行、轻量高性能**的 AI 编码任务管理与编排中台：**每个 AI 编码产品配一位专属接口人**，对上当你的工程参谋（对齐真实意图、主动挑毛病、收敛方案），对下做上传下达（异步派工、盯进度、看门狗巡检、三态告警、证据验收）。你只需守着一个熟悉的聊天窗口持续对话，不再在 N 个 Agent 窗口之间疲于奔命。

---

## 一、要解决的问题：瓶颈不在模型，在人的注意力

同时开几个 Agent 任务，人就会退化成“人工调度员”：建会话、逐个问进度、处理卡死、记住每条线做到哪一步。任务越多，越不是模型不够用，而是**人脑里挂着的线程太多**。

| 现在 | 后果 |
|---|---|
| 5 个产品 = 5 个窗口 | N 条线要同时记在脑子里 |
| 挨个问“好了吗” | 大量精力消耗在追问与切换上下文上 |
| Agent 卡在权限 / 等决策 | 几小时后才发现，期间一直误以为还在跑 |
| 验收翻聊天记录找截图 | 证据散落，回溯与排错成本极高 |

一句话：**单个任务的上限是模型能力，并行任务的上限是人的注意力。**

---

## 二、它是什么（定位与六条主张）

VibeMission 是 **Super Agent 架构中 Router 层的实现**。完整架构由 Router（理解意图、派发任务）、Worker（独立执行）与运行环境（harness）组成；我们不重造 harness、也不自建 Worker——Worker 与运行环境由宿主产品（ZCode / Codex / Claude Code / Gemini CLI / WorkBuddy）提供。我们补的是宿主不给的三样：**跨宿主的任务账本、派工与验收纪律、只在该打扰时才打扰的主动告警**。

已知成型的四款（Grok Bot / Codex Dot / Claude Projects / Cursor Projects）都是各家在自己产品内做整套——harness、入口、记忆全在自己手上，形态从多 Bot 名册（Grok Bot）到唯一主助理（Codex Dot）再到项目面板（Claude / Cursor）不等；它们不需要外挂账本。我们的形态不同：**账本唯一，入口按宿主分开**——每个宿主一位接口人，各管自己的 Worker，共用同一份账本，换产品不换脑子。一句话：**不重造 harness，只装 Router 的大脑与账本。**

```
先看问题：                      再看它：

 你 ─┬─> WorkBuddy 窗口           你
     ├─> ZCode 会话 A               │  在一个窗口里跟参谋持续对话
     ├─> ZCode 会话 B               ▼
     ├─> Codex / Claude 窗口   ┌──────────────┐
     └─> 另一个窗口            │  产品接口人   │ 对齐思路 · 异步派工 · 盯守 · 汇报
        （你得盯住每一条）      └──────┬───────┘
                                     │ 一套本地账本（MCP + SQLite）
                                     ▼
                            ┌──────────────────┐
                            │ 任务库（本地）    │ 状态机 · 证据 · 事件流水
                            └────────┬─────────┘
                                     │ 派进去 / 收回来（薄适配）
                     ┌───────────────┼───────────────┐
                     ▼               ▼               ▼
                  ZCode          Codex / Claude   WorkBuddy
                 (原生 Tier 2)     (ACP Tier 1)    (MCP Tier 0)
                     └────── 执行留在各产品内部完成 ──────┘
```

**六条核心主张**

1. **一个产品，一个接口人。** 各产品由专属接口人专职管理，互不代管，上下文窄而深。
2. **先当参谋，再做派工。** 入口会话不是机械工单录入台——先穿透表层话术对齐真实意图、主动挑毛病排雷（`aligning` 态），重要任务拍板后再异步派发到独立执行会话，**绝不阻塞当前聊天窗口**。
3. **执行留在产品内部，保持极致轻量。** 不重复造执行引擎、不引入重型框架；`core` 零第三方依赖，纯 Node 原生 + 本地 SQLite WAL。
4. **一套账本，不按产品分裂。** 所有产品的任务共用同一份本地账本，产品只是任务上的一个字段；多设备可只读汇总，但不越权跨产品派工。
5. **该打扰时才打扰。** 默认静默跟踪，仅在 **阻塞（`blocked`）**、**待决策（`waiting_decision`）**、**待验收（`review`）** 三态主动推送。
6. **人只做两件事。** 跟踪、催办、清理全交给 Agent；人不填状态、不写周报、不手动归档，只负责**聊清意图**与**拍板验收**（**只有人能把任务置为 `done`**）。

**它不是什么**：不是执行引擎，不是重型多 Agent 编排框架，也不是甘特图/工时类通用项目管理工具。

---

## 三、当前支持的 Agent 产品（v0.8.0）

VibeMission 采用 **Ports & Adapters（六边形）** 分层：原生旗舰体验优先，一套零依赖通用 ACP 适配器通吃主流 CLI/协议产品，纯 MCP 兜底封闭宿主。

| 产品 / 生态 | 适配层级 | 接入方式 | 当前能力 |
|---|---|---|---|
| **ZCode** | **Tier 2（原生旗舰）** | 插件 + `SessionStart` 钩子 + 原生会话工具 + MCP（`adapters/zcode/`） | 完整闭环：参谋对齐、自动建/命名/续聊子会话、看门狗巡检、飞书三态告警、看板 |
| **OpenAI Codex** | **Tier 1（通用 ACP）** | `adapters/acp/` 内置 `codex` preset（经 `codex-acp` 桥接 Codex App Server） | 建会话、异步派工、续聊、流式进度、权限请求转 `waiting_on_user`、中断取消 |
| **Claude Code** | **Tier 1（通用 ACP）** | `adapters/acp/` 内置 `claude-code` preset（经 `claude-code-acp`） | 同上（标准 ACP 协议通吃，零额外适配代码） |
| **Gemini CLI** | **Tier 1（通用 ACP）** | `adapters/acp/` 内置 `gemini-cli` preset（`gemini --experimental-acp`） | 同上（标准 ACP 协议通吃） |
| **任意 ACP Agent** | **Tier 1（通用 ACP）** | `createAcpAdapter({ id, command, args })` 填一行启动命令即可 | 自动接入 `DispatchPort` + `ObservePort` |
| **WorkBuddy** | **Tier 0（引用式 MCP）** | `adapters/workbuddy/taskpier/install.mjs` + 包工头岗位卡 + 只读对账 | 任务登记、状态跟踪、飞书回复、本地库只读对账（`reconcile/observer.mjs`） |
| **任意 MCP 宿主** | **Tier 0（零成本兜底）** | 直接挂载 `core/src/mcp-server.mjs`（7 个带完整布尔标注的标准 MCP 工具） | 统一账本登记、状态机校验、看板与告警 |

---

## 四、一次任务怎么走

```
你说一句 → 留存原话(inbox) → 参谋对齐与挑毛病(aligning) → 拍板定稿(todo) → 异步派工(running)
                                                                              │
                                               ┌──────────────────────────────┼──────────────────────────────┐
                                               ▼                              ▼                              ▼
                                       卡住/待决策告警                  交付核验与证据包(review)            人工拍板(done)
```

- **入口与执行强隔离**：按**能力边界**划分职责（废除死板的 3 秒/问一次限制）——入口允许自由多轮对齐思考与查册，严禁直接改工作区代码或跑重任务；重执行一律派给独立任务会话。
- **验收标准必须可观察**：

| ❌ 不合格 | ✅ 合格 |
|---|---|
| 体验流畅 | iPhone 13 Safari 首屏 2 秒内出现封面，翻页无白屏 |
| 修好了分享问题 | 微信内打开分享链接正常显示封面，控制台无报错 |

- **三条硬规则**：没有验收标准不许派工；证据不齐不许进 `review`；**只有人能置 `done`**。

---

## 五、统一汇报

你问一句“进展怎么样”，回答固定五段，结论先行：

```text
结论：整体正常，2 件在跑，1 件卡住，1 件等你拍板
等你拍板：最多 3 条，带选项和建议
卡住的：原因 + 卡在谁那里 + 需要什么
在跑的：各自下一步 + 预计完成
刚完成：名称 + 证据链接
```

有变化才说；没变化就一句“和上次一样”。不主动发全量日报——该打扰才打扰。

---

## 六、架构

```mermaid
flowchart TB
  H[你（飞书 / 本地入口会话）] --> F[产品接口人<br/>参谋对齐 + 上传下达]
  F -->|7 个标准 MCP 工具| S[(本地任务账本 SQLite WAL<br/>显式状态机 + 事件流水 + product 维度)]
  S --> ADP[薄适配层 Ports & Adapters]
  ADP --> P1[ZCode<br/>原生插件 + 钩子 + 会话工具]
  ADP --> P2[Codex / Claude Code / Gemini CLI<br/>adapters/acp 零依赖通用客户端]
  ADP --> P3[WorkBuddy / 任意 MCP 宿主<br/>引用式 MCP + 只读对账]
  S --> VIEW[本地/云端看板 + 飞书三态告警 + Watchdog 值守]
```

| 层 | 归谁 | 职责 |
|---|---|---|
| 接口人（Owner） | VibeMission | 参谋对齐、意图路由、立项定稿、异步派工、催办汇报 |
| 核心账本（Core） | VibeMission | SQLite WAL 存储、显式状态机、事件流水、7 个带布尔标注的 MCP 工具 |
| 适配层（Adapters） | VibeMission（薄） | 协议翻译（派进去 / 收回来），零业务逻辑 |
| 执行引擎 | **各 Agent 产品** | Harness、沙箱、工具链、重试与交付质量 |

---

## 七、仓库结构

```text
vibe-mission/
├── adapters/
│   ├── zcode/vibemission/      ZCode 插件（Tier 2 旗舰）：清单 + 同步 core + 钩子 + 参谋技能
│   ├── acp/                    通用 ACP 适配器（Tier 1）：零依赖客户端 + Codex/Claude/Gemini 预设
│   └── workbuddy/taskpier/     WorkBuddy 适配器（Tier 0）：引用式安装器 + 包工头岗位卡 + 只读对账
├── core/                       核心规范源（零依赖）：store / state-machine / budget / entry / tools / mcp-server
├── board/                      本地看板（server + page + 按需/云端快照发布）
├── channels/                   入口路由与飞书三态幂等告警推送
├── docs/                       架构、适配器契约、任务生命周期、ACP 设计、看门狗与调研文档
├── scripts/                    插件校验 / core 同步 / 项目目录路由 / 看门狗巡检（watchdog）
├── projects.json               项目索引：意图 → 项目 → 执行目录（workspace）
└── marketplace.json            ZCode 本地插件市场入口
```

---

## 八、快速开始

> 环境要求：**Node.js `>= 23.4.0`**（使用原生 `node:sqlite`，零第三方依赖，无需 `npm install`）。

```bash
git clone https://github.com/StarDust-AI-Labs/vibe-mission.git
cd vibe-mission

# 1. 运行全仓测试（140 项，零外部依赖）
npm test                                                       # core (68)
node --test board/test/*.test.mjs                              # board (17)
node --test channels/test/*.test.mjs                           # channels (34)
node --test scripts/project-index.test.mjs                     # routing (7)
node --test adapters/workbuddy/taskpier/test/reconcile.test.mjs # workbuddy (9)
node --test adapters/acp/test/acp.test.mjs                     # acp (5)

# 2. 校验插件清单与 core 同步状态
node scripts/validate-plugin.mjs   # 期望 validate: PASS

# 3. 初始化本地办公室与共享账本目录（幂等）
node scripts/init-layout.mjs --root "D:\vibemission" --products zcode

# 4. 启动本地看板
node board/server.mjs              # http://127.0.0.1:3210
```

### 各宿主快速接入
- **ZCode（Tier 2）**：插件市场 → 添加本地目录 → 选择仓库中的 `adapters/zcode`。
- **Codex / Claude Code / Gemini CLI（Tier 1 ACP）**：见 [adapters/acp/README.md](adapters/acp/README.md)，直接用 `createAcpAdapter('codex')` / `'claude-code'` / `'gemini-cli'` 或传入自定义命令。
- **WorkBuddy（Tier 0）**：运行 `node adapters/workbuddy/taskpier/install.mjs --apply`（先不带参数可 dry-run 预览），重启 WorkBuddy 即可。
- **云端近实时看板（可选）**：支持按需唤醒推送（`node board/publish.mjs --demand`），详见 [docs/hosted-board.md](docs/hosted-board.md)。

---

## 九、文档索引

| 文档 | 内容 |
|---|---|
| [CHANGELOG.md](CHANGELOG.md) | 各版本更新记录（当前最新：`v0.8.0`） |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 分支规范、本地验证清单、WAL 账本安全备份规则与 SemVer 发版流程 |
| [Mission 生命周期与任务卡](docs/mission-lifecycle.md) | 三层模型、六阶段准入、参谋对齐流程、验收标准写法与五段式汇报 |
| [适配器契约](docs/adapters.md) · [adapter-acp](docs/adapter-acp.md) | Tier 0/1/2 能力阶梯、Ports & Adapters 端口定义与通用 ACP 设计 |
| [设计理念](docs/design-philosophy.md) · [架构](docs/architecture.md) · [状态模型](docs/status-model.md) | 角色边界、会话隔离、状态机与关键设计取舍（[决策日志](docs/decisions.md)） |
| [v0.5 续聊与度量](docs/continuity-metrics.md) · [看门狗值守](docs/watchdog.md) | 原会话续接、去重送达统计、会话停摆与 PR/CI 定时巡检 |
| [安装与初始化](docs/install.md) · [目录与记忆边界](docs/workspace-and-memory.md) | 完整安装自检清单、多产品账本与目录隔离规范 |
| [同类项目调研](docs/research/2026-11-24-prior-art.md) · [可复用清单](docs/research/2026-11-24-reuse-map.md) | AgentRQ / Vibe Kanban / Backlog.md 等 10 个同类项目对比 |

---

## 十、许可

[MIT](LICENSE) © StarDust AI Labs

> 欢迎通过 Issue 或 PR 参与讨论与共建。
