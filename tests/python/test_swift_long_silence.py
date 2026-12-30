"""The silence of a long pause comes from the macOS helper all at once, and the sound right behind it."""

import os
import time

import numpy as np
import pytest

from backend.audio.macos_recorder import MacOSAudioRecorder
from backend.audio.swift_audio_capture import SwiftAudioCapture
from backend.audio.track_spool import TrackSpool

pytestmark = pytest.mark.skipif(os.name == "nt", reason="the stand-in helper is a script and needs POSIX pipes")
RATE, FRAME = 48000, 8
SILENCE, SOUND = 180 * RATE, 10 * RATE


@pytest.fixture
def recorder(tmp_path):
    """A recorder whose helper sends the longest silence there is and then the most sound that it keeps."""
    sound = tmp_path / "sound"
    sound.write_bytes(np.full((SOUND, 2), 0.5, dtype="<f4").tobytes())
    helper = tmp_path / "helper"
    helper.write_text(
        f"#!/bin/sh\necho '{{\"type\":\"ready\"}}' >&2\nhead -c {SILENCE * FRAME} /dev/zero\ncat '{sound}'\nread line\n")
    helper.chmod(0o755)
    made = MacOSAudioRecorder(
        mic_device_id=0, desktop_device_id=-1, output_path=str(tmp_path / "recording.wav"),
        preroll_seconds=0, capture_mode="desktop-only")
    made.desktop_capture = SwiftAudioCapture(helper_path=helper)
    yield made
    made.cancel_recording()


def test_a_slow_disk_gets_all_of_a_long_silence_and_the_sound_behind_it(recorder, monkeypatch):
    write = TrackSpool._write_bytes

    def slow_write(spool, payload):
        time.sleep(0.002)
        write(spool, payload)

    monkeypatch.setattr(TrackSpool, "_write_bytes", slow_write)
    assert recorder.start_recording()
    capture, spool = recorder.desktop_capture, recorder._desktop_spool
    deadline = time.monotonic() + 120
    while capture.read_sample_count < SILENCE + SOUND and not capture.error_event.is_set() and time.monotonic() < deadline:
        time.sleep(0.01)
    result = spool.close()
    assert (capture.last_error, result.fail_reason, result.committed_frames) == (None, None, SILENCE + SOUND)
    folder = recorder._capture_manifest.session_dir
    samples = np.concatenate([np.fromfile(folder / name, dtype="<f4") for name in result.segments]).reshape(-1, 2)
    assert not samples[:SILENCE].any() and (samples[SILENCE:] == 0.5).all()


def test_only_silence_waits_for_the_disk(recorder):
    """Sound that waited could be read after an unmute, although it was played while the source was muted."""
    capture, asked = recorder.desktop_capture, []
    capture.sink_has_room = lambda: asked.append(True) or True
    capture.audio_sink = lambda _chunk: True
    capture.helper_path.write_text(capture.helper_path.read_text().replace("head -c", "true ||  head -c"))
    assert capture.start_recording()
    deadline = time.monotonic() + 60
    while capture.read_sample_count < SOUND and time.monotonic() < deadline:
        time.sleep(0.01)
    assert capture.read_sample_count == SOUND and asked == []
