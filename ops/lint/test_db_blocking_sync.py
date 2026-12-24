"""Ensure every blocking public function in backend/app/db.py is listed in flake8-async."""

from __future__ import annotations

import ast
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DB_PY = ROOT / "backend" / "app" / "db.py"
PYTHON_STEPS = ROOT / "ops" / "lint" / "python-steps.sh"

# Direct SQLite / blocking DB primitives inside backend/app/db.py.
DIRECT_BLOCKING = {"_conn", "connect", "tx", "q", "kv_get", "kv_set", "kv_update"}


def _calls_in(node: ast.AST) -> set[str]:
    names: set[str] = set()
    for sub in ast.walk(node):
        if isinstance(sub, ast.Call):
            fn = sub.func
            if isinstance(fn, ast.Name):
                names.add(fn.id)
            elif isinstance(fn, ast.Attribute):
                names.add(fn.attr)
    return names


def _public_blocking_db_functions(src: str) -> tuple[set[str], set[str]]:
    tree = ast.parse(src)
    defs = {n.name: _calls_in(n) for n in tree.body if isinstance(n, ast.FunctionDef)}
    blocking = set(DIRECT_BLOCKING)
    changed = True
    while changed:
        changed = False
        for name, callees in defs.items():
            if name not in blocking and (callees & blocking):
                blocking.add(name)
                changed = True
    public_all = {n for n in defs if not n.startswith("_")}
    public_blocking = {n for n in public_all if n in blocking}
    return public_all, public_blocking


def _listed_db_functions(script: str) -> set[str]:
    return set(re.findall(r"db\.([a-zA-Z0-9_]+)->", script))


def test_every_blocking_db_function_is_registered_in_flake8_async() -> None:
    public_all, public_blocking = _public_blocking_db_functions(
        DB_PY.read_text(encoding="utf-8")
    )
    listed = _listed_db_functions(PYTHON_STEPS.read_text(encoding="utf-8"))

    missing = sorted(public_blocking - listed)
    assert not missing, (
        f"Blocking db.py function(s) missing from ops/lint/python-steps.sh "
        f"async200-blocking-calls: {missing}"
    )

    stale = sorted(listed - public_all)
    assert not stale, (
        f"Removed db.py function(s) still listed in ops/lint/python-steps.sh "
        f"async200-blocking-calls: {stale}"
    )
