#!/bin/bash
# Every offline lint step. No network, no product tests.
#
#   ./ops/lint.sh                 # the whole lint gate, as ops/run-tests.sh runs it
#   ./ops/lint.sh ruff pyright    # named steps only, for the fix loop
#
# Lint rules here are obeyed, not bypassed: there is no skip flag, no waiver file and no inline
# suppression (ops/lint/no-suppressions.mjs is the first step). One-time setup: ops/lint/setup.sh.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${ROOT}"

# The first three decide whether the rest can be trusted, so a full run stops if one of them fails:
# a suppression, a wrong tool version or a hole in coverage makes every later result meaningless.
FIRST=(suppressions toolchain guard)
REST=(self-tests ruff ruff-format pyright flake8-async vulture eslint oxlint stylelint tokens tsc knip
  html lockfiles shell shfmt docker actions yaml json installer markdown links typos editorconfig secrets)

detect_jobs() {
  local n=4
  if command -v sysctl > /dev/null 2>&1; then
    if ! n=$(sysctl -n hw.ncpu 2> /dev/null); then n=4; fi
  elif command -v nproc > /dev/null 2>&1; then
    if ! n=$(nproc 2> /dev/null); then n=4; fi
  fi
  if [[ ! "$n" =~ ^[0-9]+$ ]] || [ "$n" -lt 1 ]; then
    n=4
  elif [ "$n" -gt 8 ]; then
    n=8
  fi
  printf '%s\n' "$n"
}

failed=()

if [[ $# -gt 0 ]]; then
  for step in "$@"; do
    echo "== lint: ${step}"
    if ops/lint/step.sh "${step}"; then
      echo "   ok"
    else
      failed+=("${step}")
    fi
  done
else
  for step in "${FIRST[@]}"; do
    echo "== lint: ${step}"
    if ! ops/lint/step.sh "${step}"; then
      echo ""
      echo "✖ lint stopped at '${step}': fix it first, the later steps cannot be trusted until it passes."
      exit 1
    fi
  done

  WORK=$(mktemp -d)
  trap 'rm -rf "$WORK"' EXIT
  JOBS=$(detect_jobs)
  cat << 'EOF' > "${WORK}/worker.sh"
#!/bin/bash
set -euo pipefail
step="$1"
work="$2"
if ops/lint/step.sh "$step" > "$work/$step.log" 2>&1; then
  printf '0\n' > "$work/$step.rc"
else
  printf '%s\n' "$?" > "$work/$step.rc"
fi
EOF
  # Run every independent read-only lint step across CPU cores, buffering output per step so the
  # printed report preserves canonical order and never interleaves diagnostics.
  printf '%s\n' "${REST[@]}" | xargs -P "${JOBS}" -I {} bash "${WORK}/worker.sh" {} "${WORK}"

  for step in "${REST[@]}"; do
    echo "== lint: ${step}"
    if [ -s "${WORK}/${step}.log" ]; then
      cat "${WORK}/${step}.log"
    fi
    rc=$(cat "${WORK}/${step}.rc" 2> /dev/null || echo 1)
    if [ "${rc}" = "0" ]; then
      echo "   ok"
    else
      failed+=("${step}")
    fi
  done
fi

echo ""
if [[ ${#failed[@]} -gt 0 ]]; then
  echo "✖ lint failed: ${failed[*]}"
  echo "  Fix the code each step names. Do not disable a rule or add an exemption; ask the owner."
  exit 1
fi
echo "✓ lint passed"
