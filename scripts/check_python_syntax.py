#!/usr/bin/env python3
"""Recursively syntax-check every .py file under backend/ (via compileall), scripts/ and build/.

A new package needs no list. build/resources is made by the build and left out.
"""

from __future__ import annotations

import compileall
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BACKEND_ROOT = ROOT / "backend"

REQUIRED_RELATIVE_DIRS = (
    "backend/audio",
    "backend/transcription",
    "backend/meetings",
    "backend/summaries",
    "backend/diarization",
    "backend/common",
)


def tool_syntax_errors() -> list[str]:
    """The developer tools are only compiled in memory: no bytecode is left beside them."""
    problems = []
    for folder in ("scripts", "build"):
        for current, folders, names in os.walk(ROOT / folder):
            folders[:] = [name for name in folders if Path(current, name) != ROOT / "build" / "resources"]
            for path in (Path(current, name) for name in names if name.endswith(".py")):
                try:
                    compile(path.read_bytes(), str(path), "exec", dont_inherit=True)
                except (SyntaxError, ValueError) as error:
                    problems.append(f"{path.relative_to(ROOT).as_posix()}: {error}")
    return problems


def main() -> int:
    if not BACKEND_ROOT.is_dir():
        print(f"Python syntax check expected directory missing: backend", file=sys.stderr)
        return 1

    for relative_dir in REQUIRED_RELATIVE_DIRS:
        absolute_dir = ROOT / relative_dir
        if not absolute_dir.is_dir():
            print(
                f"Python syntax check expected directory missing: {relative_dir}",
                file=sys.stderr,
            )
            return 1

    # quiet=1: only show errors; force=True: recompile even if .pyc looks fresh
    ok = compileall.compile_dir(
        str(BACKEND_ROOT),
        quiet=1,
        force=True,
        workers=0,
    )
    if not ok:
        print(f"python -m compileall failed for {BACKEND_ROOT.relative_to(ROOT)}", file=sys.stderr)
        return 1

    problems = tool_syntax_errors()
    if problems:
        print("\n".join(problems), file=sys.stderr)
        return 1

    print("Checked Python syntax under backend/, scripts/ and build/ (recursive)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
