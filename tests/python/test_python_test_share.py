"""The jobs that divide the Python tests between them leave no test file out."""

import re
import shutil
import subprocess
import sys

import pytest

from scripts import python_test_share as shares


def test_two_halves_hold_every_file_that_pytest_collects_exactly_once(tmp_path):
    # pytest itself chooses among files with the same names, each with one empty test, and with the same settings.
    names = [path.relative_to(shares.ROOT).as_posix() for path in (shares.ROOT / shares.TEST_DIR).rglob("*.py")]
    # A folder in the test folder counts too, and so does the other pattern of pytest.
    names += [f"{shares.TEST_DIR}/folder/{name}" for name in ("test_deeper.py", "deeper_test.py", "helper.py")]
    for name in names:
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_text("def test_one():\n    pass\n", encoding="utf-8")
    shutil.copy(shares.ROOT / "pytest.ini", tmp_path)
    collected = subprocess.run(
        [sys.executable, "-m", "pytest", "--collect-only", "-p", "no:cacheprovider", "-p", "no:xdist"],
        cwd=tmp_path, capture_output=True, text=True, encoding="utf-8", timeout=100,
    )
    assert collected.returncode == 0, collected.stdout + collected.stderr
    expected = re.findall(r"^(\S+\.py)::test_one$", collected.stdout, re.MULTILINE)
    assert len(expected) > 100

    files = shares.test_files(tmp_path)
    halves = [shares.share_of(files, number, 2) for number in (1, 2)]
    assert sorted(halves[0] + halves[1]) == sorted(expected)
    assert abs(len(halves[0]) - len(halves[1])) <= 1


@pytest.mark.parametrize(("number", "total"), [(0, 2), (3, 2), (2, 2)])
def test_a_share_without_files_is_an_error(number, total):
    with pytest.raises(SystemExit, match="no test files"):
        shares.share_of(["tests/python/test_a.py"], number, total)


def test_the_script_prints_one_file_per_line():
    script = shares.ROOT / "scripts" / "python_test_share.py"
    printed = subprocess.run([sys.executable, script, "2", "2"], capture_output=True, text=True, check=True, timeout=60)
    assert printed.stdout.split() == shares.share_of(shares.test_files(), 2, 2)
