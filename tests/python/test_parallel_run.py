"""A hung test under several processes. In one process, faulthandler alone ends the run and shows the test."""

import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

pytest.importorskip("xdist")

ROOT = Path(__file__).resolve().parents[2]


def test_a_hung_test_ends_the_parallel_run_at_once_and_is_named(tmp_path):
    shutil.copyfile(Path(__file__).with_name("conftest.py"), tmp_path / "conftest.py")
    (tmp_path / "test_hang.py").write_text(
        "import threading\n\ndef test_waits_for_ever():\n    threading.Event().wait()\n", encoding="utf-8")
    (tmp_path / "test_rest.py").write_text(
        "import time\nimport pytest\n\n@pytest.mark.parametrize('n', range(120))\ndef test_rest(n):\n    time.sleep(0.5)\n",
        encoding="utf-8")

    # Without confcutdir pytest also reads the folders above, and fails when another test removes its own folder there.
    result = subprocess.run(
        [sys.executable, "-m", "pytest", "-c", str(ROOT / "pytest.ini"), "--rootdir", str(tmp_path), "--confcutdir", str(tmp_path), "-p", "no:cacheprovider",
         "-o", "faulthandler_timeout=2", "-n", "2", "--dist", "worksteal", "--max-worker-restart=0", str(tmp_path)],
        cwd=tmp_path, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60,
    )

    output = result.stdout + result.stderr
    assert result.returncode == 1, output
    assert "crashed while running 'test_hang.py::test_waits_for_ever'" in output
    assert "in test_waits_for_ever" in output  # The stack.
    # The other process had 60 tests of half a second in its queue and must not go through them first.
    passed = re.search(r"(\d+) passed", output)
    assert passed is None or int(passed.group(1)) < 40, output
