"""What the recorder makes of the macOS helper's messages, with a script as the helper."""

import os
import time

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
