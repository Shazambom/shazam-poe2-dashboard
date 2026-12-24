"""Run pip-audit across manifests with per-run active acknowledgement of unpatched CVEs.

Policy (owner, 2026-12-23):
- Never permanently ignore a CVE in ops/audit.sh or repo config.
- A vulnerability with any published fix version ALWAYS fails (upgrade instead).
- A vulnerability with NO fix version yet may be bypassed ONLY when actively acknowledged on
  that exact invocation via `AUDIT_ACK_UNPATCHED=CVE-...[,CVE-...]`.
- Every run appends a JSON line to `ops/.audit-runs.log` (gitignored) so the next run can show
  what was previously acknowledged and when.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
PIP_AUDIT = ROOT / ".venv-lint" / "bin" / "pip-audit"
DEFAULT_LOG = ROOT / "ops" / ".audit-runs.log"


def parse_ack_ids(raw: str | None) -> list[str]:
    if not raw:
        return []
    out: list[str] = []
    for part in raw.replace(" ", ",").split(","):
        tok = part.strip()
        if tok and tok not in out:
            out.append(tok)
    return out


def parse_pip_audit_json(stdout: str) -> list[dict[str, Any]]:
    """Extract normalized vulnerability records from `pip-audit --format json` stdout."""
    data = json.loads(stdout)
    deps = data.get("dependencies")
    if not isinstance(deps, list):
        raise ValueError("pip-audit JSON missing 'dependencies' list")
    found: list[dict[str, Any]] = []
    for dep in deps:
        if not isinstance(dep, dict):
            continue
        pkg = str(dep.get("name") or "")
        ver = str(dep.get("version") or "")
        for v in dep.get("vulns") or ():
            if not isinstance(v, dict) or not v.get("id"):
                continue
            found.append(
                {
                    "package": pkg,
                    "version": ver,
                    "id": str(v["id"]),
                    "aliases": [str(a) for a in (v.get("aliases") or ()) if a],
                    "fix_versions": [
                        str(f) for f in (v.get("fix_versions") or ()) if f
                    ],
                }
            )
    return found


def evaluate_findings(
    findings_by_manifest: dict[str, list[dict[str, Any]]],
    ack_ids: list[str],
) -> dict[str, Any]:
    """Classify findings against per-run `ack_ids`.

    Returns `{ok, acked, unacked, fixed_available, stale_acks}` where `ok` is True iff every
    finding is unpatched AND matched by `ack_ids`, and no stale IDs were passed.
    """
    ack_set = set(ack_ids)
    matched_acks: set[str] = set()
    acked: list[dict[str, Any]] = []
    unacked: list[dict[str, Any]] = []
    fixed_available: list[dict[str, Any]] = []

    for manifest, vulns in findings_by_manifest.items():
        for v in vulns:
            rec = {"manifest": manifest, **v}
            ids = {v["id"], *v.get("aliases", ())}
            hit = ids & ack_set
            if v.get("fix_versions"):
                fixed_available.append(rec)
            elif hit:
                matched_acks.update(hit)
                acked.append(rec)
            else:
                unacked.append(rec)

    stale_acks = [a for a in ack_ids if a not in matched_acks]
    ok = not fixed_available and not unacked and not stale_acks
    return {
        "ok": ok,
        "acked": acked,
        "unacked": unacked,
        "fixed_available": fixed_available,
        "stale_acks": stale_acks,
    }


def last_acked_entry(log_path: Path) -> dict[str, Any] | None:
    """Return the most recent log entry that recorded acknowledged unpatched CVEs, or None."""
    if not log_path.exists():
        return None
    last: dict[str, Any] | None = None
    for line in log_path.read_text(encoding="utf-8").splitlines():
        raw = line.strip()
        if not raw:
            continue
        try:
            obj = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict) and obj.get("acked"):
            last = obj
    return last


def append_log(log_path: Path, entry: dict[str, Any]) -> None:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry, sort_keys=True) + "\n")


def _run_pip_audit(
    manifest: str, pip_audit_bin: Path = PIP_AUDIT
) -> list[dict[str, Any]]:
    proc = subprocess.run(
        [str(pip_audit_bin), "--strict", "--format", "json", "-r", manifest],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode not in (0, 1) or not proc.stdout.strip():
        detail = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
        raise RuntimeError(f"pip-audit failed on {manifest}: {detail}")
    return parse_pip_audit_json(proc.stdout)


def _fmt_vuln(v: dict[str, Any]) -> str:
    fixes = ", ".join(v.get("fix_versions") or ()) or "no fix version yet"
    return f"{v['manifest']}: {v['package']}=={v['version']} {v['id']} ({fixes})"


def _print_result(res: dict[str, Any], prev_ack: dict[str, Any] | None) -> None:
    for v in res["acked"]:
        print(f"  ACK (unpatched, this run only): {_fmt_vuln(v)}")
    for v in res["fixed_available"]:
        print(f"  FAIL (fix available, upgrade required): {_fmt_vuln(v)}")
    for v in res["unacked"]:
        print(f"  FAIL (unpatched, not acknowledged): {_fmt_vuln(v)}")
    if res["stale_acks"]:
        print(
            f"  FAIL (stale AUDIT_ACK_UNPATCHED id(s) not matching any unpatched vuln): "
            f"{', '.join(res['stale_acks'])}"
        )
    if res["unacked"]:
        if prev_ack:
            prev_ids = sorted({str(x.get("id", "")) for x in prev_ack.get("acked", [])})
            print(
                f"  previous ack in ops/.audit-runs.log: {prev_ack.get('ts')} "
                f"[{', '.join(prev_ids)}]"
            )
        needed = sorted({v["id"] for v in res["unacked"]})
        print(
            "  Unpatched CVEs are never ignored permanently. To bypass for THIS run only "
            f"after confirming no patch exists, re-run with: "
            f"AUDIT_ACK_UNPATCHED={','.join(needed)}"
        )


def main(
    manifests: list[str],
    *,
    ack_raw: str | None = None,
    log_path: Path = DEFAULT_LOG,
    runner: Any = None,
) -> int:
    ack_ids = parse_ack_ids(
        os.environ.get("AUDIT_ACK_UNPATCHED") if ack_raw is None else ack_raw
    )
    prev_ack = last_acked_entry(log_path)
    run_one = runner or _run_pip_audit
    findings_by_manifest: dict[str, list[dict[str, Any]]] = {}

    for manifest in manifests:
        print(f"== audit: {manifest}")
        try:
            vulns = run_one(manifest)
        except (RuntimeError, OSError, json.JSONDecodeError, ValueError) as exc:
            print(f"FATAL: {exc}", file=sys.stderr)
            append_log(
                log_path,
                {
                    "ts": datetime.now(UTC).isoformat(),
                    "status": "error",
                    "error": str(exc),
                    "manifests": manifests,
                    "ack_passed": ack_ids,
                },
            )
            return 1
        findings_by_manifest[manifest] = vulns
        if not vulns:
            print("No known vulnerabilities found")

    res = evaluate_findings(findings_by_manifest, ack_ids)
    status = (
        "acked" if (res["ok"] and res["acked"]) else ("pass" if res["ok"] else "fail")
    )
    append_log(
        log_path,
        {
            "ts": datetime.now(UTC).isoformat(),
            "status": status,
            "manifests": manifests,
            "ack_passed": ack_ids,
            "acked": [
                {k: v[k] for k in ("manifest", "package", "version", "id")}
                for v in res["acked"]
            ],
            "unacked": [
                {k: v[k] for k in ("manifest", "package", "version", "id")}
                for v in res["unacked"]
            ],
            "fixed_available": [
                {
                    k: v[k]
                    for k in ("manifest", "package", "version", "id", "fix_versions")
                }
                for v in res["fixed_available"]
            ],
            "stale_acks": res["stale_acks"],
        },
    )
    _print_result(res, prev_ack)
    return 0 if res["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
