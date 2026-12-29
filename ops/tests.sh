#!/bin/bash
# The product test suites: backend pytest, feedback bot pytest, frontend and desktop node tests,
# and the React lifecycle tests. ops/run-tests.sh runs this after the lint gate; it also runs on
# its own.
#
# Python: uses the repo's .venv-test if present (see docs/dev-notes.md → Testing), else $PY/python3.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [ -x ".venv-test/bin/python" ]; then PY="$ROOT/.venv-test/bin/python"; else PY="${PY:-python3}"; fi
"$PY" -c "import pytest" 2> /dev/null || {
  echo "FATAL: pytest not installed for $PY (see docs/dev-notes.md → Testing)"
  exit 1
}

PYTEST_PAR=()
if "$PY" -c "import xdist" 2> /dev/null; then
  # Leave headroom for the concurrent JS/bot suites so timing-sensitive tests never starve for CPU.
  PYTEST_PAR=(-n 4 --dist worksteal)
fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

run_suite() {
  local key="$1"
  shift
  if "$@" > "${WORK}/${key}.log" 2>&1; then
    printf '0\n' > "${WORK}/${key}.rc"
  else
    printf '%s\n' "$?" > "${WORK}/${key}.rc"
  fi
}

run_backend() {
  local tmp
  tmp=$(mktemp -d)
  if (cd backend && DATA_DIR="$tmp" MARKET_SEED='' "$PY" -m pytest tests "${PYTEST_PAR[@]}" -q -p no:cacheprovider); then
    rm -rf "$tmp"
    return 0
  else
    local rc=$?
    rm -rf "$tmp"
    return "$rc"
  fi
}

run_bot() {
  (cd ops/feedback-bot && "$PY" -m pytest tests -q -p no:cacheprovider)
}

run_frontend_node() {
  # a glob, not the folder: Node 22 rejects a bare directory
  node --test "frontend/test/*.test.mjs"
  node frontend/test/workspace-store.fuzzy.mjs
}

run_frontend_ui() {
  npm --prefix frontend run test:ui
}

run_desktop() {
  node --test "desktop/test/*.test.mjs"
}

KEYS=(backend bot frontend_node frontend_ui)
LABELS=(
  "backend: pytest"
  "feedback bot + opener: pytest"
  "frontend: node tests"
  "frontend: react lifecycle tests (vitest)"
)

run_suite backend run_backend &
run_suite bot run_bot &
run_suite frontend_node run_frontend_node &
run_suite frontend_ui run_frontend_ui &
if [ -d desktop/test ]; then
  KEYS+=(desktop)
  LABELS+=("desktop: node tests")
  run_suite desktop run_desktop &
fi
wait

failed=0
for i in "${!KEYS[@]}"; do
  key="${KEYS[$i]}"
  echo "== ${LABELS[$i]}"
  if [ -s "${WORK}/${key}.log" ]; then
    cat "${WORK}/${key}.log"
  fi
  rc=$(cat "${WORK}/${key}.rc" 2> /dev/null || echo 1)
  if [ "${rc}" != "0" ]; then
    failed=1
  fi
done

if [ "${failed}" != "0" ]; then
  exit 1
fi
echo "== all tests passed"
