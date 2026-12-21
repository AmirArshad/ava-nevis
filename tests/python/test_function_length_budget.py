"""No Python function under backend/ has over 250 lines of its own.

Functions over the limit today are recorded by name in tests/js/budgets/*.json
(``pythonFunctions``) with their own lengths, and a recorded length only goes down.
"""

import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LIMIT = 250
LOWER_COMMAND = "node scripts/update-source-budgets.js"

_spec = importlib.util.spec_from_file_location("function_lengths", ROOT / "scripts" / "function_lengths.py")
function_lengths = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(function_lengths)


def _recorded():
    joined = {}
    for path in sorted((ROOT / "tests" / "js" / "budgets").glob("*.json")):
        for name, lengths in json.loads(path.read_text(encoding="utf-8")).get("pythonFunctions", {}).items():
            assert name not in joined, f"{name} is listed in two budget files"
            joined[name] = sorted(lengths, reverse=True)
    return joined


def _compare(functions, recorded):
    measured = {}
    for item in functions:
        if item["ownLines"] > LIMIT:
            measured.setdefault(item["name"], []).append(item["ownLines"])
    problems = []
    for name in sorted(measured.keys() | recorded.keys()):
        now = sorted(measured.get(name, []), reverse=True)
        old = sorted(recorded.get(name, []), reverse=True)
        if len(now) > len(old) or any(length > limit for length, limit in zip(now, old)):
            problems.append(f"{name} has own lengths {now}, recorded {old}, limit {LIMIT}. Split it.")
        elif now != old:
            problems.append(f"{name} has own lengths {now} but {old} is recorded. Run: {LOWER_COMMAND}")
    return problems


def test_no_backend_function_is_over_its_length():
    problems = _compare(function_lengths.measure(ROOT), _recorded())
    assert not problems, "\n".join(problems)


def test_own_lines_leave_out_nested_functions():
    source = "\n".join([
        "class Runner:",
        "    @staticmethod",
        "    def main(",  # main 1
        "        value,",
        "    ):",
        "        async def inner():",  # inner 1
        "            return value",
        "",
        "        key = lambda item: (",  # lambda 1
        "            item)",
        "        return inner, key",  # main 4
    ])
    lengths = {item["name"]: item["ownLines"] for item in function_lengths.list_functions(source)}
    assert lengths == {"main": 5, "inner": 2, "main>(lambda)": 2}


def test_a_recorded_length_fails_in_both_directions():
    def item(name, own_lines):
        return {"name": name, "ownLines": own_lines}

    assert _compare([item("main", 300), item("main", 260)], {"main": [300, 260]}) == []
    assert _compare([item("main", 250)], {}) == []
    assert "Split it" in _compare([item("main", 251)], {})[0]
    assert "Split it" in _compare([item("main", 301)], {"main": [300]})[0]
    assert LOWER_COMMAND in _compare([item("main", 299)], {"main": [300]})[0]
    assert LOWER_COMMAND in _compare([], {"main": [300]})[0]
