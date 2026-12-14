# Public Portfolio Demo and Verification Plan

This guide explains how to run the deterministic verification suite, inspect the synthetic demo seeds, and explore the interactive MCP Decision Hub demo without exposing any private workspace state.

## 1. Live Interactive Demo (GitHub Pages)

The static single-file web demo is published at `docs/index.html` and hosted via GitHub Pages. It runs entirely in the browser using synthetic state (`DEC-001` through `DEC-004`), supports light and dark themes, and logs simulated MCP `tools/call` JSON-RPC payloads (`decision_list`, `decision_resolve`, `decision_dismiss`, `decision_reopen`) alongside a verification snapshot from `demo_seed/metrics_demo.json`.

## 2. Local Verification Suite

### 2.1 Python Harness Self-Tests (Stdlib Only)

Run the four standalone Python self-tests from the repository root:

```bash
bash scripts/verify_all.sh
```

What this verifies:
1. `src/office/state_io.py --self-test`: Multi-thread and multi-process atomic JSON writes (`threading.Lock` + `fcntl.flock` + `fsync` + `os.replace`).
2. `src/apps/goal_loop_hook.py --self-test`: Deterministic `verify_cmd` exit-0 gating, session scoping, and deduplication.
3. `src/apps/rubric_ledger.py --self-test`: SSOT rule querying, `local_only` isolation, and projection drift detection.
4. `mcp-decision-app/mock_decision_hub.py --self-test`: Synthetic CLI contract (`--sync`, `--scan`, `--resolve`, `--dismiss`, `--reopen`).

### 2.2 MCP Decision App Integration Tests

Requires Node.js 20+ and Python 3.9+:

```bash
cd mcp-decision-app
npm ci
npm run build
npm test
```

What `npm test` verifies:
1. Single-file HTML/CSP integrity and `vm.Script` syntax check on `dist/app.html`.
2. MCP `initialize`, `resources/list`, `resources/read` (`text/html;profile=mcp-app`), and `tools/list` metadata checks.
3. End-to-end `tools/call` parity (`decision_cards`, `open_decision_hub`, `decision_list`, `decision_resolve`, `decision_dismiss`, and error handling) against `mock_decision_hub.py` in an isolated temporary workspace.

## 3. Synthetic Demo Seeds (`demo_seed/`)

All files in `demo_seed/` are 100% synthetic (`"mode": "DEMO_SEED_SYNTHETIC"`) and contain zero real user identifiers, tokens, or local machine paths:

1. `demo_seed/tasks_demo.json`: Synthetic multi-agent task ledger (`agent-orchestrator`, `agent-verifier`, `agent-exporter`).
2. `demo_seed/metrics_demo.json`: Synthetic C1-C6 drift audit and verification gate metrics.
3. `demo_seed/resume_atoms_demo.json`: Synthetic engineering outcome atoms structured around decision criteria, rejected alternatives, and measured results.

## 4. Security and Isolation Guarantees

1. No live databases, personal credentials, or local filesystem paths are included in the public repository.
2. `src/server.mjs` automatically falls back to `mock_decision_hub.py` when no private backend is present.
3. All CI checks run on `ubuntu-latest` with zero external secrets required.
