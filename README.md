# Agent Harness Kit: Deterministic Verification Hooks & Interactive MCP Decision App

[English](README.md) | [한국어](README.ko.md)

[![CI](https://github.com/ironchan-dev/agent-harness-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/ironchan-dev/agent-harness-kit/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ironchan-dev/agent-harness-kit)](https://github.com/ironchan-dev/agent-harness-kit/releases)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-GitHub%20Pages-0284c7)](https://ironchan-dev.github.io/agent-harness-kit/)

## Why This Exists

Autonomous coding agents fail in three predictable ways in real workflows: premature turn exit before tests actually pass, JSON state corruption when parallel subagents write concurrently, and human-in-the-loop approval bottlenecks buried in long chat logs.

1. Problem: Agents claim completion without running deterministic checks, or overwrite shared state files during concurrent runs.
2. Mechanism: A zero-dependency Python lifecycle harness (`fcntl.flock` + `fsync` + `os.replace` atomic state, externalized `verify_cmd` Stop-hook gate, SSOT rule isolation) paired with an interactive MCP Decision Hub app.
3. Verified Proof: 300/300 concurrent thread + process atomic writes with 0 lost updates, 0 external Python dependencies, 336 KiB CSP-safe single-file MCP UI validated with `vm.Script`, and full stdio E2E parity tested from `/tmp`.

## Architecture

```mermaid
flowchart TD
    Agent["Agent Turn / Subagent"] -->|"Stop Lifecycle"| Hook["goal_loop_hook.py (Deterministic verify_cmd Gate)"]
    Hook -->|"flock + fsync + os.replace"| State["state_io.py (Atomic JSON State)"]
    Hook -->|"Query active rules"| Rules["rubric_ledger.py (SSOT + local_only Isolation)"]
    MCP["mcp-decision-app (MCP Server + Inline HTML UI)"] -->|"CLI JSON Contract"| Backend["mock_decision_hub.py (Synthetic or Custom Backend)"]
    MCP -->|"tools/call & ui:// Resource"| Host["MCP Host (Claude / Cursor / Antigravity)"]
```

## Components

| Component | Path | Verified Behavior |
|---|---|---|
| Atomic State I/O | [`src/office/state_io.py`](src/office/state_io.py) | Serializes intra-process threads (`threading.Lock`) and multi-process writers (`fcntl.flock` + `fsync` + `os.replace`). Tested at 300/300 concurrent increments. |
| Deterministic Stop Hook | [`src/apps/goal_loop_hook.py`](src/apps/goal_loop_hook.py) | Runs each item's `verify_cmd` outside the file lock under a cumulative timeout budget, enforces `owner_conversation_id` scoping, and blocks exit until passing. |
| SSOT Rule Engine | [`src/apps/rubric_ledger.py`](src/apps/rubric_ledger.py) | Separates `normal` vs `local_only` rules, slices by domain/tag, and detects projection drift. |
| Interactive MCP Decision App | [`mcp-decision-app/`](mcp-decision-app/) | Stdio MCP server (`src/server.mjs`), single-file UI (`dist/app.html`), synthetic backend (`mock_decision_hub.py`), and E2E suite (`test_mcp.mjs`). |

## Documentation & Demo Seeds

| Resource | Path | Purpose |
|---|---|---|
| Live Web Demo | [GitHub Pages](https://ironchan-dev.github.io/agent-harness-kit/) | Zero-setup interactive Decision Hub UI with live `tools/call` JSON-RPC trace. |
| Architecture Deep Dive | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Public kit scope vs reference patterns, concurrency model, and trade-offs. |
| Demo & Verification Plan | [`docs/DEMO_PLAN.md`](docs/DEMO_PLAN.md) | Reproducible test guide and synthetic seed overview. |
| Synthetic Seeds | [`demo_seed/`](demo_seed/) | Zero-PII synthetic snapshots (`tasks_demo.json`, `metrics_demo.json`, `resume_atoms_demo.json`). |

## Quickstart & Verification

### 1. Connect to MCP Clients (Claude Desktop / Claude Code / Cursor / Antigravity)

Add the stdio MCP server to your client's `mcpServers` configuration:

```json
{
  "mcpServers": {
    "decision-hub": {
      "command": "node",
      "args": ["/path/to/agent-harness-kit/mcp-decision-app/src/server.mjs"]
    }
  }
}
```

By default, `src/server.mjs` uses `mcp-decision-app/mock_decision_hub.py` with 100% synthetic local state. To plug in your own backend implementing the CLI JSON contract, set `GEMSOON_DECISION_HUB_SCRIPT=/path/to/your_hub.py`.

### 2. Run Full Verification Suite

Requires Python 3.9+ and Node.js 20+:

```bash
cd mcp-decision-app
npm ci
npm run build
cd ..
./scripts/verify_all.sh
```

What `./scripts/verify_all.sh` verifies (5/5):
1. `state_io.py --self-test`: 200 thread increments + 100 spawned process increments (300/300 final count).
2. `goal_loop_hook.py --self-test`: `verify_cmd` exit-0 gating, session scoping, and dedup replay.
3. `rubric_ledger.py --self-test`: `local_only` isolation, cross-domain tag slicing, and drift guard.
4. `mock_decision_hub.py --self-test`: scan, resolve, dismiss, reopen, and error handling.
5. `node test_mcp.mjs`: CSP/HTML/`vm.Script` check on `dist/app.html`, `initialize`, `resources/read` (`text/html;profile=mcp-app`), `tools/list`, and E2E `tools/call` disk parity spawned from `/tmp`.

## License

[MIT](LICENSE)
