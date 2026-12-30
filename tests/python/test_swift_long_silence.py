"""The silence of a long pause comes from the macOS helper all at once, and the sound right behind it."""

import os
import threading
import time

import numpy as np
import pytest

from backend.audio.macos_recorder import MacOSAudioRecorder
from backend.audio.swift_audio_capture import SwiftAudioCapture
from backend.audio.track_spool import TrackSpool

pytestmark = pytest.mark.skipif(os.name == "nt", reason="the stand-in helper is a script and needs POSIX pipes")
RATE, FRAME = 48000, 8
SILENCE, PART = 180 * RATE, 5 * RATE
SOUND = 2 * PART


@pytest.fixture
def recorder(tmp_path):
    """A recorder whose helper sends the longest silence there is and then the most sound that it keeps.

    The sound comes in two parts, each once the test has made the file ``part-1`` or ``part-2``.
    """
    sound = tmp_path / "sound"
    sound.write_bytes(np.full((PART, 2), 0.5, dtype="<f4").tobytes())
    helper = tmp_path / "helper"
    parts = "".join(
        f"while [ ! -e '{tmp_path}/part-{part}' ]; do sleep 0.01; done\ncat '{sound}'\n" for part in (1, 2))
    helper.write_text(
        f"#!/bin/sh\necho '{{\"type\":\"ready\"}}' >&2\nhead -c {SILENCE * FRAME} /dev/zero\n{parts}read line\n")
    helper.chmod(0o755)
    made = MacOSAudioRecorder(
        mic_device_id=0, desktop_device_id=-1, output_path=str(tmp_path / "recording.wav"),
        preroll_seconds=0, capture_mode="desktop-only")
    made.desktop_capture = SwiftAudioCapture(helper_path=helper)
    yield made
    made.cancel_recording()


@pytest.fixture
def disk(monkeypatch):
    """A disk that takes nothing before ``set()``, and then not much at once."""
    takes, write = threading.Event(), TrackSpool._write_bytes

    def slow_write(spool, payload):
        takes.wait()
        time.sleep(0.001)
        write(spool, payload)

    monkeypatch.setattr(TrackSpool, "_write_bytes", slow_write)
    yield takes
    takes.set()


def _start(recorder):
    assert recorder.start_recording()
    recorder._desktop_spool._stall_timeout_s = 600.0  # The disk is held up on purpose, for as long as the test needs.


def _wait_until_read(recorder, frames):
    """Wait until the track has them. `read_sample_count` is raised a moment before that."""
    capture, deadline = recorder.desktop_capture, time.monotonic() + 60
    while capture._sink_sample_count < frames and not capture.error_event.is_set() and time.monotonic() < deadline:
        time.sleep(0.01)
    assert (capture.last_error, capture._sink_sample_count) == (None, frames)


def _saved_track(recorder):
    result = recorder._desktop_spool.close()
    assert (result.fail_reason, result.committed_frames) == (None, SILENCE + SOUND)
    folder = recorder._capture_manifest.session_dir
    return np.concatenate([np.fromfile(folder / name, dtype="<f4") for name in result.segments]).reshape(-1, 2)


def test_a_slow_disk_gets_all_of_a_long_silence_and_the_sound_behind_it(recorder, disk, tmp_path):
    (tmp_path / "part-1").touch()
    (tmp_path / "part-2").touch()
    _start(recorder)
    # Whatever the disk does, nothing stays behind in the helper, where a stop would give silence up.
    _wait_until_read(recorder, SILENCE + SOUND)
    disk.set()
    samples = _saved_track(recorder)
    assert not samples[:SILENCE].any() and (samples[SILENCE:] == 0.5).all()


def test_a_mute_counts_for_what_plays_then_also_while_the_silence_waits_for_the_disk(recorder, disk, tmp_path):
    _start(recorder)
    _wait_until_read(recorder, SILENCE)
    desktop = recorder._get_mute_controller().desktop
    desktop.set_muted(True)
    (tmp_path / "part-1").touch()
    _wait_until_read(recorder, SILENCE + PART)
    desktop.set_muted(False)
    (tmp_path / "part-2").touch()
    _wait_until_read(recorder, SILENCE + SOUND)
    disk.set()
    samples = _saved_track(recorder)
    fade = RATE // 2
    assert not samples[SILENCE + fade:SILENCE + PART].any() and (samples[SILENCE + PART + fade:] == 0.5).all()


def test_silence_that_ends_the_track_is_whole_too(recorder, disk, tmp_path):
    _start(recorder)
    _wait_until_read(recorder, SILENCE)
    disk.set()
    result = recorder._desktop_spool.close()
    assert (result.fail_reason, result.committed_frames) == (None, SILENCE)
