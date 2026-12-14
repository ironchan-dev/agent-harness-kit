#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export GEMSOON_ROOT="${ROOT_DIR}/src"
export PYTHONPATH="${ROOT_DIR}/src${PYTHONPATH:+:$PYTHONPATH}"

echo "[1/5] Testing atomic state I/O..."
python3 "${ROOT_DIR}/src/office/state_io.py" --self-test

echo "[2/5] Testing deterministic Stop hook..."
python3 "${ROOT_DIR}/src/apps/goal_loop_hook.py" --self-test

echo "[3/5] Testing SSOT rubric ledger..."
python3 "${ROOT_DIR}/src/apps/rubric_ledger.py" --self-test

echo "[4/5] Testing synthetic MCP mock backend..."
python3 "${ROOT_DIR}/mcp-decision-app/mock_decision_hub.py" --self-test

if [ -d "${ROOT_DIR}/mcp-decision-app/node_modules" ]; then
  echo "[5/5] Running MCP App stdio integration tests..."
  (cd "${ROOT_DIR}/mcp-decision-app" && node test_mcp.mjs)
else
  echo "[5/5] SKIPPED: mcp-decision-app/node_modules not installed. Run: cd mcp-decision-app && npm ci && npm run build && npm test"
fi

echo "ALL HARNESS VERIFICATION CHECKS PASSED"
