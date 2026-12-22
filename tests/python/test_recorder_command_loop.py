"""The stdin command loop of each platform recorder, driven through its real main()."""

from __future__ import annotations

import importlib
import signal
import sys
import threading
import time
from types import SimpleNamespace
from unittest import mock

import pytest

# windows_recorder imports pyaudiowpatch at module load; stub it for cross-platform CI.
sys.modules.setdefault("pyaudiowpatch", mock.MagicMock(paInt16=8, paContinue=0, paComplete=1))

PLATFORMS = {
    "windows": ("AudioRecorder", ["--mic", "0", "--loopback", "1"]),
    "linux": ("LinuxAudioRecorder", ["--mic", "pulse-source:a", "--loopback", "none"]),
    "macos": ("MacOSAudioRecorder", ["--mic", "0", "--loopback", "1"]),
}
TIMEOUT_S = 3.0


class _FakeRecorder:
    recording_failure = None
    recording_duration = 1.0
    desktop_diagnostics = {}
    transcription_selection = None
    mic_level = desktop_level = 0.0

    def __init__(self, calls, output, started):
        self.calls, self.output, self.started = calls, output, started
        self.deadline = time.monotonic() + TIMEOUT_S

    def _running(self):
        if time.monotonic() < self.deadline:
            return True
        self.calls.append("no command arrived")
        return False

    def start_recording(self):
        self.started.set()
        return True

    def set_source_muted(self, source, muted):
        self.calls.append((source, muted))
        if (source, muted) == ("mic", False):
            raise RuntimeError("mute failed")

    def stop_recording(self):
        self.calls.append("stop")

    def cancel_recording(self):
        self.calls.append("cancel")

    def is_recording(self):
        return self._running()

    def get_audio_levels(self):
        return 0.0, 0.0

    def check_microphone_data(self):
        return None

    end_if_desktop_stream_stopped = check_microphone_data

    def get_async_capture_error(self):
        return None

    def _has_async_recording_error(self):
        return False

    def _consume_desktop_helper_failure(self):
        return None

    def _resolve_recoverable_output_path(self):
        return self.output

    def _get_mute_controller(self):
        source = SimpleNamespace(is_muted=lambda: False)
        return SimpleNamespace(mic=source, desktop=source)

    def cleanup(self):
        return None


class _FakeWindowsRecorder(_FakeRecorder):
    is_recording = property(_FakeRecorder._running)


def _run_main(monkeypatch, tmp_path, platform, stdin, *, before_create=lambda: None, started=None):
    module = importlib.import_module(f"backend.audio.{platform}_recorder")
    class_name, device_args = PLATFORMS[platform]
    calls, results = [], []
    output = str(tmp_path / "meeting.opus")
    fake = _FakeWindowsRecorder if platform == "windows" else _FakeRecorder

    def create(**_kwargs):
        before_create()
        return fake(calls, output, started or threading.Event())

    monkeypatch.setattr(module, class_name, create)
    monkeypatch.setattr(module, "log_recorder_ffmpeg_path", lambda: None)
    monkeypatch.setattr(module, "_send_json_message", results.append)
    if platform == "macos":
        monkeypatch.setattr(module, "sd", SimpleNamespace(query_devices=lambda: []))
    monkeypatch.setattr(signal, "signal", lambda *_args: None)
    monkeypatch.setattr(sys, "stdin", stdin)
    monkeypatch.setattr(
        sys, "argv", [f"{platform}_recorder", *device_args, "--capture-mode", "mic-only", "--output", output]
    )
    try:
        module.main()
    except SystemExit as exc:
        assert exc.code == 0
    return calls, results


@pytest.mark.parametrize("platform", PLATFORMS)
@pytest.mark.parametrize(
    ("lines", "expected"),
    [(["stop\n"], "stop"), (["cancel\n"], "cancel"), ([], "stop"), (["stopgap\n", "cancel\n", "stop\n"], "cancel")],
    ids=["stop", "cancel", "end-of-input", "first-command-wins"],
)
def test_terminal_commands_end_the_capture(monkeypatch, tmp_path, platform, lines, expected):
    calls, results = _run_main(monkeypatch, tmp_path, platform, iter(lines))
    assert calls == [expected]
    assert ({"success": True, "cancelled": True} in results) is (expected == "cancel")


@pytest.mark.parametrize("platform", PLATFORMS)
def test_mute_commands_reach_the_recorder_and_a_failed_one_does_not_end_the_loop(
    monkeypatch, tmp_path, platform, capsys
):
    started = threading.Event()

    def stdin():
        assert started.wait(TIMEOUT_S)
        yield from ("mute_mic\n", "unmute_mic\n", "mute_desktop\n", "cancel\n")

    calls, _results = _run_main(monkeypatch, tmp_path, platform, stdin(), started=started)
    assert calls == [("mic", True), ("mic", False), ("desktop", True), "cancel"]
    assert "Failed to update mute state: mute failed" in capsys.readouterr().err


@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_broken_stdin_stops_the_capture(monkeypatch, tmp_path, platform, capsys):
    def stdin():
        raise OSError("pipe broke")
        yield

    calls, _results = _run_main(monkeypatch, tmp_path, platform, stdin())
    assert calls == ["stop"]
    # Windows stays silent here; the other two say why they stop.
    assert ("Error in command listener: pipe broke" in capsys.readouterr().err) is (platform != "windows")


def test_windows_command_loop_sees_a_recorder_that_is_created_late(monkeypatch, tmp_path):
    """The Windows listener starts before the recorder exists."""
    first_line_handled, started = threading.Event(), threading.Event()

    def stdin():
        yield "mute_mic\n"
        first_line_handled.set()
        assert started.wait(TIMEOUT_S)
        yield "mute_desktop\n"
        yield "stop\n"

    calls, _results = _run_main(
        monkeypatch, tmp_path, "windows", stdin(),
        before_create=lambda: first_line_handled.wait(TIMEOUT_S), started=started,
    )
    assert calls == [("desktop", True), "stop"]
