# Multi-Agent Autonomous Harness Architecture

This document describes the sanitized public architecture of the Agent Harness Kit. It focuses on deterministic lifecycle gates, multi-process atomic state I/O, SSOT policy isolation, and fail-closed public export.

## 0. Public Kit Scope vs Reference Full-System Patterns

| Layer | Status in This Repository | Location |
|---|---|---|
| Atomic State I/O (`fcntl.flock` + `fsync` + `os.replace`) | Included and tested | `src/office/state_io.py` |
| Deterministic Stop Hook (`verify_cmd` Gate) | Included and tested | `src/apps/goal_loop_hook.py` |
| SSOT Rule Ledger (`local_only` Isolation) | Included and tested | `src/apps/rubric_ledger.py` |
| Interactive MCP Decision Hub + Mock Backend | Included and tested | `mcp-decision-app/` |
| PreInvocation & PreToolUse Guards | Reference pattern (private host runtime) | Documented in Section 1 & 2.2 |
| Fail-Closed Public Export Scanner | Reference pattern (private release pipeline) | Documented in Section 1 & 3 |

## 1. End-to-End System Flowchart

```mermaid
flowchart TD
    U["User Request / Task Spec"] --> ORCH["Orchestrator Session (Planner)"]

    subgraph HOOKS["Lifecycle Hook Layer (Global + Local Deduplicated)"]
        PRE_INV["PreInvocation Hook: Context Budget & Checkpointing"]
        PRE_TOOL["PreToolUse Hook: Read-Only Boundary & Anti-Rot Shield"]
        STOP_HOOK["Stop Hook: Autonomous Goal Completion Loop"]
    end

    ORCH --> PRE_INV
    PRE_INV -->|"Context >= 55%: Auto Checkpoint"| CKPT["Checkpoint Snapshot Store"]
    PRE_INV -->|"Context >= 70%: Offload Directive"| ORCH

    ORCH --> PRE_TOOL
    PRE_TOOL -->|"Protected Path Mutation -> DENY"| BLOCKED["Blocked Action (Zero-Footprint)"]
    PRE_TOOL -->|"Context >= 70% Heavy Read/Write -> DENY"| RELAY["Subagent Relay Required"]
    PRE_TOOL -->|"Read-Only Git -> Inject --no-optional-locks"| EXEC["Tool / Subagent Execution"]
    PRE_TOOL -->|"ALLOW"| EXEC

    RELAY --> SUB["Fresh 0%-Context Subagent Workers (Single-Writer Tracks)"]
    EXEC --> SUB

    subgraph STATE["Atomic State I/O Layer (fcntl.flock + mkstemp + os.replace)"]
        SIO["state_io.py: read_json_safe / write_json_atomic / update_json_atomic"]
        GOAL["active_goal.json (Session-Scoped Goal Ledger)"]
        RULES["master_rules_ledger.json (SSOT Rules & Domain Projections)"]
        TASKS["tasks.json (Task & Agent Ledger)"]
    end

    SUB --> SIO
    SIO --> GOAL
    SIO --> RULES
    SIO --> TASKS

    ORCH --> STOP_HOOK
    STOP_HOOK -->|"Run Deterministic verify_cmd (exit 0 -> passing)"| GATE["Deterministic Verification Gate"]
    GATE -->|"Pending Items Remain -> decision: continue"| ORCH
    GATE -->|"All Passing -> decision: allow"| DONE["Verified Completion"]

    subgraph EXPORT["Public Portfolio Sanitization Pipeline (Fail-Closed)"]
        ALLOW["export_allowlist.json (Explicit File Allowlist)"]
        STAGE["Temp Staging + Root Path Normalization (${GEMSOON_ROOT})"]
        SCAN["PII & Secret Scanner (Regex + Keywords + Optional Local Denylist)"]
        PUB["Sanitized Public Bundle"]
        ABORT["Abort (Exit 1, Zero Partial Output)"]
    end

    DONE --> ALLOW
    ALLOW --> STAGE
    STAGE --> SCAN
    SCAN -->|"0 Findings"| PUB
    SCAN -->|">= 1 Finding (Masked Log)"| ABORT
```

## 2. Core Architectural Layers

### 2.1 Multi-Agent Harness and Single-Writer Parallelism

The orchestrator decomposes multi-module tasks into non-overlapping file-ownership tracks (Single-Writer per File). This prevents merge conflicts across concurrent subagent workers. When main-session context utilization crosses the 70% soft budget, heavy file reads and non-whitelisted writes are blocked in the root session and routed to fresh 0%-context subagents.

### 2.2 Lifecycle Hooks (PreInvocation, PreToolUse, Stop)

1. PreInvocation: Tracks token budgets, writes automatic checkpoints at 55% utilization, injects post-compaction recovery pointers once per compaction event, and activates quota conservation directives when needed.
2. PreToolUse: Enforces strict read-only boundaries on protected repositories (blocking mutating shell, file, and git commands while injecting `--no-optional-locks` on read-only git calls) and replays cached decisions across duplicate hook registrations.
3. Stop (`src/apps/goal_loop_hook.py`): Prevents premature turn termination while active goal items remain incomplete. It runs each item's `verify_cmd` outside the file lock, promotes exit-0 items to `passing`, and scopes enforcement strictly to `owner_conversation_id`.

### 2.3 Atomic State I/O and SSOT Projections

1. Concurrency Safety (`src/office/state_io.py`): Serializes intra-process threads with per-path `threading.Lock` and inter-process writers with `fcntl.flock(LOCK_EX)`. Payloads are written as UTF-8 JSON to an `fsync`-flushed `tempfile.mkstemp` before atomically swapping via `os.replace`.
2. Single Source of Truth (`src/apps/rubric_ledger.py`): Stores operational policies in a structured JSON ledger with `security_level` (`normal` vs `local_only`) isolation and deterministically projects read-only Markdown views with built-in drift detection.

### 2.4 Interactive MCP Decision Hub

The `mcp-decision-app/` package exposes an MCP stdio server (`src/server.mjs`) and a single-file inline UI (`dist/app.html`) built with `@modelcontextprotocol/sdk` and `@modelcontextprotocol/ext-apps`. When no external backend is present, it automatically falls back to `mock_decision_hub.py` using 100% synthetic local state.

## 3. Failure Modes and Design Trade-Offs

Building deterministic agent infrastructure surfaced three practical failure modes that shaped the current design:

1. Lock contention during `verify_cmd` execution: Early prototypes held `fcntl.flock` while running shell verification commands. A slow test suite blocked concurrent status readers and risked deadlocks when subagents wrote progress updates. Moving `verify_cmd` execution outside the lock and re-acquiring `update_json_atomic` only to record the exit status eliminated lock contention while preserving atomic state transitions.
2. Duplicate hook replay across nested invocations: Registering hooks both globally and per-workspace caused PreToolUse guards to fire twice for the same tool call. Adding a short-lived decision cache keyed by tool call signature ensures idempotent replay without double-blocking or redundant log noise.
3. Fail-closed export vs partial sanitization: Redacting PII inline inside a target directory risks leaving unredacted files behind if a process crashes mid-export. Staging allowlisted files in an isolated temporary directory, normalizing local paths to `${GEMSOON_ROOT}`, and aborting with exit code 1 on any single scanner match guarantees zero partial output on failure.
