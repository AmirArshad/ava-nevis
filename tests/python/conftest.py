import os
from pathlib import Path
import sys

import pytest


ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / 'backend'

if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))


def pytest_collection_modifyitems(config, items):
    """The hosted jobs set ``AVANEVIS_OWN_RECORDER_ONLY``: each system runs the slow tests of its own recorder.

    The three systems together still run every recorder, each one where it ships. A local run has all three.
    """
    if os.environ.get("AVANEVIS_OWN_RECORDER_ONLY") != "1":
        return
    own = {"darwin": "macos", "win32": "windows"}.get(sys.platform, "linux")

    def is_foreign(item):
        params = getattr(item, "callspec", None) and item.callspec.params
        return hasattr(item.module, "RecorderProcess") and bool(params) and params.get("platform", own) != own

    foreign = [item for item in items if is_foreign(item)]
    if foreign:
        config.hook.pytest_deselected(items=foreign)
        items[:] = [item for item in items if not is_foreign(item)]


@pytest.hookimpl(optionalhook=True)  # Only pytest-xdist calls it.
def pytest_handlecrashitem(report):
    """A test process that died, as after the time limit of pytest.ini, ends the run now. Else the others finish their part first."""
    pytest.exit(report.longrepr, returncode=1)
