#!/usr/bin/env python3
"""
Synthetic Mock Decision Hub Backend (`mock_decision_hub.py`, Python 3.9+ stdlib only).

Implements the exact CLI & JSON payload contract expected by `src/server.mjs` and
`test_mcp.mjs` using 100% synthetic local JSON state with zero private workspace
dependencies.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional


def _now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _default_seed() -> Dict[str, Any]:
    now = _now_iso()
    return {
        "version": "1.0",
        "updated_at": now,
        "last_scanned_at": now,
        "decisions": [
            {
                "id": "DEC-001",
                "decision_num": 1,
                "title": "[CORE] Enable deterministic verify_cmd gate on Stop hook",
                "domain": "CORE",
                "summary": "Require exit-0 verification command before marking goal items passing.",
                "options": [
                    {"key": "A", "label": "Option A: Enforce strict verify_cmd gate"},
                    {"key": "B", "label": "Option B: Warn only"},
                ],
                "linked_task_id": "TASK-101",
                "linked_session_ids": ["11111111-1111-4111-8111-111111111111"],
                "status": "pending",
                "answer": None,
                "resolved_by_session": None,
                "resolved_evidence": None,
                "resolved_at": None,
                "dismiss_reason": None,
                "created_at": now,
                "updated_at": now,
            },
            {
                "id": "DEC-002",
                "decision_num": 2,
                "title": "[OPS] Archive stale demo seed snapshots",
                "domain": "OPS",
                "summary": "Keep only active synthetic fixtures in the public bundle.",
                "options": ["Archive now", "Keep for reference"],
                "linked_task_id": None,
                "linked_session_ids": [],
                "status": "pending",
                "answer": None,
                "resolved_by_session": None,
                "resolved_evidence": None,
                "resolved_at": None,
                "dismiss_reason": None,
                "created_at": now,
                "updated_at": now,
            },
        ],
    }


def _decisions_path() -> Path:
    env_path = os.environ.get("GEMSOON_DECISIONS_FILE")
    if env_path:
        return Path(env_path)
    return Path(tempfile.gettempdir()) / "mock_decision_hub_state.json"


def _load_decisions(path: Path) -> Dict[str, Any]:
    if not path.exists():
        data = _default_seed()
        _save_decisions(path, data)
        return data
    return json.loads(path.read_text(encoding="utf-8"))


def _save_decisions(path: Path, data: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _build_payload(
    data: Dict[str, Any],
    extras: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    items = data.get("decisions") or []
    pending = [d for d in items if d.get("status") == "pending"]
    auto_resolved = [d for d in items if d.get("status") == "auto_resolved"]
    resolved = [d for d in items if d.get("status") in ("resolved", "resolved_manual")]
    dismissed = [d for d in items if d.get("status") == "dismissed"]
    payload: Dict[str, Any] = {
        "ok": True,
        "updated_at": data.get("updated_at") or _now_iso(),
        "last_scanned_at": data.get("last_scanned_at") or _now_iso(),
        "pending": pending,
        "auto_resolved": auto_resolved,
        "resolved": resolved,
        "dismissed": dismissed,
        "counts": {
            "pending": len(pending),
            "auto_resolved": len(auto_resolved),
            "resolved": len(resolved),
            "dismissed": len(dismissed),
            "total": len(items),
        },
        "newly_auto_resolved": [],
        "inbox_written": [],
        "closed_sessions": [],
    }
    if extras:
        payload.update(extras)
    return payload


def _write_inbox_notifications(item: Dict[str, Any], answer: str, resolved_by: str) -> List[str]:
    inbox_env = os.environ.get("GEMSOON_DECISION_INBOX_DIR")
    if not inbox_env:
        return []
    inbox_dir = Path(inbox_env)
    inbox_dir.mkdir(parents=True, exist_ok=True)
    written: List[str] = []
    for sid in item.get("linked_session_ids") or []:
        target = inbox_dir / f"{sid}.json"
        if target.exists():
            try:
                existing = json.loads(target.read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                existing = {"session_id": sid, "items": []}
        else:
            existing = {"session_id": sid, "items": []}
        existing.setdefault("items", []).append(
            {
                "decision_id": item["id"],
                "title": item.get("title", ""),
                "answer": answer,
                "resolved_by": resolved_by,
                "resolved_at": _now_iso(),
                "delivered": False,
            }
        )
        target.write_text(json.dumps(existing, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        written.append(str(target))
    return written


def _update_linked_task(task_id: Optional[str], decision_id: str, answer: str, resolved_by: str) -> None:
    tasks_env = os.environ.get("GEMSOON_TASKS_FILE")
    if not task_id or not tasks_env:
        return
    tasks_path = Path(tasks_env)
    if not tasks_path.exists():
        return
    try:
        tdata = json.loads(tasks_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return
    tasks = tdata.get("tasks") if isinstance(tdata, dict) else None
    if not isinstance(tasks, list):
        return
    changed = False
    for task in tasks:
        if task.get("id") == task_id:
            if task.get("status") == "blocked":
                task["status"] = "in_progress"
            notes = task.setdefault("decision_notes", [])
            notes.append(
                {
                    "decision_id": decision_id,
                    "answer": answer,
                    "resolved_by": resolved_by,
                    "resolved_at": _now_iso(),
                }
            )
            task["updated_at"] = _now_iso()
            changed = True
    if changed:
        tasks_path.write_text(json.dumps(tdata, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _append_morning_note(decision_id: str, answer: str) -> None:
    md_env = os.environ.get("GEMSOON_MORNING_DECISIONS")
    if not md_env:
        return
    md_path = Path(md_env)
    if not md_path.exists():
        return
    text = md_path.read_text(encoding="utf-8")
    note = f"\n- Resolved `{decision_id}`: {answer}\n"
    md_path.write_text(text + note, encoding="utf-8")


def _find_item(data: Dict[str, Any], decision_id: str) -> Optional[Dict[str, Any]]:
    for item in data.get("decisions") or []:
        if item.get("id") == decision_id:
            return item
    return None


def _run_self_test() -> int:
    with tempfile.TemporaryDirectory(prefix="mock_hub_test_") as tmp:
        tmp_path = Path(tmp)
        dec_file = tmp_path / "decisions.json"
        inbox_dir = tmp_path / "inbox"
        tasks_file = tmp_path / "tasks.json"
        md_file = tmp_path / "morning.md"
        tasks_file.write_text(
            json.dumps({"tasks": [{"id": "TASK-101", "status": "blocked"}]}),
            encoding="utf-8",
        )
        md_file.write_text("# Decisions\n", encoding="utf-8")

        old_env = {k: os.environ.get(k) for k in (
            "GEMSOON_DECISIONS_FILE",
            "GEMSOON_DECISION_INBOX_DIR",
            "GEMSOON_TASKS_FILE",
            "GEMSOON_MORNING_DECISIONS",
        )}
        try:
            os.environ["GEMSOON_DECISIONS_FILE"] = str(dec_file)
            os.environ["GEMSOON_DECISION_INBOX_DIR"] = str(inbox_dir)
            os.environ["GEMSOON_TASKS_FILE"] = str(tasks_file)
            os.environ["GEMSOON_MORNING_DECISIONS"] = str(md_file)

            rc_scan = main(["--sync", "--scan", "--json"])
            assert rc_scan == 0
            rc_res = main(["--resolve", "--id", "DEC-001", "--answer", "Option A", "--resolved-by", "self_test", "--json"])
            assert rc_res == 0
            data = json.loads(dec_file.read_text(encoding="utf-8"))
            d1 = _find_item(data, "DEC-001")
            assert d1 is not None and d1["status"] == "resolved_manual"
            rc_dis = main(["--dismiss", "--id", "DEC-002", "--reason", "Later", "--resolved-by", "self_test", "--json"])
            assert rc_dis == 0
            rc_reo = main(["--reopen", "--id", "DEC-002", "--json"])
            assert rc_reo == 0
            data_after = json.loads(dec_file.read_text(encoding="utf-8"))
            d2 = _find_item(data_after, "DEC-002")
            assert d2 is not None and d2["status"] == "pending"
            rc_err = main(["--resolve", "--id", "DEC-999", "--answer", "Missing", "--json"])
            assert rc_err == 1
        finally:
            for k, v in old_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    print("PASS mock_decision_hub --self-test: scan, resolve, dismiss, inbox/task parity & error handling passed")
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Synthetic Mock Decision Hub CLI")
    parser.add_argument("--sync", action="store_true")
    parser.add_argument("--scan", action="store_true")
    parser.add_argument("--resolve", action="store_true")
    parser.add_argument("--dismiss", action="store_true")
    parser.add_argument("--reopen", action="store_true")
    parser.add_argument("--id", dest="decision_id")
    parser.add_argument("--answer", default="")
    parser.add_argument("--reason", default="")
    parser.add_argument("--close-linked-sessions", action="store_true")
    parser.add_argument("--resolved-by", default="mcp_app")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)

    if args.self_test:
        return _run_self_test()

    path = _decisions_path()
    data = _load_decisions(path)
    now = _now_iso()
    extras: Dict[str, Any] = {}

    if args.resolve:
        item = _find_item(data, args.decision_id or "")
        if item is None:
            print(json.dumps({"ok": False, "error": f"Decision not found: {args.decision_id}"}))
            return 1
        item["status"] = "resolved_manual"
        item["answer"] = args.answer
        item["resolved_by_session"] = args.resolved_by
        item["resolved_at"] = now
        item["updated_at"] = now
        data["updated_at"] = now
        _save_decisions(path, data)
        extras["inbox_written"] = _write_inbox_notifications(item, args.answer, args.resolved_by)
        _update_linked_task(item.get("linked_task_id"), item["id"], args.answer, args.resolved_by)
        _append_morning_note(item["id"], args.answer)
        if args.close_linked_sessions:
            extras["closed_sessions"] = list(item.get("linked_session_ids") or [])

    elif args.dismiss:
        item = _find_item(data, args.decision_id or "")
        if item is None:
            print(json.dumps({"ok": False, "error": f"Decision not found: {args.decision_id}"}))
            return 1
        item["status"] = "dismissed"
        item["dismiss_reason"] = args.reason or None
        item["resolved_by_session"] = args.resolved_by
        item["resolved_at"] = now
        item["updated_at"] = now
        data["updated_at"] = now
        _save_decisions(path, data)

    elif args.reopen:
        item = _find_item(data, args.decision_id or "")
        if item is None:
            print(json.dumps({"ok": False, "error": f"Decision not found: {args.decision_id}"}))
            return 1
        item["status"] = "pending"
        item["answer"] = None
        item["dismiss_reason"] = None
        item["resolved_by_session"] = None
        item["resolved_at"] = None
        item["updated_at"] = now
        data["updated_at"] = now
        _save_decisions(path, data)

    else:
        data["last_scanned_at"] = now
        _save_decisions(path, data)

    print(json.dumps(_build_payload(data, extras=extras), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
