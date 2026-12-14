#!/usr/bin/env python3
"""
Gemsoon v2.2 Stop Hook — Ralph Autonomous Completion Loop (`apps/goal_loop_hook.py`).
- Enforces `office/active_goal.json` completion on normal turn stops (`NO_TOOL_CALL`, `error == ""`).
- Respects `owner_conversation_id` scoping so subagents / other sessions are never hijacked.
- Runs deterministic `verify_cmd` (default 15s timeout, per-item `timeout_sec` supported) and promotes exit-0 items.
- Verifies `morning_decisions.md` freshness (`goal_id` present OR `mtime >= goal.created_at`).
- Response-preserving deduplication across global + local hook registrations.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

GEMSOON_ROOT = Path(os.environ.get("GEMSOON_ROOT", str(Path(__file__).resolve().parent.parent)))
if str(GEMSOON_ROOT) not in sys.path:
    sys.path.insert(0, str(GEMSOON_ROOT))

from office.state_io import read_json_safe, update_json_atomic, write_json_atomic

MAX_CONTEXT_TOKENS = 200000
ANTI_ROT_THRESHOLD = 140000  # 70.0%
DEDUP_CACHE_LIMIT = 50
VERIFY_TIMEOUT_SEC = 15
TOTAL_VERIFY_BUDGET_SEC = 24.0  # Keep total Stop hook runtime safely within .agents/hooks.json 30s limit


def _dedup_file() -> Path:
    return Path(os.environ.get("GEMSOON_DEDUP_FILE", "/tmp/gemsoon_hook_dedup.json"))


def _goal_file() -> Path:
    return Path(os.environ.get("GEMSOON_GOAL_FILE", str(GEMSOON_ROOT / "office/active_goal.json")))


def _morning_decisions_file() -> Path:
    return Path(os.environ.get("GEMSOON_MORNING_DECISIONS", str(GEMSOON_ROOT / "office/morning_decisions.md")))


def _hud_settings_file() -> Path:
    return Path(os.environ.get("GEMSOON_HUD_SETTINGS_FILE", str(GEMSOON_ROOT / "office/hud_settings.json")))


def _load_hud_thresholds() -> Tuple[int, int]:
    """Return (auto_compact_threshold [100K..1M], anti_rot_threshold_70pct)."""
    data = read_json_safe(_hud_settings_file(), default={})
    if not isinstance(data, dict):
        data = {}
    try:
        raw_thresh = int(data.get("auto_compact_threshold") or MAX_CONTEXT_TOKENS)
    except (TypeError, ValueError):
        raw_thresh = MAX_CONTEXT_TOKENS
    auto_compact = max(100000, min(1000000, raw_thresh))
    anti_rot = int(round(auto_compact * 0.70))
    return auto_compact, anti_rot


def _is_child_subagent_session(transcript_path: Optional[Path]) -> bool:
    """True for child subagent / swarm worker transcripts; avoids false positives on minimal test mocks."""
    if not transcript_path:
        return False
    p = Path(transcript_path)
    if not p.exists():
        return False
    first_event_seen = False
    try:
        with p.open("r", encoding="utf-8", errors="ignore") as f:
            for i, line in enumerate(f):
                if i > 200:
                    break
                if not line.strip():
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                if not isinstance(obj, dict):
                    continue
                st_type = str(obj.get("type") or "")
                if not first_event_seen:
                    first_event_seen = True
                    if st_type == "SYSTEM_MESSAGE":
                        return True
                if st_type == "USER_INPUT":
                    content = str(obj.get("content") or "")
                    stripped = content.lstrip()
                    if stripped.startswith("[SWARM BOARD]"):
                        return True
                    if "<USER_REQUEST>" in content:
                        return False
                    if re.search(r"<subagent_reminder>|\bsubagent\b", content, re.I) or (
                        stripped.lower().startswith("you are a ") and len(stripped) > 20
                    ):
                        return True
                    return False
    except Exception:
        return False
    return False


def _lookup_cached_stop(cache_key: str) -> Optional[Dict[str, Any]]:
    data = read_json_safe(_dedup_file(), default={})
    if not isinstance(data, dict):
        return None
    for entry in data.get("stop_results") or []:
        if isinstance(entry, dict) and entry.get("key") == cache_key:
            res = entry.get("result")
            if isinstance(res, dict):
                return res
    return None


def _store_cached_stop(cache_key: str, result: Dict[str, Any]) -> None:
    def _mutate(data: Any) -> Dict[str, Any]:
        if not isinstance(data, dict):
            data = {}
        entries = [
            e for e in (data.get("stop_results") or [])
            if isinstance(e, dict) and e.get("key") != cache_key
        ]
        entries.append({"key": cache_key, "result": result})
        if len(entries) > DEDUP_CACHE_LIMIT:
            entries = entries[-DEDUP_CACHE_LIMIT:]
        data["stop_results"] = entries
        return data

    try:
        update_json_atomic(_dedup_file(), _mutate, default={"stop_results": []})
    except Exception:
        pass


def _resolve_transcript_path(payload: Dict[str, Any]) -> Optional[Path]:
    conv_id = str(payload.get("conversationId") or "unknown")
    t_path_str = str(payload.get("transcriptPath") or "")
    if t_path_str:
        p = Path(t_path_str)
        if p.exists():
            return p
    if conv_id and conv_id != "unknown":
        for base_name in ("antigravity", "antigravity-ide", "antigravity-cli"):
            alt = Path.home() / f".gemini/{base_name}/brain/{conv_id}/.system_generated/logs/transcript.jsonl"
            if alt.exists():
                return alt
    return None


def _estimate_context_tokens(t_path: Optional[Path]) -> int:
    if not t_path or not t_path.exists():
        return 0
    try:
        size = t_path.stat().st_size
    except OSError:
        return 0

    for tail_bytes in (131072, 524288):
        last_in = 0
        last_cache = 0
        found = False
        try:
            with t_path.open("rb") as f:
                if size > tail_bytes:
                    f.seek(size - tail_bytes)
                    f.readline()
                chunk = f.read().decode("utf-8", errors="ignore")
        except Exception:
            return 0

        for line in chunk.splitlines():
            if '"PLANNER_RESPONSE"' not in line and '"CHECKPOINT"' not in line:
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            st = obj.get("type")
            if st == "PLANNER_RESPONSE":
                inp = int(obj.get("input_tokens") or 0)
                cac = int(obj.get("cache_read_tokens") or 0)
                if inp > 0 or cac > 0:
                    last_in = inp
                    last_cache = cac
                    found = True
            elif st == "CHECKPOINT":
                out = int(obj.get("output_tokens") or 0)
                last_in = (out + 18500) if out > 0 else 18500
                last_cache = 0
                found = True

        if found or size <= tail_bytes:
            return last_in + last_cache
    return 0


def _parse_iso_epoch(iso_str: Optional[str]) -> Optional[float]:
    if not iso_str:
        return None
    try:
        dt = datetime.fromisoformat(str(iso_str).replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except Exception:
        return None


def _morning_decisions_ready(goal: Dict[str, Any]) -> bool:
    p = _morning_decisions_file()
    try:
        if not p.exists() or not p.is_file():
            return False
        content = p.read_text(encoding="utf-8", errors="ignore").strip()
        if not content:
            return False
        goal_id = str(goal.get("goal_id") or "").strip()
        if goal_id:
            return goal_id in content
        created_epoch = _parse_iso_epoch(goal.get("created_at"))
        if created_epoch is not None:
            return p.stat().st_mtime >= created_epoch
        return True
    except Exception:
        return False


def _run_verify_cmd(cmd: str, timeout_sec: float = VERIFY_TIMEOUT_SEC) -> bool:
    if not cmd or not cmd.strip():
        return False
    try:
        res = subprocess.run(
            cmd,
            shell=True,
            timeout=max(0.1, float(timeout_sec)),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            cwd=str(GEMSOON_ROOT) if GEMSOON_ROOT.exists() else None,
        )
        return res.returncode == 0
    except Exception:
        return False


def evaluate_stop(payload: Dict[str, Any]) -> Dict[str, Any]:
    conv_id = str(payload.get("conversationId") or "unknown")
    exec_num = int(payload.get("executionNum") or 0)
    term_reason = str(payload.get("terminationReason") or "")
    error_str = str(payload.get("error") or "")

    t_path = _resolve_transcript_path(payload)
    t_size = 0
    if t_path and t_path.exists():
        try:
            t_size = t_path.stat().st_size
        except OSError:
            t_size = 0

    cache_key = f"{conv_id}:{exec_num}:{t_size}"
    cached = _lookup_cached_stop(cache_key)
    if cached is not None:
        return cached

    if term_reason != "NO_TOOL_CALL" or error_str != "":
        res = {"decision": "allow"}
        _store_cached_stop(cache_key, res)
        return res

    if _is_child_subagent_session(t_path):
        res = {"decision": "allow"}
        _store_cached_stop(cache_key, res)
        return res

    goal_path = _goal_file()
    if not goal_path.exists():
        res = {"decision": "allow"}
        _store_cached_stop(cache_key, res)
        return res

    goal_snapshot = read_json_safe(goal_path, default=None)
    if not isinstance(goal_snapshot, dict) or goal_snapshot.get("status") != "active":
        res = {"decision": "allow"}
        _store_cached_stop(cache_key, res)
        return res

    # [v4.3] Split-Brain Guard: do not hijack goals owned by native run_workflow runner
    if str(goal_snapshot.get("runner_mode") or "").strip().lower() == "workflow":
        res = {"decision": "allow"}
        _store_cached_stop(cache_key, res)
        return res

    # [C-04] Session scoping: if owner_conversation_id is set, do not hijack other sessions/subagents
    owner_cid = str(goal_snapshot.get("owner_conversation_id") or "").strip()
    if owner_cid and owner_cid != conv_id:
        res = {"decision": "allow"}
        _store_cached_stop(cache_key, res)
        return res

    # Execute deterministic verify_cmd outside file lock, capped by TOTAL_VERIFY_BUDGET_SEC (< 30s Stop hook timeout)
    passed_ids = set()
    verify_deadline = time.monotonic() + float(TOTAL_VERIFY_BUDGET_SEC)
    for it in goal_snapshot.get("items") or []:
        if not isinstance(it, dict):
            continue
        if it.get("status") == "pending" and it.get("verify_cmd"):
            remaining = verify_deadline - time.monotonic()
            if remaining < 0.5:
                break
            req_timeout = max(1.0, float(it.get("timeout_sec") or VERIFY_TIMEOUT_SEC))
            if _run_verify_cmd(str(it["verify_cmd"]), timeout_sec=min(req_timeout, remaining)):
                if it.get("id"):
                    passed_ids.add(str(it["id"]))

    morning_ready = _morning_decisions_ready(goal_snapshot)
    ctx_tokens = _estimate_context_tokens(t_path)
    auto_compact_threshold, anti_rot_threshold = _load_hud_thresholds()
    decision_holder: List[Dict[str, Any]] = [{"decision": "allow"}]

    def _mutate_goal(goal: Any) -> Any:
        if not isinstance(goal, dict) or goal.get("status") != "active":
            return goal

        now_iso = datetime.now(timezone.utc).isoformat()
        items = goal.get("items") or []
        for it in items:
            if isinstance(it, dict) and str(it.get("id") or "") in passed_ids and it.get("status") == "pending":
                it["status"] = "passing"
                it["verified_at"] = now_iso

        pending_items = [it for it in items if isinstance(it, dict) and it.get("status") == "pending"]
        human_items = [it for it in items if isinstance(it, dict) and it.get("status") == "needs_human_judgment"]

        if len(pending_items) == 0 and (len(human_items) == 0 or morning_ready):
            goal["status"] = "completed"
            goal["completed_at"] = now_iso
            decision_holder[0] = {"decision": "allow"}
            return goal

        max_cont = int(goal.get("max_continuations", 8))
        cont = int(goal.get("continuation_count", 0))
        if cont >= max_cont:
            decision_holder[0] = {"decision": "allow"}
            return goal

        goal["continuation_count"] = cont + 1
        goal["last_continuation_at"] = now_iso

        rem_lines = []
        for it in pending_items:
            rem_lines.append(f"- [{it.get('id')}] {it.get('title')}")
        if len(pending_items) == 0 and human_items and not morning_ready:
            rem_lines.append(
                f"- 인간 판단 항목({len(human_items)}건) 요약을 `{_morning_decisions_file()}`에 "
                f"(현재 goal_id `{goal.get('goal_id')}` 포함하여) 최신 작성해야 종료할 수 있습니다."
            )

        ctx_note = ""
        if ctx_tokens >= anti_rot_threshold:
            pct = round((ctx_tokens / auto_compact_threshold) * 100, 1)
            ctx_note = (
                f"\n⚠️ 현재 컨텍스트가 {pct}% ({ctx_tokens:,}/{auto_compact_threshold:,}, >=70%)입니다. "
                "반드시 invoke_subagent로 새 컨텍스트 워커에 위임해 남은 항목을 완수하세요."
            )

        reason = (
            f"[GOAL_LOOP_CONTINUE ({cont + 1}/{max_cont})] 목표 `{goal.get('goal_id')}`에 미완료 항목이 남아 있습니다. "
            "중단하지 말고 아래 항목을 끝까지 완수·검증하세요:\n"
            + "\n".join(rem_lines)
            + ctx_note
        )
        decision_holder[0] = {"decision": "continue", "reason": reason}
        return goal

    update_json_atomic(goal_path, _mutate_goal)
    final_res = decision_holder[0]
    _store_cached_stop(cache_key, final_res)
    return final_res


def main() -> None:
    try:
        raw = sys.stdin.read()
        if not raw.strip():
            print(json.dumps({"decision": "allow"}))
            return
        payload = json.loads(raw)
        result = evaluate_stop(payload)
        print(json.dumps(result, ensure_ascii=False))
    except Exception:
        print(json.dumps({"decision": "allow"}))


def _self_test() -> int:
    global TOTAL_VERIFY_BUDGET_SEC
    with tempfile.TemporaryDirectory(prefix="gemsoon_goal_loop_test_") as tmpdir:
        tmp = Path(tmpdir)
        env_keys = ("GEMSOON_DEDUP_FILE", "GEMSOON_GOAL_FILE", "GEMSOON_MORNING_DECISIONS", "GEMSOON_HUD_SETTINGS_FILE")
        old_env = {k: os.environ.get(k) for k in env_keys}
        old_budget = TOTAL_VERIFY_BUDGET_SEC
        try:
            dedup_p = tmp / "dedup.json"
            goal_p = tmp / "active_goal.json"
            morning_p = tmp / "morning_decisions.md"
            hud_p = tmp / "hud_settings.json"
            os.environ["GEMSOON_DEDUP_FILE"] = str(dedup_p)
            os.environ["GEMSOON_GOAL_FILE"] = str(goal_p)
            os.environ["GEMSOON_MORNING_DECISIONS"] = str(morning_p)
            os.environ["GEMSOON_HUD_SETTINGS_FILE"] = str(hud_p)
            write_json_atomic(hud_p, {"auto_compact_threshold": 200000, "display_max_tokens": 400000})

            low_t = tmp / "low_t.jsonl"
            low_t.write_text(
                json.dumps({"type": "PLANNER_RESPONSE", "input_tokens": 10000, "cache_read_tokens": 20000}) + "\n",
                encoding="utf-8",
            )
            high_t = tmp / "high_t.jsonl"
            high_t.write_text(
                json.dumps({"type": "PLANNER_RESPONSE", "input_tokens": 10000, "cache_read_tokens": 140000}) + "\n",
                encoding="utf-8",
            )

            # 1) Item 1 auto-passes via verify_cmd='true', Item 2 remains pending -> decision=continue
            write_json_atomic(
                goal_p,
                {
                    "goal_id": "G-TEST-1",
                    "owner_conversation_id": "c-goal",
                    "created_at": "2026-11-28T03:00:00+09:00",
                    "status": "active",
                    "max_continuations": 8,
                    "continuation_count": 0,
                    "items": [
                        {"id": "I1", "title": "Auto pass", "status": "pending", "verify_cmd": "true", "timeout_sec": 5},
                        {"id": "I2", "title": "Still pending", "status": "pending", "verify_cmd": "false"},
                    ],
                },
            )
            r1 = evaluate_stop({
                "conversationId": "c-goal",
                "executionNum": 1,
                "terminationReason": "NO_TOOL_CALL",
                "error": "",
                "transcriptPath": str(low_t),
            })
            assert r1["decision"] == "continue", f"Expected continue, got {r1}"
            g1 = read_json_safe(goal_p)
            assert g1["items"][0]["status"] == "passing"
            assert g1["continuation_count"] == 1

            # 2) [C-02] Dedup same (conversationId, executionNum, t_size) MUST replay EXACT continue, NOT allow!
            r1_dup = evaluate_stop({
                "conversationId": "c-goal",
                "executionNum": 1,
                "terminationReason": "NO_TOOL_CALL",
                "error": "",
                "transcriptPath": str(low_t),
            })
            assert r1_dup == r1, f"Expected exact continue replay on duplicate Stop, got {r1_dup}"
            assert read_json_safe(goal_p)["continuation_count"] == 1, "Duplicate call must not increment continuation_count"

            # 3) [C-04] Different owner_conversation_id (subagent/other chat) -> allow without incrementing count
            r_other = evaluate_stop({
                "conversationId": "c-subagent-99",
                "executionNum": 1,
                "terminationReason": "NO_TOOL_CALL",
                "error": "",
                "transcriptPath": str(low_t),
            })
            assert r_other == {"decision": "allow"}
            assert read_json_safe(goal_p)["continuation_count"] == 1

            # 4) High context (>=70%) -> continue reason explicitly requires invoke_subagent
            r2 = evaluate_stop({
                "conversationId": "c-goal",
                "executionNum": 2,
                "terminationReason": "NO_TOOL_CALL",
                "error": "",
                "transcriptPath": str(high_t),
            })
            assert r2["decision"] == "continue" and "invoke_subagent" in r2.get("reason", "")

            # 5) [C-04] Stale morning_decisions.md (old mtime & no matching goal_id) must NOT allow completion!
            morning_p.write_text("# Old stale decisions from yesterday\n- old item\n", encoding="utf-8")
            old_ts = datetime(2026, 11, 27, 0, 0, tzinfo=timezone.utc).timestamp()
            os.utime(morning_p, (old_ts, old_ts))

            write_json_atomic(
                goal_p,
                {
                    "goal_id": "G-TEST-2",
                    "owner_conversation_id": "c-goal-done",
                    "created_at": "2026-11-28T03:00:00+09:00",
                    "status": "active",
                    "max_continuations": 8,
                    "continuation_count": 0,
                    "items": [
                        {"id": "I1", "title": "Done", "status": "passing"},
                        {"id": "I2", "title": "Human decision", "status": "needs_human_judgment"},
                    ],
                },
            )
            r_stale = evaluate_stop({
                "conversationId": "c-goal-done",
                "executionNum": 1,
                "terminationReason": "NO_TOOL_CALL",
                "error": "",
                "transcriptPath": str(low_t),
            })
            assert r_stale["decision"] == "continue", f"Stale morning_decisions.md should NOT allow stop: {r_stale}"

            # 5b) [P1-10] Fresh mtime WITHOUT matching goal_id must NOT bypass needs_human_judgment
            morning_p.write_text("# Fresh decisions for G-UNRELATED-99\n- other item\n", encoding="utf-8")
            r_fresh_nomatch = evaluate_stop({
                "conversationId": "c-goal-done",
                "executionNum": 10,
                "terminationReason": "NO_TOOL_CALL",
                "error": "",
                "transcriptPath": str(low_t),
            })
            assert r_fresh_nomatch["decision"] == "continue", (
                f"Bare mtime without goal_id should NOT allow stop: {r_fresh_nomatch}"
            )

            # Now write fresh morning_decisions.md containing goal_id -> allow & completed
            morning_p.write_text("# Morning Decisions for G-TEST-2\n- Choose option A or B.\n", encoding="utf-8")
            r_fresh = evaluate_stop({
                "conversationId": "c-goal-done",
                "executionNum": 2,
                "terminationReason": "NO_TOOL_CALL",
                "error": "",
                "transcriptPath": str(low_t),
            })
            assert r_fresh == {"decision": "allow"}, f"Expected allow with fresh morning_decisions: {r_fresh}"
            assert read_json_safe(goal_p)["status"] == "completed"

            # 6) [v4.3] Split-Brain Guard: active goal with runner_mode='workflow' -> allow without incrementing
            write_json_atomic(
                goal_p,
                {
                    "goal_id": "G-TEST-WF",
                    "owner_conversation_id": "c-goal",
                    "runner_mode": "workflow",
                    "status": "active",
                    "continuation_count": 0,
                    "items": [{"id": "W1", "title": "Workflow item", "status": "pending", "verify_cmd": "false"}],
                },
            )
            r_wf = evaluate_stop({
                "conversationId": "c-goal",
                "executionNum": 3,
                "terminationReason": "NO_TOOL_CALL",
                "error": "",
                "transcriptPath": str(low_t),
            })
            assert r_wf == {"decision": "allow"}, f"Expected allow for runner_mode=workflow, got {r_wf}"
            assert read_json_safe(goal_p)["continuation_count"] == 0

            # 7) [P1-10] Subagent transcript (SYSTEM_MESSAGE first) returns allow even if owner_conversation_id matches
            sub_t = tmp / "sub_t.jsonl"
            sub_t.write_text(
                json.dumps({"type": "SYSTEM_MESSAGE", "content": "You are a subagent."}) + "\n"
                + json.dumps({"type": "PLANNER_RESPONSE", "input_tokens": 5000, "cache_read_tokens": 5000}) + "\n",
                encoding="utf-8",
            )
            write_json_atomic(
                goal_p,
                {
                    "goal_id": "G-TEST-SUB",
                    "owner_conversation_id": "c-goal",
                    "status": "active",
                    "continuation_count": 0,
                    "items": [{"id": "S1", "title": "Pending", "status": "pending", "verify_cmd": "false"}],
                },
            )
            r_sub = evaluate_stop({
                "conversationId": "c-goal",
                "executionNum": 4,
                "terminationReason": "NO_TOOL_CALL",
                "error": "",
                "transcriptPath": str(sub_t),
            })
            assert r_sub == {"decision": "allow"}, f"Subagent Stop must allow: {r_sub}"
            assert read_json_safe(goal_p)["continuation_count"] == 0

            # 8) [P1-10 + P2-15] Dynamic hud_settings 500K threshold & output_tokens excluded from context formula
            out_heavy_t = tmp / "out_heavy_t.jsonl"
            out_heavy_t.write_text(
                json.dumps({"type": "USER_INPUT", "content": "<USER_REQUEST>\ntest\n</USER_REQUEST>"}) + "\n"
                + json.dumps({"type": "PLANNER_RESPONSE", "input_tokens": 10000, "cache_read_tokens": 125000, "output_tokens": 20000}) + "\n",
                encoding="utf-8",
            )
            assert _estimate_context_tokens(out_heavy_t) == 135000, f"Expected 135000, got {_estimate_context_tokens(out_heavy_t)}"
            write_json_atomic(hud_p, {"auto_compact_threshold": 200000, "display_max_tokens": 400000})
            write_json_atomic(
                goal_p,
                {
                    "goal_id": "G-TEST-DYN",
                    "owner_conversation_id": "c-dyn",
                    "status": "active",
                    "continuation_count": 0,
                    "items": [{"id": "D1", "title": "Pending", "status": "pending", "verify_cmd": "false"}],
                },
            )
            r_no_warn = evaluate_stop({
                "conversationId": "c-dyn",
                "executionNum": 1,
                "terminationReason": "NO_TOOL_CALL",
                "error": "",
                "transcriptPath": str(out_heavy_t),
            })
            assert r_no_warn["decision"] == "continue" and "invoke_subagent" not in r_no_warn.get("reason", ""), r_no_warn

            # With 500K threshold, 150K (high_t) is 30% (<70%) -> no invoke_subagent; 360K (72%) -> triggers invoke_subagent with /500,000
            write_json_atomic(hud_p, {"auto_compact_threshold": 500000, "display_max_tokens": 500000})
            r_500k_low = evaluate_stop({
                "conversationId": "c-dyn",
                "executionNum": 2,
                "terminationReason": "NO_TOOL_CALL",
                "error": "",
                "transcriptPath": str(high_t),
            })
            assert r_500k_low["decision"] == "continue" and "invoke_subagent" not in r_500k_low.get("reason", ""), r_500k_low

            t_360k = tmp / "t_360k.jsonl"
            t_360k.write_text(
                json.dumps({"type": "USER_INPUT", "content": "<USER_REQUEST>\nhigh\n</USER_REQUEST>"}) + "\n"
                + json.dumps({"type": "PLANNER_RESPONSE", "input_tokens": 10000, "cache_read_tokens": 350000}) + "\n",
                encoding="utf-8",
            )
            r_500k_high = evaluate_stop({
                "conversationId": "c-dyn",
                "executionNum": 3,
                "terminationReason": "NO_TOOL_CALL",
                "error": "",
                "transcriptPath": str(t_360k),
            })
            assert r_500k_high["decision"] == "continue" and "360,000/500,000" in r_500k_high.get("reason", ""), r_500k_high

            # 9) [P2-15] Total verify_cmd execution budget caps cumulative wait cleanly
            TOTAL_VERIFY_BUDGET_SEC = 1.2
            write_json_atomic(
                goal_p,
                {
                    "goal_id": "G-TEST-BUDGET",
                    "owner_conversation_id": "c-budget",
                    "status": "active",
                    "continuation_count": 0,
                    "items": [
                        {"id": "B1", "title": "Slow 1", "status": "pending", "verify_cmd": "sleep 3", "timeout_sec": 10},
                        {"id": "B2", "title": "Slow 2", "status": "pending", "verify_cmd": "sleep 3", "timeout_sec": 10},
                    ],
                },
            )
            t0 = time.monotonic()
            r_budget = evaluate_stop({
                "conversationId": "c-budget",
                "executionNum": 1,
                "terminationReason": "NO_TOOL_CALL",
                "error": "",
                "transcriptPath": str(low_t),
            })
            elapsed = time.monotonic() - t0
            assert r_budget["decision"] == "continue"
            assert elapsed < 2.5, f"Total verify budget exceeded cap: elapsed={elapsed:.2f}s"

            print("PASS goal_loop_hook --self-test: P1-10/P2-15, C-02 dedup replay, C-04 scoping, morning_decisions & v4.3 workflow guard passed")
            return 0
        finally:
            TOTAL_VERIFY_BUDGET_SEC = old_budget
            for k, v in old_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        sys.exit(_self_test())
    main()
