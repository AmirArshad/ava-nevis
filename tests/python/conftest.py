from pathlib import Path
import sys

import pytest


ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / 'backend'

if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))


@pytest.hookimpl(optionalhook=True)  # Only pytest-xdist calls it.
def pytest_handlecrashitem(report):
    """A test process that died, as after the time limit of pytest.ini, ends the run now. Else the others finish their part first."""
    pytest.exit(report.longrepr, returncode=1)
