"""The command that finishes a cut-off delete between two disks, in a real process with a slow copy."""

from __future__ import annotations

import json
import subprocess
import sys

import pytest

from test_recently_deleted_library import BACKEND, ID, OTHER, folder, media  # noqa: F401 - ``folder`` is a fixture

# Two disks: a rename between the folders is refused, and each copy takes ``argv[2]`` seconds.
CHILD = """
import errno, os, sys, time
sys.path.insert(0, sys.argv[1])
from meetings import recently_deleted_io as files
pause = float(sys.argv[2])
rename, copy = os.rename, files.copy_file_durable
def refuse(first, second):
    if ('recently-deleted' in str(first)) != ('recently-deleted' in str(second)):
        raise OSError(errno.EXDEV, 'another disk')
    return rename(first, second)
def slow(first, second):
    time.sleep(pause)
    copy(first, second)
os.rename, files.copy_file_durable = refuse, slow
import meeting_manager
if sys.argv[-2] == 'delete':
    meeting_manager.MeetingManager._save_meetings_unlocked = lambda *_args: os._exit(9)
sys.argv = ['meeting_manager', *sys.argv[3:]]
from meetings import cli
cli.main(meeting_manager.MeetingManager, meeting_manager._UNSET)
"""


def run(folder, seconds, *args, limit=60):
    return subprocess.run(
        [sys.executable, "-c", CHILD, str(BACKEND), str(seconds), "--recordings-dir", str(folder), *args],
        capture_output=True, text=True, timeout=limit,
    )


def test_the_command_settles_what_a_scan_has_no_time_for(folder):
    before = media(folder)
    assert run(folder, 0, "delete", ID).returncode == 9
    assert f"meeting_{ID}.opus" not in media(folder)
    with pytest.raises(subprocess.TimeoutExpired):
        run(folder, 3, "scan", limit=1.5)
    assert f"meeting_{ID}.opus" not in media(folder), "the scan that was stopped has nothing done"

    settled = run(folder, 0.2, "settle-recently-deleted")
    assert settled.returncode == 0, settled.stderr
    assert json.loads(settled.stdout)["undoneDeletes"] == 1
    assert media(folder) == before

    scan = run(folder, 6, "scan", limit=5)
    assert scan.returncode == 0, scan.stderr
    listed = json.loads((folder / "meetings.json").read_text(encoding="utf-8"))
    assert sorted(row["id"] for row in listed) == [ID, OTHER]


def test_the_command_does_nothing_when_nothing_was_cut_off(folder):
    before = media(folder)
    settled = run(folder, 0, "settle-recently-deleted")
    assert set(json.loads(settled.stdout).values()) == {0}
    assert media(folder) == before
