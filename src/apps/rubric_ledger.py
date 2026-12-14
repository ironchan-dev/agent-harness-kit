#!/usr/bin/env python3
"""
Gemsoon Unified Master Rules Ledger Engine (`apps/rubric_ledger.py`)
- Single Source of Truth (SSOT): `${GEMSOON_ROOT}/office/rubrics/master_rules_ledger.json`
- Supports:
  1) Domain + multi-tag slicing with `status` & `security_level` (`local_only`) boundary enforcement
  2) Deterministic read-only Markdown projection sync to `office/rubrics/{core,career,scout,life}.md`
  3) Atomic rule upsert / deprecate + projection verification (`--verify`)
  4) Zero-dependency self-test (`--self-test`)
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
from datetime import datetime, timezone, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

BASE_DIR = Path(os.environ.get("GEMSOON_ROOT", str(Path(__file__).resolve().parent.parent)))
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from office.state_io import read_json_safe, write_json_atomic

KST = timezone(timedelta(hours=9))
RUBRICS_DIR = BASE_DIR / "office/rubrics"
DEFAULT_LEDGER_PATH = RUBRICS_DIR / "master_rules_ledger.json"


def load_ledger(ledger_path: Path = DEFAULT_LEDGER_PATH) -> Dict[str, Any]:
    data = read_json_safe(ledger_path, default=None)
    if not isinstance(data, dict) or not isinstance(data.get("rules"), list):
        raise ValueError(f"Invalid master rules ledger: {ledger_path}")
    return data


def query_rules(
    ledger: Dict[str, Any],
    domain: Optional[str] = None,
    tags: Optional[Sequence[str]] = None,
    match_all_tags: bool = False,
    include_local_only: bool = False,
    status: str = "active",
) -> List[Dict[str, Any]]:
    """Filter rules by primary_domain and/or tags while respecting status & security_level."""
    norm_domain = domain.strip().lower() if domain else None
    norm_tags = {t.strip().lower() for t in (tags or []) if t and t.strip()}

    matched: List[Dict[str, Any]] = []
    for r in ledger.get("rules", []):
        if not isinstance(r, dict):
            continue
        if status and status != "all" and str(r.get("status", "active")).lower() != status.lower():
            continue
        sec = str(r.get("security_level", "normal")).lower()
        if sec == "local_only" and not include_local_only:
            continue

        r_dom = str(r.get("primary_domain", "")).lower()
        r_tags = {str(t).strip().lower() for t in (r.get("tags") or []) if str(t).strip()}

        dom_ok = (norm_domain is None) or (r_dom == norm_domain) or (norm_domain in r_tags)
        if not norm_tags:
            tag_ok = True
        elif match_all_tags:
            tag_ok = norm_tags.issubset(r_tags)
        else:
            tag_ok = bool(norm_tags & r_tags)

        if norm_domain and norm_tags:
            # Domain + tag query: include if primary/cross domain matches AND tag matches
            if dom_ok and tag_ok:
                matched.append(r)
        elif norm_domain:
            if dom_ok:
                matched.append(r)
        elif norm_tags:
            if tag_ok:
                matched.append(r)
        else:
            matched.append(r)

    return matched


def render_prompt_slice(
    rules: Sequence[Dict[str, Any]],
    title: str = "Active Rules Slice",
) -> str:
    """Render compact Markdown slice suitable for session/subagent prompt injection."""
    lines = [f"### {title} ({len(rules)} rules)"]
    for r in rules:
        tags_str = " ".join(f"`#{t}`" for t in (r.get("tags") or []))
        sec_badge = " `[LOCAL-ONLY]`" if str(r.get("security_level")) == "local_only" else ""
        lines.append(
            f"- **[{r.get('id')}] {r.get('title')}** (`{r.get('primary_domain')}`{sec_badge}) {tags_str}"
        )
        for b in (r.get("body") or []):
            lines.append(f"  - {b}")
    return "\n".join(lines) + "\n"


def render_domain_projection(ledger: Dict[str, Any], domain: str) -> str:
    """Render deterministic read-only Markdown view for a primary domain."""
    dom_meta = (ledger.get("domains") or {}).get(domain) or {}
    icon = dom_meta.get("icon", "📌")
    title = dom_meta.get("title", f"{domain.upper()} 판단 기준서")
    level = dom_meta.get("autonomy_level", "L3_AUTO")
    note = dom_meta.get("autonomy_note", "")
    clean_runs = dom_meta.get("consecutive_clean_runs", 0)
    last_override = dom_meta.get("last_override")

    dom_rules = [
        r for r in ledger.get("rules", [])
        if isinstance(r, dict)
        and str(r.get("primary_domain", "")).lower() == domain.lower()
        and str(r.get("status", "active")).lower() == "active"
    ]

    override_str = f" | **최근 사용자 정정(`last_override`)**: `{last_override}`" if last_override else ""
    lines = [
        f"# {icon} [{domain.upper()}] {title} (`{domain}.md` · SSOT Projection)",
        f"> **Auto-generated view** from `office/rubrics/master_rules_ledger.json` (직접 편집 금지 — `apps/rubric_ledger.py`로 갱신)",
        f"- **현재 자율 등급**: `{level}` ({note})",
        f"- **연속 무지적 통과(`consecutive_clean_runs`)**: `{clean_runs}`{override_str}",
        "",
        "## 1. 컴파일된 절대 판단 규칙 (Compiled Hard Rules)",
    ]

    for idx, r in enumerate(dom_rules, start=1):
        tags_str = " ".join(f"`#{t}`" for t in (r.get("tags") or []))
        sec_badge = " `[LOCAL-ONLY]`" if str(r.get("security_level")) == "local_only" else ""
        pol_ref = f" · `{r.get('policy_ref')}`" if r.get("policy_ref") else ""
        lines.append(f"{idx}. **[{r.get('id')}] {r.get('title')}**{sec_badge}{pol_ref}")
        if tags_str:
            lines.append(f"   - 태그: {tags_str}")
        for b in (r.get("body") or []):
            lines.append(f"   - {b}")

    return "\n".join(lines) + "\n"


def sync_projections(
    ledger_path: Path = DEFAULT_LEDGER_PATH,
    out_dir: Optional[Path] = None,
) -> Dict[str, str]:
    """Regenerate `{domain}.md` projection files atomically from master_rules_ledger.json."""
    ledger = load_ledger(ledger_path)
    target_dir = out_dir or ledger_path.parent
    target_dir.mkdir(parents=True, exist_ok=True)
    written: Dict[str, str] = {}
    for domain in (ledger.get("domains") or {}).keys():
        content = render_domain_projection(ledger, domain)
        dest = target_dir / f"{domain}.md"
        tmp = target_dir / f".{domain}.md.tmp.{os.getpid()}"
        tmp.write_text(content, encoding="utf-8")
        os.replace(tmp, dest)
        written[domain] = str(dest)
    return written


def verify_ledger_and_projections(
    ledger_path: Path = DEFAULT_LEDGER_PATH,
    out_dir: Optional[Path] = None,
) -> List[str]:
    """Return list of errors (empty list == PASS)."""
    errors: List[str] = []
    try:
        ledger = load_ledger(ledger_path)
    except Exception as e:
        return [f"ledger load failed: {e}"]

    domains = ledger.get("domains") or {}
    rules = ledger.get("rules") or []
    if len(rules) < 10:
        errors.append(f"expected >=10 rules in ledger, got {len(rules)}")

    seen_ids = set()
    for r in rules:
        rid = r.get("id")
        if not rid or rid in seen_ids:
            errors.append(f"duplicate or missing rule id: {rid!r}")
        seen_ids.add(rid)
        if r.get("primary_domain") not in domains:
            errors.append(f"rule {rid} references unknown primary_domain {r.get('primary_domain')!r}")
        if not r.get("tags"):
            errors.append(f"rule {rid} has empty tags")
        if r.get("security_level") not in ("normal", "local_only"):
            errors.append(f"rule {rid} invalid security_level {r.get('security_level')!r}")
        if r.get("status") not in ("active", "superseded", "deprecated"):
            errors.append(f"rule {rid} invalid status {r.get('status')!r}")

    target_dir = out_dir or ledger_path.parent
    for domain in domains.keys():
        expected = render_domain_projection(ledger, domain)
        proj_path = target_dir / f"{domain}.md"
        if not proj_path.exists():
            errors.append(f"missing projection: {proj_path}")
        else:
            actual = proj_path.read_text(encoding="utf-8")
            if actual != expected:
                errors.append(f"projection out of sync: {proj_path.name} (run apps/rubric_ledger.py --sync-projections)")
    return errors


def upsert_rule(
    rule: Dict[str, Any],
    ledger_path: Path = DEFAULT_LEDGER_PATH,
    sync: bool = True,
) -> Dict[str, Any]:
    ledger = load_ledger(ledger_path)
    now_iso = datetime.now(KST).isoformat(timespec="seconds")
    rule = dict(rule)
    rule["updated_at"] = now_iso
    rule.setdefault("status", "active")
    rule.setdefault("security_level", "normal")

    rules = ledger.get("rules") or []
    replaced = False
    for i, existing in enumerate(rules):
        if existing.get("id") == rule.get("id"):
            rules[i] = rule
            replaced = True
            break
    if not replaced:
        rules.append(rule)
    ledger["rules"] = rules
    ledger["updated_at"] = now_iso
    write_json_atomic(ledger_path, ledger)
    if sync:
        sync_projections(ledger_path)
    return rule


def _self_test() -> int:
    with tempfile.TemporaryDirectory(prefix="gemsoon_rubric_ledger_test_") as tmpdir:
        tmp = Path(tmpdir)
        ledger = {
            "schema_version": "1.0",
            "domains": {
                "core": {"title": "CORE Rules"},
                "career": {"title": "CAREER Rules"},
                "scout": {"title": "SCOUT Rules"},
                "life": {"title": "LIFE Rules"},
            },
            "rules": [
                {
                    "id": "RULE-CORE-02",
                    "primary_domain": "core",
                    "tags": ["core", "quota"],
                    "security_level": "normal",
                    "status": "active",
                    "title": "Quota Conservation",
                    "body": ["Route heavy exploration to subagents."],
                },
                {
                    "id": "RULE-CORE-04",
                    "primary_domain": "core",
                    "tags": ["core", "quota"],
                    "security_level": "normal",
                    "status": "active",
                    "title": "Dual-Pool Threshold",
                    "body": ["Track quota before dispatching long jobs."],
                },
                {
                    "id": "RULE-CAREER-01",
                    "primary_domain": "career",
                    "tags": ["career"],
                    "security_level": "local_only",
                    "status": "active",
                    "title": "Confidential Target List",
                    "body": ["Never export local_only career rules."],
                },
                {
                    "id": "RULE-SCOUT-02",
                    "primary_domain": "scout",
                    "tags": ["scout", "career"],
                    "security_level": "normal",
                    "status": "active",
                    "title": "Public Job Market Signals",
                    "body": ["Aggregate public tech signals safely."],
                },
                {
                    "id": "RULE-LIFE-01",
                    "primary_domain": "life",
                    "tags": ["life"],
                    "security_level": "normal",
                    "status": "active",
                    "title": "Daily Routine Check",
                    "body": ["Keep routine notes structured."],
                },
                {
                    "id": "RULE-LIFE-02",
                    "primary_domain": "life",
                    "tags": ["life", "quota"],
                    "security_level": "normal",
                    "status": "active",
                    "title": "Low-Token Routine Sync",
                    "body": ["Prefer lightweight summaries."],
                },
                {
                    "id": "RULE-CORE-01",
                    "primary_domain": "core",
                    "tags": ["core"],
                    "security_level": "normal",
                    "status": "active",
                    "title": "Deterministic Gate",
                    "body": ["Run verify_cmd before completion."],
                },
                {
                    "id": "RULE-CORE-03",
                    "primary_domain": "core",
                    "tags": ["core"],
                    "security_level": "normal",
                    "status": "active",
                    "title": "Atomic State I/O",
                    "body": ["Use flock and os.replace for JSON writes."],
                },
                {
                    "id": "RULE-SCOUT-01",
                    "primary_domain": "scout",
                    "tags": ["scout"],
                    "security_level": "normal",
                    "status": "active",
                    "title": "Source Attribution",
                    "body": ["Record primary source URLs."],
                },
                {
                    "id": "RULE-SCOUT-03",
                    "primary_domain": "scout",
                    "tags": ["scout"],
                    "security_level": "normal",
                    "status": "active",
                    "title": "Deduplicated Feeds",
                    "body": ["Avoid duplicate items in digest."],
                },
            ],
        }
        tmp_ledger = tmp / "master_rules_ledger.json"
        write_json_atomic(tmp_ledger, ledger)

        # 1) Sync projections into temp dir and verify 0 errors
        written = sync_projections(tmp_ledger, out_dir=tmp)
        assert set(written.keys()) == {"core", "career", "scout", "life"}, f"Unexpected domains: {written.keys()}"
        errs = verify_ledger_and_projections(tmp_ledger, out_dir=tmp)
        assert not errs, f"Unexpected verify errors: {errs}"

        # 2) Privacy boundary: career local_only rules excluded when include_local_only=False
        career_pub = query_rules(ledger, domain="career", include_local_only=False)
        assert all(r["security_level"] != "local_only" for r in career_pub), "local_only leaked!"
        assert [r["id"] for r in career_pub] == ["RULE-SCOUT-02"], (
            f"Expected only cross-tagged normal rule RULE-SCOUT-02, got {[r['id'] for r in career_pub]}"
        )

        # 3) Local-only allowed -> returns career local_only rule + cross-tagged scout rule
        career_all = query_rules(ledger, domain="career", include_local_only=True)
        career_ids = {r["id"] for r in career_all}
        assert {"RULE-CAREER-01", "RULE-SCOUT-02"} == career_ids, career_ids

        # 4) Life slice must NOT include any career local_only rule
        life_slice = query_rules(ledger, domain="life", include_local_only=False)
        assert {r["id"] for r in life_slice} == {"RULE-LIFE-01", "RULE-LIFE-02"}

        # 5) Cross-domain tag query (quota) -> hits core + life
        quota_rules = query_rules(ledger, tags=["quota"], include_local_only=False)
        assert {"RULE-CORE-02", "RULE-CORE-04", "RULE-LIFE-02"}.issubset({r["id"] for r in quota_rules})

        # 6) Deprecation/superseded exclusion via upsert_rule
        upsert_rule(
            {
                "id": "RULE-TEST-OLD",
                "primary_domain": "life",
                "tags": ["life", "test"],
                "security_level": "normal",
                "status": "superseded",
                "title": "Old superseded rule",
                "body": ["Should not appear in active slice."],
            },
            ledger_path=tmp_ledger,
            sync=True,
        )
        reloaded = load_ledger(tmp_ledger)
        active_life = query_rules(reloaded, domain="life", status="active")
        assert "RULE-TEST-OLD" not in {r["id"] for r in active_life}
        assert "Old superseded rule" not in (tmp / "life.md").read_text(encoding="utf-8")

        # 7) Drift detection when a projection is manually tampered with
        (tmp / "core.md").write_text("# tampered\n", encoding="utf-8")
        drift_errs = verify_ledger_and_projections(tmp_ledger, out_dir=tmp)
        assert any("projection out of sync" in e for e in drift_errs), f"Expected drift error, got {drift_errs}"

        print("PASS rubric_ledger --self-test: SSOT projections, local_only isolation, cross-domain tag slicing, superseded filter & drift guard passed")
        return 0


def main() -> None:
    parser = argparse.ArgumentParser(description="Gemsoon Unified Master Rules Ledger CLI")
    parser.add_argument("--ledger", type=Path, default=DEFAULT_LEDGER_PATH)
    parser.add_argument("--sync-projections", action="store_true", help="Regenerate {domain}.md views from master ledger")
    parser.add_argument("--verify", action="store_true", help="Verify ledger schema and projection sync")
    parser.add_argument("--self-test", action="store_true", help="Run deterministic unit tests")
    parser.add_argument("--domain", type=str, default=None, help="Filter by domain (e.g. core, career, scout, life)")
    parser.add_argument("--tags", type=str, default=None, help="Comma-separated tags to filter")
    parser.add_argument("--all-tags", action="store_true", help="Require all specified tags to match")
    parser.add_argument("--include-local-only", action="store_true", help="Include security_level=local_only rules")
    parser.add_argument("--status", type=str, default="active", help="Rule status filter (active|superseded|all)")
    parser.add_argument("--format", choices=("markdown", "json"), default="markdown")
    args = parser.parse_args()

    if args.self_test:
        sys.exit(_self_test())

    if args.sync_projections:
        written = sync_projections(args.ledger)
        print(json.dumps({"status": "synced", "projections": written}, ensure_ascii=False))
        sys.exit(0)

    if args.verify:
        errs = verify_ledger_and_projections(args.ledger)
        if errs:
            print(json.dumps({"status": "FAIL", "errors": errs}, ensure_ascii=False), file=sys.stderr)
            sys.exit(1)
        ledger = load_ledger(args.ledger)
        active_cnt = sum(1 for r in ledger["rules"] if r.get("status") == "active")
        print(json.dumps({"status": "PASS", "active_rules": active_cnt, "domains": list(ledger["domains"].keys())}, ensure_ascii=False))
        sys.exit(0)

    ledger = load_ledger(args.ledger)
    tag_list = [t.strip() for t in args.tags.split(",")] if args.tags else None
    matched = query_rules(
        ledger,
        domain=args.domain,
        tags=tag_list,
        match_all_tags=args.all_tags,
        include_local_only=args.include_local_only,
        status=args.status,
    )
    if args.format == "json":
        print(json.dumps(matched, ensure_ascii=False, indent=2))
    else:
        label_parts = []
        if args.domain:
            label_parts.append(f"domain={args.domain}")
        if tag_list:
            label_parts.append(f"tags={','.join(tag_list)}")
        title = f"Master Rules Slice ({' | '.join(label_parts) or 'all'})"
        print(render_prompt_slice(matched, title=title))


if __name__ == "__main__":
    main()
