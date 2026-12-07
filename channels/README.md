# channels/ — 通道无关的人机交互层（入向 + 回复 + 告警）

与 `HostAdapter`（向下接执行宿主）对称，`channels/` 是 VibeMission **向上接人机聊天软件**的通用通道层：飞书、微信、企业微信、Telegram、Slack、本地看板均通过薄适配器实现 `ChannelAdapter`（定义见 `core/types/ports.d.ts`），共享同一套通道无关入向管线。

## 架构分层

```
[飞书 / 微信 / 企微 / Telegram / Slack / 看板]   ← 薄适配器（只做协议翻译）
                    ↓ InboundEnvelope
         channels/ingress/pipeline.mjs          ← 通道无关核心（100% 复用）
           1. burst-aggregator.mjs（按 channel:conversation:sender 分桶，静默窗口收敛 + 后说覆盖先说）
           2. router.mjs（L0 无状态规则路由）
           3. core/src/entry.mjs（幂等去重 + 15 分钟上下文续接 + 账本落库）
           4. degradeReplyForChannel（按 ChannelCapabilities 自动降级纯文本/卡片/引用）
                    ↓ DispatchSpec
           [ACP / ZCode / WorkBuddy]            ← HostAdapter（向下派工）
```

## 内置通道适配器

### 1. `webhook/adapter.mjs`（通用 HTTP / Webhook 桥接，零依赖）

内置 `wechat`、`wecom`、`telegram`、`slack`、`feishu`、`webhook` 能力预设。任何微信机器人桥接（Wechaty / Gewechat / 企微回调）或自定义 IM 只需向 `POST /ingress` 推送标准 JSON 信封即可接入；针对微信等无卡片、不可原地编辑消息的通道，`pipeline.mjs` 自动降级为纯文本自然语言回复。

### 2. `feishu/adapter.mjs` & `feishu/notify.mjs`（飞书通道）

- `feishu/adapter.mjs`：实现 `ChannelAdapter`，将 `im.message.receive_v1` 事件翻译为标准 `InboundEnvelope`（剥离 `@_user_N` 占位、提取 JSON 文本与 `parent_id` 引用锚点），出向复用到 `lark-cli`。
- `feishu/notify.mjs`：扫描任务库中三个告警态（`waiting_decision` / `blocked` / `review`），经 `lark-cli`（bot 身份）幂等推送。

```bash
# 实发三态告警（默认收件人可用 TASKPIER_FEISHU_TO 环境变量）
node channels/feishu/notify.mjs --user-id ou_xxx
```

## 最小可行度量（MVM）

```bash
# 运行多通道（微信 + 飞书）入向仿真与 4 项 MVM 校验
npm run eval:ingress

# 审计真实任务库（只读）
node scripts/eval-ingress.mjs --db /path/to/tasks.sqlite
```
