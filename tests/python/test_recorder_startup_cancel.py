"""A cancel or a stop during start-up ends the recorder at once and leaves nothing behind."""

from __future__ import annotations

import os
import re
import time

import pytest

from recorder_process import RecorderProcess

pytestmark = pytest.mark.skipif(os.name == "nt", reason="select() needs POSIX pipes")


@pytest.mark.parametrize("command, extra", [
    ("cancel", []), ("stop", []), ("end-of-input", []), ("stop", ["--hold-capture"]),
], ids=["cancel-recording", "stop-recording", "end-of-input-recording", "stop-held"])
@pytest.mark.parametrize("platform", ["linux", "macos"])
def test_a_command_during_start_up_ends_it(tmp_path, platform, command, extra):
    # The microphone is open and the desktop source takes its time, as with a permission question.
    recorder = RecorderProcess(
        platform, tmp_path / "meeting.wav", *extra, wait_for="mic_stream_opened",
        desktop_delay=4.0, helper_process=True, helper_ready_delay=4.0)
    recorder.wait_until(lambda: recorder.capture.is_dir() and any(
        "Starting desktop" in line for line in list(recorder.stderr)))
    time.sleep(0.3)
    sent = time.monotonic()
    if command == "end-of-input":
        recorder.process.stdin.close()
    else:
        recorder.send(command)
    messages = recorder.finish()
    assert time.monotonic() - sent < 3
    assert messages[-1] == {"success": True, "cancelled": True} and recorder.process.returncode == 0
    assert not recorder.events("recording_started")
    assert not [item for item in messages if item.get("type") in ("error", "warning")]
    assert [path.name for path in tmp_path.iterdir() if path.suffix != ".lock"] == []
    if platform == "macos":
        helper = int(re.search(r"helper process started \(PID: (\d+)\)", "".join(recorder.stderr)).group(1))
        with pytest.raises(ProcessLookupError):
            os.kill(helper, 0)
