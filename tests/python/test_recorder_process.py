"""What a recorder answers from its own process, and that its stand-in needs only the interpreter."""

import os
import shutil

import pytest
from recorder_process import PLATFORMS, RecorderProcess


@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_discard_on_a_full_disk_leaves_nothing(tmp_path, platform):
    recorder = RecorderProcess(platform, tmp_path / "meeting.opus", discard="no room for the mark")
    recorder.wait_committed(0.5)
    recorder.send("cancel")
    answer = recorder.finish()[-1]
    assert (answer["success"], answer["cancelled"]) == (True, True)
    assert [path.name for path in tmp_path.iterdir() if path.name.startswith("meeting")] == []


@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_discard_that_leaves_audio_answers_with_one_sentence_and_saves_nothing(tmp_path, platform):
    recorder = RecorderProcess(platform, tmp_path / "meeting.opus", discard="file in use")
    recorder.wait_committed(0.5)
    recorder.send("cancel")
    answer = recorder.finish()[-1]
    assert (answer["success"], answer["code"], answer["message"]) == (
        False, "RECORDING_CANCEL_FAILED",
        'The recording could not be fully deleted. Delete "meeting.capture" '
        "from your recordings folder.")
    assert not {"audioPath", "outputPath"} & set(answer)
    assert [path.name for path in tmp_path.iterdir() if path.name.startswith("meeting")] == ["meeting.capture"]
    assert [path.name for path in recorder.capture.glob("*.part")] == ["mic_0000.pcm.part"]


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_recorder_makes_the_recordings_folder_when_it_is_missing(tmp_path, platform):
    """The app does not look at the folder before a start, because a disk that hangs would freeze it."""
    recorder = RecorderProcess(platform, tmp_path / "user data" / "recordings" / "meeting.wav")
    recorder.wait_committed(0.5)
    recorder.send("stop")
    saved = recorder.finish()[-1]
    assert saved["success"] is True
    assert (tmp_path / "user data" / "recordings" / "meeting.opus").is_file()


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


@pytest.mark.parametrize("unopenable, cause, message", [
    ("mic", "MIC_START_FAILED", "Recorder failed: Failed to open microphone stream (device 0): "),
    ("desktop", "DESKTOP_START_FAILED", "Recorder failed: Failed to open desktop audio stream (device 1): "),
])
def test_a_windows_start_that_cannot_open_a_source_names_the_cause(tmp_path, unopenable, cause, message):
    recorder = RecorderProcess("windows", tmp_path / "meeting.opus", unopenable=unopenable, wait_for="")
    errors = [item for item in recorder.finish() if item.get("type") == "error"]
    # The code and the message stay what they were: the cause is one field more.
    assert [(item["code"], item["cause"]) for item in errors] == [("RECORDER_FAILED", cause)]
    assert errors[0]["message"].startswith(message)
