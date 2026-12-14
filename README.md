# Agent Harness Kit — Deterministic Verification Hooks & Interactive MCP Decision App

A lightweight, zero-dependency Python agent harness paired with an interactive MCP App (`@modelcontextprotocol/sdk` + `@modelcontextprotocol/ext-apps`) for human-in-the-loop decision routing, multi-process atomic state I/O, and deterministic stop-hook verification.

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
| **Atomic State I/O** | [`src/office/state_io.py`](src/office/state_io.py) | Multi-thread & multi-process safe JSON I/O (`threading.Lock` + `fcntl.flock` + `fsync` + `os.replace`). |
| **Deterministic Stop Hook** | [`src/apps/goal_loop_hook.py`](src/apps/goal_loop_hook.py) | Blocks premature turn termination until each goal item passes its deterministic `verify_cmd` exit-0 gate, with session scoping and deduplication. |
| **SSOT Rule Engine** | [`src/apps/rubric_ledger.py`](src/apps/rubric_ledger.py) | Structured rule ledger with `security_level` (`normal` vs `local_only`) isolation, cross-domain tag slicing, and drift detection. |
| **Interactive MCP Decision App** | [`mcp-decision-app/`](mcp-decision-app/) | Full MCP server (`src/server.mjs`), bundled single-file UI (`dist/app.html`), synthetic backend (`mock_decision_hub.py`), and end-to-end stdio integration tests (`test_mcp.mjs`). |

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

### 2. Run MCP App End-to-End Integration Tests

Requires Node.js >= 20 and Python 3.9+:

```bash
cd mcp-decision-app
npm install
npm test
```

What `npm test` verifies:
1. Single-file HTML/CSP integrity & `vm.Script` syntax check on `dist/app.html`.
2. MCP `initialize`, `resources/list`, `resources/read` (`text/html;profile=mcp-app`), and `tools/list` metadata/visibility checks.
3. End-to-end `tools/call` parity (`decision_cards`, `open_decision_hub`, `decision_list`, `decision_resolve`, `decision_dismiss`, and error handling) against `mock_decision_hub.py` in an isolated temporary workspace.

## License

[MIT](LICENSE)
