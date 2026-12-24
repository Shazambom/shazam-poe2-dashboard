"""Tests for ops/lint/audit_check.py (per-run unpatched CVE ack + audit run log)."""

from __future__ import annotations

import json
from pathlib import Path

import audit_check


def _vuln(
    vid: str = "CVE-2026-137940",
    fix_versions: list[str] | None = None,
    aliases: list[str] | None = None,
) -> dict:
    return {
        "package": "pillow",
        "version": "13.0.0",
        "id": vid,
        "aliases": aliases or [],
        "fix_versions": fix_versions or [],
    }


def test_unpatched_vuln_fails_without_ack_and_prints_previous_ack(
    tmp_path: Path, capsys
) -> None:
    log = tmp_path / ".audit-runs.log"
    # First run with active ack succeeds and records the log entry
    rc1 = audit_check.main(
        ["req.txt"],
        ack_raw="CVE-2026-137940",
        log_path=log,
        runner=lambda _m: [_vuln()],
    )
    assert rc1 == 0
    assert "ACK (unpatched, this run only)" in capsys.readouterr().out

    # Second run WITHOUT ack must fail and show the previous ack from the log
    rc2 = audit_check.main(
        ["req.txt"],
        ack_raw="",
        log_path=log,
        runner=lambda _m: [_vuln()],
    )
    assert rc2 == 1
    out2 = capsys.readouterr().out
    assert "FAIL (unpatched, not acknowledged)" in out2
    assert "previous ack in ops/.audit-runs.log" in out2
    assert "AUDIT_ACK_UNPATCHED=CVE-2026-137940" in out2

    lines = [json.loads(x) for x in log.read_text(encoding="utf-8").splitlines()]
    assert [x["status"] for x in lines] == ["acked", "fail"]


def test_ack_is_refused_the_moment_a_fix_version_is_published(tmp_path: Path) -> None:
    log = tmp_path / ".audit-runs.log"
    rc = audit_check.main(
        ["req.txt"],
        ack_raw="CVE-2026-137940",
        log_path=log,
        runner=lambda _m: [_vuln(fix_versions=["13.0.1"])],
    )
    assert rc == 1
    entry = json.loads(log.read_text(encoding="utf-8").splitlines()[-1])
    assert entry["status"] == "fail"
    assert entry["fixed_available"][0]["fix_versions"] == ["13.0.1"]


def test_stale_ack_id_fails(tmp_path: Path) -> None:
    log = tmp_path / ".audit-runs.log"
    rc = audit_check.main(
        ["req.txt"],
        ack_raw="CVE-2099-000001",
        log_path=log,
        runner=lambda _m: [],
    )
    assert rc == 1
    entry = json.loads(log.read_text(encoding="utf-8").splitlines()[-1])
    assert entry["stale_acks"] == ["CVE-2099-000001"]


def test_clean_audit_passes_and_logs(tmp_path: Path) -> None:
    log = tmp_path / ".audit-runs.log"
    rc = audit_check.main(
        ["a.txt", "b.txt"],
        ack_raw="",
        log_path=log,
        runner=lambda _m: [],
    )
    assert rc == 0
    entry = json.loads(log.read_text(encoding="utf-8").splitlines()[-1])
    assert entry["status"] == "pass"
    assert entry["manifests"] == ["a.txt", "b.txt"]


def test_parse_pip_audit_json_extracts_vulns() -> None:
    payload = json.dumps(
        {
            "dependencies": [
                {
                    "name": "pillow",
                    "version": "13.0.0",
                    "vulns": [
                        {
                            "id": "CVE-2026-137940",
                            "fix_versions": [],
                            "aliases": ["GHSA-rr9w-vmjp-9cg9"],
                        }
                    ],
                }
            ]
        }
    )
    parsed = audit_check.parse_pip_audit_json(payload)
    assert parsed == [
        {
            "package": "pillow",
            "version": "13.0.0",
            "id": "CVE-2026-137940",
            "aliases": ["GHSA-rr9w-vmjp-9cg9"],
            "fix_versions": [],
        }
    ]
