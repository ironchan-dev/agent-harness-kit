# Agent Harness Kit: Deterministic Verification Hooks & Interactive MCP Decision App

[![CI](https://github.com/ironchan-dev/agent-harness-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/ironchan-dev/agent-harness-kit/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ironchan-dev/agent-harness-kit)](https://github.com/ironchan-dev/agent-harness-kit/releases)
[![Live Demo](https://img.shields.io/badge/demo-GitHub%20Pages-0284c7)](https://ironchan-dev.github.io/agent-harness-kit/)

A lightweight, zero-dependency Python agent harness paired with an interactive MCP App (`@modelcontextprotocol/sdk` + `@modelcontextprotocol/ext-apps`) for human-in-the-loop decision routing, multi-process atomic state I/O, and deterministic stop-hook verification.

Live Interactive Demo: https://ironchan-dev.github.io/agent-harness-kit/

## Architecture

```mermaid
flowchart LR
    Agent["Agent Turn / Subagent"] -->|"Pre/Stop Lifecycle"| Hook["goal_loop_hook.py (Deterministic verify_cmd Gate)"]
    Hook -->|"fcntl.flock + fsync mkstemp + os.replace"| State["state_io.py (Atomic JSON State)"]
    Hook -->|"Query active rules"| Rules["rubric_ledger.py (SSOT + local_only Isolation)"]
    MCP["mcp-decision-app (MCP Server + Inline HTML UI)"] -->|"CLI JSON Contract"| Backend["mock_decision_hub.py (Synthetic State Backend)"]
    MCP -->|"tools/call & ui:// Resource"| Host["MCP Host / IDE Client"]
```

## Components

| Component | Path | Purpose |
|---|---|---|
| Atomic State I/O | [`src/office/state_io.py`](src/office/state_io.py) | Multi-thread & multi-process safe JSON I/O (`threading.Lock` + `fcntl.flock` + `fsync` + `os.replace`). |
| Deterministic Stop Hook | [`src/apps/goal_loop_hook.py`](src/apps/goal_loop_hook.py) | Blocks premature turn termination until each goal item passes its deterministic `verify_cmd` exit-0 gate, with session scoping and deduplication. |
| SSOT Rule Engine | [`src/apps/rubric_ledger.py`](src/apps/rubric_ledger.py) | Structured rule ledger with `security_level` (`normal` vs `local_only`) isolation, cross-domain tag slicing, and drift detection. |
| Interactive MCP Decision App | [`mcp-decision-app/`](mcp-decision-app/) | Full MCP server (`src/server.mjs`), bundled single-file UI (`dist/app.html`), synthetic backend (`mock_decision_hub.py`), and end-to-end stdio integration tests (`test_mcp.mjs`). |

## Documentation & Demo Seeds

| Resource | Path | Purpose |
|---|---|---|
| Architecture Deep Dive | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Lifecycle hook layers, atomic state I/O, failure modes, and trade-offs. |
| Demo & Verification Plan | [`docs/DEMO_PLAN.md`](docs/DEMO_PLAN.md) | Reproducible test guide and synthetic seed overview. |
| Interactive Web Demo | [`docs/index.html`](docs/index.html) | Browser-based MCP Decision Hub & JSON-RPC trace simulator. |
| Synthetic Seeds | [`demo_seed/`](demo_seed/) | Zero-PII synthetic snapshots (`tasks_demo.json`, `metrics_demo.json`, `resume_atoms_demo.json`). |

## Quickstart & Verification

### 1. Connect to MCP Clients (Grok Build / Claude / Cursor / Antigravity)

Add the stdio MCP server to your client's MCP configuration (`mcpServers`):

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

When `decision_hub.py` is not present in the parent directory, `src/server.mjs` automatically falls back to `mcp-decision-app/mock_decision_hub.py` using 100% synthetic local state.

### 2. Run Python Harness Self-Tests (Stdlib Only)

```bash
bash scripts/verify_all.sh
```

### 3. Run MCP App End-to-End Integration Tests

Requires Node.js >= 20 and Python 3.9+:

```bash
cd mcp-decision-app
npm ci
npm test
```

What `npm test` verifies:
1. Single-file HTML/CSP integrity & `vm.Script` syntax check on `dist/app.html`.
2. MCP `initialize`, `resources/list`, `resources/read` (`text/html;profile=mcp-app`), and `tools/list` metadata/visibility checks.
3. End-to-end `tools/call` parity (`decision_cards`, `open_decision_hub`, `decision_list`, `decision_resolve`, `decision_dismiss`, and error handling) against `mock_decision_hub.py` in an isolated temporary workspace.

## License

[MIT](LICENSE)
