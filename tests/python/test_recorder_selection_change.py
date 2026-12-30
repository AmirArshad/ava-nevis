"""The language that is changed while a recording runs: each platform's real main() with a real capture manifest."""

from __future__ import annotations

import importlib
import json
import threading
import uuid

import numpy as np
import pytest
import test_recorder_command_loop as loop

from audio.capture_manifest import CaptureManifestCoordinator
from audio.capture_recovery import HANDOFF_SUFFIX, list_interrupted_captures, list_recovery_handoffs, recorder_handoff_hook
from audio.recorder_cli import change_transcription_selection
from audio.track_spool import TrackSpool

EVENT = "transcription_selection_changed"


def _request(language, **extra):
    return {
        "schemaVersion": 1, "attemptId": str(uuid.uuid4()), "engine": "tinyasr", "modelId": f"tinyasr-{language}",
        "language": language, "variant": f"{language}-Bokmål, beam 1", "artifactRevision": "a" * 40, **extra,
    }


FIRST, SECOND, THIRD = _request("fa"), _request("ja"), _request("el")


def _line(request):
    return f"set_transcription_selection {json.dumps(request)}\n"


def _capture(tmp_path, **options):
    """A capture that holds a second of audio, so that a recovery finds it."""
    manifest = CaptureManifestCoordinator.create(
        tmp_path / "recording_1.wav", 1, "2026-12-30T12:00:00Z", transcription_selection=FIRST, **options)
    manifest.add_track("mic", 48000, 1, "<f4")
    spool = TrackSpool(manifest, manifest.session_dir, "mic", 48000, 1, "<f4")
    assert spool.append(np.full(48000, 0.1, dtype="<f4").tobytes())
    spool.close()
    return manifest


def _run(monkeypatch, tmp_path, platform, lines):
    """Runs main() with a capture on disk. Returns the calls, what main was told and the capture as a crash leaves it."""
    started = threading.Event()
    manifest = _capture(tmp_path)
    for fake in (loop._FakeRecorder, loop._FakeWindowsRecorder):
        monkeypatch.setattr(fake, "_capture_manifest", manifest, raising=False)
        monkeypatch.setattr(fake, "transcription_selection", FIRST)

    if platform == "windows":
        # Its save sets the name of the finished file here.
        module = importlib.import_module("backend.audio.windows_recorder")
        monkeypatch.setattr(module, "_final_output_path", str(tmp_path / "meeting.opus"))

    def stdin():
        assert started.wait(loop.TIMEOUT_S)
        yield from lines

    try:
        calls, results = loop._run_main(monkeypatch, tmp_path, platform, stdin(), started=started)
    finally:
        manifest.close()
    return calls, results


@pytest.mark.parametrize("platform", loop.PLATFORMS)
def test_a_change_just_before_stop_is_in_the_result_and_in_the_capture(monkeypatch, tmp_path, platform):
    calls, results = _run(monkeypatch, tmp_path, platform, [_line(SECOND), _line(THIRD), "stop\n"])
    assert calls == ["stop"]
    assert [item["saved"] for item in results if item.get("event") == EVENT] == [True, True]
    results = [item for item in results if "transcriptionSelection" in item]
    assert [item["transcriptionSelection"] for item in results] == [THIRD]
    # The app and the recorder may be gone now: the recovery reads the capture.
    [found] = list_interrupted_captures(tmp_path)
    assert found["transcriptionSelection"] == THIRD


def test_a_change_that_cannot_be_written_keeps_the_choice_before_it_everywhere(monkeypatch, tmp_path):
    write = CaptureManifestCoordinator._write_atomic_unlocked

    def full_disk(self):
        if self._data.get("transcriptionSelection") == SECOND:
            raise OSError(28, "No space left on device")
        write(self)

    monkeypatch.setattr(CaptureManifestCoordinator, "_write_atomic_unlocked", full_disk)
    calls, results = _run(monkeypatch, tmp_path, "linux", [_line(SECOND), "mute_mic\n", "stop\n"])
    assert calls == [("mic", True), "stop"], "the recording goes on"
    assert [item["saved"] for item in results if item.get("event") == EVENT] == [False]
    assert [item["transcriptionSelection"] for item in results if "transcriptionSelection" in item] == [FIRST]
    [found] = list_interrupted_captures(tmp_path)
    assert found["transcriptionSelection"] == FIRST


@pytest.mark.parametrize("line", [
    "set_transcription_selection\n", "set_transcription_selection {\n", "set_transcription_selection null\n",
    _line({**SECOND, "engine": "other"}), "set_transcription_selection_now {}\n",
])
def test_a_line_that_holds_no_request_changes_nothing(monkeypatch, tmp_path, line):
    calls, results = _run(monkeypatch, tmp_path, "linux", [line, "stop\n"])
    assert calls == ["stop"]
    assert not any(item.get("saved") for item in results)
    assert list_interrupted_captures(tmp_path)[0]["transcriptionSelection"] == FIRST


def test_an_audio_only_capture_stays_audio_only_and_its_handoff_names_the_new_language(tmp_path):
    recorder = loop._FakeRecorder([], "", threading.Event())
    manifest = _capture(tmp_path, audio_only=True)
    recorder._capture_manifest, recorder.audio_only = manifest, True
    change_transcription_selection(recorder, json.dumps(SECOND), lambda _message: None)
    manifest.close()
    [found] = list_interrupted_captures(tmp_path)
    assert found["audioOnly"] is True and "transcriptionSelection" not in found
    audio = tmp_path / "recording_1.opus"
    audio.write_bytes(b"x")
    recorder_handoff_hook(recorder)(str(audio), 1.0)
    handoff = json.loads((tmp_path / f"recording_1{HANDOFF_SUFFIX}").read_text(encoding="utf-8"))
    assert (handoff["audioOnly"], handoff["transcriptionSelection"]) == (True, SECOND)
    assert list_recovery_handoffs(tmp_path) == []
