"""The stand-in recorder of the tests depends on nothing but the interpreter that runs them."""

import os

from recorder_process import RecorderProcess


def test_the_stand_in_macos_helper_does_not_need_the_python3_on_the_path(tmp_path, monkeypatch):
    # A Python installer was replacing that one while the tests ran, so the helper could not start.
    broken = tmp_path / "bin" / "python3"
    broken.parent.mkdir()
    broken.write_text("#!/bin/sh\nexit 1\n")
    broken.chmod(0o755)
    monkeypatch.setenv("PATH", os.pathsep.join([str(broken.parent), os.environ["PATH"]]))
    recorder = RecorderProcess("macos", tmp_path / "meeting.wav", helper_process=True)
    recorder.send("cancel")
    assert recorder.finish()[-1]["cancelled"] is True
