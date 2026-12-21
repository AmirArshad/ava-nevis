#!/usr/bin/env python3
"""List the Python functions under backend/ with their own length.

Own lines are the lines from ``def`` to the last line of the function, minus the
lines of every function written directly inside it (methods and lambdas are
functions too; decorators are not counted). This is the same definition as
``listFunctions`` in scripts/lib/js-source.js.

Usage: python scripts/function_lengths.py [--over N] [--root DIR]
Prints a JSON list of {"name", "file", "line", "ownLines", "totalLines"}.
"""

from __future__ import annotations

import argparse
import ast
import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

ROOT = Path(__file__).resolve().parents[1]
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)


def list_functions(source: str, file: str = "source") -> List[Dict[str, Any]]:
    """Every function in ``source``, outer before inner, with its own length."""
    found: List[Dict[str, Any]] = []

    def visit(node: ast.AST, outer_nested: Optional[Set[int]], outer_name: str) -> None:
        nested = outer_nested
        name = outer_name
        if isinstance(node, FUNCTIONS):
            end = node.end_lineno or node.lineno
            lines = range(node.lineno, end + 1)
            if outer_nested is not None:
                outer_nested.update(lines)
            nested = set()
            name = getattr(node, "name", f"{outer_name}>(lambda)")
            entry = {"name": name, "file": file, "line": node.lineno, "totalLines": len(lines)}
            found.append(entry)
        for child in ast.iter_child_nodes(node):
            visit(child, nested, name)
        if isinstance(node, FUNCTIONS):
            entry["ownLines"] = entry["totalLines"] - len(nested or ())

    visit(ast.parse(source, file), None, "file")
    return found


def measure(root: Path = ROOT) -> List[Dict[str, Any]]:
    results: List[Dict[str, Any]] = []
    for path in sorted((root / "backend").rglob("*.py")):
        if "__pycache__" not in path.parts:
            results.extend(list_functions(path.read_text(encoding="utf-8"), path.relative_to(root).as_posix()))
    return results


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--over", type=int, default=250, help="only list functions with more own lines than this")
    parser.add_argument("--root", type=Path, default=ROOT)
    args = parser.parse_args()
    json.dump([item for item in measure(args.root) if item["ownLines"] > args.over], sys.stdout, indent=1)
    print()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
