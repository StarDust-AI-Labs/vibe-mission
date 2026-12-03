# VibeMission · Universal ACP Adapter (`adapters/acp`)

零第三方依赖的通用 [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) 适配器，实现 `core/types/ports.d.ts` 中的 `HostAdapter` / `DispatchPort` / `ObservePort`（设计原则见 [../../docs/adapter-acp.md](../../docs/adapter-acp.md)）。

一套极简客户端通吃所有支持 ACP 的编码 Agent（包括 **Codex**、**Claude Code**、**Gemini CLI** 等），接新产品只需填写启动命令或选用内置 preset。

## 内置 Presets

| Preset ID | 启动命令 | 说明 |
|---|---|---|
| `codex` | `codex-acp` | OpenAI Codex（经 `codex-acp` 桥接 Codex App Server） |
| `claude-code` | `claude-code-acp` | Anthropic Claude Code（经 `claude-code-acp`） |
| `gemini-cli` | `gemini --experimental-acp` | Google Gemini CLI 原生 ACP 模式 |

## 快速使用

```js
import { createAcpAdapter } from './adapters/acp/adapter.mjs';

// 1) 使用内置 preset（例如 Codex）
const adapter = createAcpAdapter('codex');

// 2) 或自定义任意 ACP Agent 命令
// const adapter = createAcpAdapter({ id: 'my-agent', command: 'my-acp-bin', args: ['--stdio'] });

const unsub = adapter.observe.subscribe((ev) => {
  console.log(ev.kind, ev.ref.sessionId, ev.detail);
});

const ref = await adapter.dispatch.create({
  title: '修复首页字号',
  prompt: '检查并放大移动端正文到 14px 以上',
  workspace: '/path/to/repo',
});

const result = await adapter.dispatch.wait([ref], 'all', 60_000);
unsub();
adapter.close();
```

## 安全边界
- 收到 Agent 的 `session/request_permission` 请求时，适配器**绝不静默自动放行**，而是翻译为 `waiting_on_user` 事件交由 Owner 转给人拍板。
- 严格只做协议翻译，不在适配器内嵌入任务拆解或状态机逻辑。
