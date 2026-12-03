# adapters/ — Host adapters

宿主差异的唯一收口处（契约见 [../docs/adapters.md](../docs/adapters.md)）：

- `zcode/` — 首发深度支持（Tier 2）。dispatch=宿主会话工具；observe=钩子；surface=`ui.surfaces` 面板（可选）。
- `acp/` — 零第三方依赖通用 ACP 适配器（Tier 1）。一套客户端通吃支持 Agent Client Protocol 的编码 Agent（内置 `codex` / `claude-code` / `gemini-cli` presets，见 `acp/README.md`）。
- `workbuddy/` — WorkBuddy 适配器（Tier 0 引用式安装 + 只读对账原型）。
- `generic/` — 零成本兜底：任何 MCP 宿主直接挂 core 的 MCP server（无 dispatch，退化为登记+跟踪+告警）。
