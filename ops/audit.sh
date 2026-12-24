#!/bin/bash
# Known-vulnerability audits of every dependency set. Needs the network, so it is not part of
# ops/lint.sh; ops/run-tests.sh runs it, and a failed lookup fails the gate.
#
# Never ignore a CVE permanently (owner, 2026-12-23). When an upstream vulnerability has no fix
# version yet, ops/lint/audit_check.py requires actively acknowledging it per run via
# AUDIT_ACK_UNPATCHED=CVE-... and records every run in ops/.audit-runs.log (gitignored).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${ROOT}"

.venv-test/bin/python ops/lint/audit_check.py \
  backend/requirements.txt \
  backend/requirements-sidecar.txt \
  ops/feedback-bot/requirements-bot.txt \
  ops/feedback-bot/requirements-opener.txt \
  ops/lint/requirements.txt \
  ops/lint/requirements-test.txt

for package in frontend desktop ops/lint; do
  echo "== audit: ${package}/package-lock.json"
  npm --prefix "${package}" audit --package-lock-only --audit-level=low
done

echo "== audits passed"
