# VibeMission

> **One product, one interface agent. Align first, dispatch async.** ／ 一个产品，一个接口人；先当参谋聊透思路，再异步派工不阻塞。

English · [简体中文](README.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Release](https://img.shields.io/badge/release-v0.8.0-blue.svg)](https://github.com/StarDust-AI-Labs/vibe-mission/releases/tag/v0.8.0)
[![Node](https://img.shields.io/badge/node-%E2%89%A523.4-brightgreen.svg)](package.json)
[![Dependencies](https://img.shields.io/badge/dependencies-zero-brightgreen.svg)](package.json)

VibeMission is a **zero-dependency, local-first, lightweight** task management and orchestration hub for AI coding agents. It gives **each AI coding product its own dedicated interface agent** — acting upward as your engineering advisor (aligning real intent, challenging blind spots, converging on a crisp plan) and downward as your dispatcher (async session execution, watchdog monitoring, three-state alerts, and evidence-backed review). Stay in one conversation window instead of juggling N agent tabs.

---

## 1. The Problem: The Bottleneck Is Attention, Not the Model

Run several coding agents in parallel and *you* become the human scheduler: spinning up sessions, asking each window for status, noticing stalls hours late, and hunting through chat logs for proof.

| Today | Consequence |
|---|---|
| 5 products = 5 windows | N parallel threads stuck in your head |
| Asking "is it done?" repeatedly | Time burned chasing status instead of making decisions |
| An agent blocked on permissions | Discovered hours later while you assumed it was running |
| Proof buried in chat history | Scattered screenshots and untraceable reviews |

Put bluntly: **a single task is bounded by model capability; parallel tasks are bounded by human attention.**

---

## 2. Positioning & Core Principles

VibeMission implements the **Router layer of a Super Agent architecture**. A complete Super Agent is Router (understands intent, dispatches work) + Worker (independent execution) + harness (runtime); we rebuild neither the harness nor the Worker — both come from the host product (ZCode / Codex / Claude Code / Gemini CLI / WorkBuddy). What we add is what hosts do not give you: **a task ledger that spans hosts, dispatch and acceptance discipline, and proactive alerts that fire only when they should**.

The four established products (Grok Bot / Codex Dot / Claude Projects / Cursor Projects) build the whole stack inside their own product — harness, entry point and memory all in their hands — and the shape varies: a roster of assistant roles and bots (Grok Bot), a single primary assistant (Codex Dot), or per-project panels (Claude / Cursor). None of them needs an external ledger. We are shaped differently: **one ledger, one interface agent per host** — each host has its own interface agent managing its own Workers, all sharing the same ledger, so switching products never loses the thread. In one line: **we don't rebuild the harness, we install the Router's brain and ledger.**

```
Before:                          After:

 You ─┬─> WorkBuddy window         You
      ├─> ZCode session A           │  stay in one continuous advisor chat
      ├─> ZCode session B           ▼
      ├─> Codex / Claude tab   ┌──────────────┐
      └─> another window       │ Interface    │ align · dispatch async · watch · report
         (you watch them all)  └──────┬───────┘
                                     │ one local ledger (MCP + SQLite)
                                     ▼
                            ┌──────────────────┐
                            │ Task store (WAL) │ state machine · evidence · events
                            └────────┬─────────┘
                                     │ thin adapters (push in / pull back)
                     ┌───────────────┼───────────────┐
                     ▼               ▼               ▼
                  ZCode         Codex / Claude   WorkBuddy
              (Native Tier 2)    (ACP Tier 1)   (MCP Tier 0)
                     └──── execution stays inside each product ────┘
```

**Six core principles**

1. **One product, one interface agent.** Each product gets its own owner agent with narrow, deep context — no cross-product micromanagement.
2. **Advisor first, async dispatch second.** The entry chat is a thinking partner, not a rigid ticket form. Clarify real intent and challenge flaws in `aligning` state; once you approve, dispatch asynchronously to an isolated task session so **your main chat is never blocked**.
3. **Execution stays inside the product — keep VibeMission ultra-light.** Never rebuild vendor harnesses or sandboxes. `core` uses zero third-party dependencies (pure Node.js stdlib + native `node:sqlite` WAL).
4. **One shared local ledger.** Product is just a field on a task; multi-device roll-ups remain read-only without overreaching across products.
5. **Interrupt only when it matters.** Silent tracking by default; outbound alerts fire only on **`blocked`**, **`waiting_decision`**, and **`review`**.
6. **You do two things.** Tracking, chasing, and archiving belong to the agent. You only **align intent** and **approve outcomes** (**only a human can mark a task `done`**).

**What it is not**: not an execution engine, not a heavy multi-agent framework, and not a Gantt-chart project management suite.

---

## 3. Supported Agent Products (`v0.8.0`)

Built on **Ports & Adapters**: native integrations deliver flagship desktop UX, a single zero-dependency universal **ACP** adapter covers CLI/protocol-native coding agents with zero boilerplate, and bare MCP serves as a zero-cost fallback.

| Product / Ecosystem | Tier | Integration | Capabilities |
|---|---|---|---|
| **ZCode** | **Tier 2 (Native Flagship)** | Plugin + `SessionStart` hook + native session tools + MCP (`adapters/zcode/`) | Full loop: advisor alignment, isolated child sessions, watchdog patrol, Feishu three-state alerts, web board |
| **OpenAI Codex** | **Tier 1 (Universal ACP)** | `adapters/acp/` built-in `codex` preset (via `codex-acp` over Codex App Server) | Create session, async prompt & follow-up, streaming activity, permission requests → `waiting_on_user`, cancel |
| **Claude Code** | **Tier 1 (Universal ACP)** | `adapters/acp/` built-in `claude-code` preset (via `claude-code-acp`) | Same full ACP loop with zero extra adapter code |
| **Gemini CLI** | **Tier 1 (Universal ACP)** | `adapters/acp/` built-in `gemini-cli` preset (`gemini --experimental-acp`) | Same full ACP loop |
| **Any ACP Agent** | **Tier 1 (Universal ACP)** | `createAcpAdapter({ id, command, args })` — one launch config | Plugs directly into `DispatchPort` + `ObservePort` |
| **WorkBuddy** | **Tier 0 (Reference MCP)** | `adapters/workbuddy/taskpier/install.mjs` + foreman skill + read-only reconcile | Task ledger registration, tracking, Feishu replies, host drift reconciliation (`reconcile/observer.mjs`) |
| **Any MCP Host** | **Tier 0 (Fallback)** | Mount `core/src/mcp-server.mjs` (7 standard MCP tools with explicit boolean annotations) | Shared ledger, validated state machine, board & alerts |

---

## 4. How a Mission Flows

```
Raw message → Capture (inbox) → Advisor alignment & challenge (aligning) → Approved (todo) → Async dispatch (running)
                                                                                                    │
                                                     ┌──────────────────────────────────────────────┼──────────────────────────────────────────────┐
                                                     ▼                                              ▼                                              ▼
                                           Blocked / decision alert                        Evidence verification (review)                  Human approval (done)
```

- **Capability-boundary isolation**: Entry chat allows natural multi-turn alignment and read-only lookups without rigid timers, while strictly forbidding workspace mutations or heavy jobs in the entry turn.
- **Observable acceptance criteria**:

| ❌ Vague | ✅ Verifiable |
|---|---|
| "Feels smooth" | Home cover renders within 2s on iPhone 13 Safari; zero blank frames on page turn |
| "Share bug fixed" | Share link opens in WeChat with cover visible and zero console errors |

- **Three hard gates**: no dispatch without acceptance criteria; no `review` without verifiable evidence; **only a human can set `done`**.

---

## 5. Unified Five-Part Reporting

Ask "how are things going?" and get a consistent, conclusion-first snapshot:

```text
Conclusion: healthy overall — 2 running, 1 blocked, 1 waiting on you
Waiting on you: up to 3 items, each with options and a recommendation
Blocked: reason + owner + what unblocks it
Running: next step + ETA per task
Just finished: title + evidence links
```

No news means one line ("same as last time") — zero progress spam.

---

## 6. Architecture

```mermaid
flowchart TB
  H[You · Feishu or local chat] --> F[Interface agent<br/>advisor alignment + orchestration]
  F -->|7 annotated MCP tools| S[(Local ledger · SQLite WAL<br/>explicit FSM + event log + product field)]
  S --> ADP[Thin Adapters · Ports & Adapters]
  ADP --> P1[ZCode<br/>native plugin + hooks + session tools]
  ADP --> P2[Codex / Claude Code / Gemini CLI<br/>adapters/acp zero-dep client]
  ADP --> P3[WorkBuddy / Any MCP Host<br/>reference MCP + read-only reconcile]
  S --> VIEW[Local/Hosted Board + Feishu Alerts + Watchdog]
```

| Layer | Owner | Responsibility |
|---|---|---|
| Interface agent (Owner) | VibeMission | Advisor alignment, intent routing, framing, async dispatch, reporting |
| Core ledger | VibeMission | SQLite WAL store, explicit FSM, event log, 7 boolean-annotated MCP tools |
| Adapters | VibeMission (thin) | Protocol translation only — zero business logic |
| Execution | **Each agent product** | Harness, sandbox, tools, retries, and delivery quality |

---

## 7. Repository Layout

```text
vibe-mission/
├── adapters/
│   ├── zcode/vibemission/      ZCode plugin (Tier 2 flagship): manifest + synced core + hooks + owner skill
│   ├── acp/                    Universal ACP adapter (Tier 1): zero-dep client + Codex/Claude/Gemini presets
│   └── workbuddy/taskpier/     WorkBuddy adapter (Tier 0): reference installer + foreman skill + reconcile
├── core/                       Canonical core (zero deps): store / state-machine / budget / entry / tools / mcp-server
├── board/                      Local web board (server + page + on-demand hosted sync)
├── channels/                   Ingress routing & idempotent Feishu three-state alerts
├── docs/                       Architecture, adapter contract, mission lifecycle, ACP, watchdog, prior art
├── scripts/                    Plugin validator / core sync / project-index router / watchdog patrol
├── projects.json               Project index: intent → project → workspace directory
└── marketplace.json            Local ZCode plugin marketplace entry
```

---

## 8. Quick Start

> Requires **Node.js `>= 23.4.0`** (uses built-in `node:sqlite`, zero third-party dependencies — no `npm install` needed).

```bash
git clone https://github.com/StarDust-AI-Labs/vibe-mission.git
cd vibe-mission

# 1. Run full test suite (140 tests, zero external deps)
npm test                                                       # core (68)
node --test board/test/*.test.mjs                              # board (17)
node --test channels/test/*.test.mjs                           # channels (34)
node --test scripts/project-index.test.mjs                     # routing (7)
node --test adapters/workbuddy/taskpier/test/reconcile.test.mjs # workbuddy (9)
node --test adapters/acp/test/acp.test.mjs                     # acp (5)

# 2. Validate plugin manifests & bundled core sync
node scripts/validate-plugin.mjs   # expect: validate: PASS

# 3. Start the local board
node board/server.mjs              # http://127.0.0.1:3210
```

### Connecting Your Host
- **ZCode (Tier 2)**: Plugins → add local directory → select `adapters/zcode`.
- **Codex / Claude Code / Gemini CLI (Tier 1 ACP)**: See [adapters/acp/README.md](adapters/acp/README.md) — use `createAcpAdapter('codex')`, `'claude-code'`, `'gemini-cli'`, or any custom ACP command.
- **WorkBuddy (Tier 0)**: Run `node adapters/workbuddy/taskpier/install.mjs --apply` (omit `--apply` for dry-run), then restart WorkBuddy.
- **Hosted Board (optional)**: On-demand push via `node board/publish.mjs --demand` (see [docs/hosted-board.md](docs/hosted-board.md)).

---

## 9. Documentation

| Doc | Summary |
|---|---|
| [CHANGELOG.md](CHANGELOG.md) | Release history (latest: `v0.8.0`) |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Branching, verification checklist, WAL backup rule, SemVer release flow |
| [Mission lifecycle & task card](docs/mission-lifecycle.md) | Three-layer model, advisor alignment, six-stage gates, acceptance rules, reporting |
| [Adapter contract](docs/adapters.md) · [adapter-acp](docs/adapter-acp.md) | Tier 0/1/2 capability ladder, Ports & Adapters, universal ACP design |
| [Design philosophy](docs/design-philosophy.md) · [Architecture](docs/architecture.md) · [Status model](docs/status-model.md) | Role boundaries, session isolation, state machine, [decisions log](docs/decisions.md) |
| [Continuity & metrics](docs/continuity-metrics.md) · [Watchdog](docs/watchdog.md) | Session continuity, delivery metrics, stall & PR/CI patrol |
| [Prior art](docs/research/2026-11-24-prior-art.md) · [Reuse map](docs/research/2026-11-24-reuse-map.md) | Comparison with AgentRQ, Vibe Kanban, Backlog.md, and 7 other tools |

---

## 10. License

[MIT](LICENSE) © StarDust AI Labs

> Issues and PRs are welcome.
