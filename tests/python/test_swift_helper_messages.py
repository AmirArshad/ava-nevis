"""What the recorder makes of the macOS helper's messages, with a script as the helper."""

import os
import subprocess
import time
from types import SimpleNamespace

import pytest

from backend.audio.swift_audio_capture import SwiftAudioCapture

pytestmark = pytest.mark.skipif(os.name == "nt", reason="the stand-in helper is a script and needs POSIX pipes")


@pytest.fixture
def started(tmp_path):
    """Starts a helper that reports ready, prints the given lines on stderr and waits for stop."""
    captures = []

    def start(*lines):
        messages = tmp_path / "messages"
        messages.write_bytes(b"\n".join([b'{"type":"ready"}', *lines]) + b"\n")
        helper = tmp_path / "helper"
        helper.write_text(f"#!/bin/sh\ncat '{messages}' >&2\nread line\n")
        helper.chmod(0o755)
        capture = SwiftAudioCapture(helper_path=helper, audio_sink=lambda _chunk: True)
        captures.append(capture)
        assert capture.start_recording()
        return capture

    yield start
    for capture in captures:
        capture.cleanup()


@pytest.mark.parametrize("line", [
    b"\xff\xfe not text",
    b"[1, 2]",
    b'{"type":"capture_stats","screenFrames":"many"}',
    b'{"type":"capture_stats","totalBytes":null}',
])
def test_a_malformed_line_does_not_hide_the_messages_after_it(started, line):
    capture = started(line, b'{"type":"warning","code":"later","message":"after it"}')
    deadline = time.monotonic() + 20
    while not capture.warning_event.is_set() and capture._stderr_thread.is_alive() and time.monotonic() < deadline:
        time.sleep(0.01)
    assert [warning["code"] for warning in capture.drain_warnings()] == ["later"]


def test_a_recording_without_desktop_audio_is_not_promised_a_microphone_track(started):
    # The helper's owner does not know whether a microphone is recorded: "Desktop only" has none.
    capture = started()
    capture.stop_recording()
    (warning,) = capture.drain_warnings()
    assert warning["code"] == "NO_DESKTOP_AUDIO_CAPTURED"
    assert "microphone" not in warning["message"].lower()


@pytest.mark.parametrize("script, reason", [
    ('echo \'{"type":"error","code":"permission_denied","error":"Not allowed"}\' >&2\nexit 1\n', "PERMISSION_DENIED: Not allowed"),
    ('echo \'{"type":"error","code":"tap_failed","error":"No tap"}\' >&2\nread line\n', "No tap"),
    ("exit 6\n", "The helper exited with code 6"),
], ids=["denied and gone", "failed and waiting", "gone without a word"])
def test_a_helper_that_fails_at_the_start_is_reported_at_once_with_its_reason(tmp_path, script, reason):
    helper = tmp_path / "helper"
    helper.write_text(f"#!/bin/sh\n{script}")
    helper.chmod(0o755)
    capture = SwiftAudioCapture(helper_path=helper, audio_sink=lambda _chunk: True)
    began = time.monotonic()
    assert capture.start_recording() is False
    assert time.monotonic() - began < 5  # The wait for a helper that says nothing is 15 seconds.
    assert (capture.last_error, capture.process) == (reason, None)


def test_dropped_audio_is_told_once_however_often_the_helper_repeats_it(started):
    dropped = [b'{"type":"warning","code":"stdout_backpressure","message":"dropped","droppedChunks":%d}' % count
               for count in range(25, 275, 25)]
    capture = started(*dropped, b'{"type":"warning","code":"later","message":"after it"}')
    codes = []
    deadline = time.monotonic() + 20
    while "later" not in codes and time.monotonic() < deadline:
        codes += [warning["code"] for warning in capture.drain_warnings()]
        time.sleep(0.01)
    assert codes == ["stdout_backpressure", "later"]


def test_a_helper_that_does_not_end_after_a_kill_does_not_stop_the_clean_up():
    def wait(timeout):
        raise subprocess.TimeoutExpired("helper", timeout)

    capture = SwiftAudioCapture(helper_path="helper")
    capture.process = SimpleNamespace(poll=lambda: None, terminate=lambda: None, kill=lambda: None, wait=wait, stdin=None)
    capture.cleanup()
    assert capture.process is None
