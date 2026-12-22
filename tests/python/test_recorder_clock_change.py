"""The system clock moves while a recording runs: no audio is dropped and no track is shifted.

Linux and macOS only. How the Windows recorder places audio waits for a check on real hardware.
"""

from __future__ import annotations

import json
import os
import shutil
import time

import numpy as np
import pytest

from backend.audio.capture_recovery import recover_capture
from backend.audio.swift_audio_capture import SwiftAudioCapture
from recorder_process import DESKTOP_HZ, MIC_HZ, RATE, RecorderProcess, decode, onset_seconds, tone_strength

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
needs_posix = pytest.mark.skipif(os.name == "nt", reason="select() needs POSIX pipes")
PLATFORMS = ("linux", "macos")


@needs_ffmpeg
@needs_posix
@pytest.mark.parametrize("ending", ["stop", "crash"])
@pytest.mark.parametrize("step", [-30.0, 15.0], ids=["back", "forward"])
@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_moved_system_clock_shifts_and_drops_nothing(tmp_path, platform, step, ending):
    """The clock moves after the microphone started and before the desktop does."""
    recorder = RecorderProcess(
        platform, tmp_path / "meeting.wav", desktop_delay=0.8, clock_step=step, helper_process=True)
    recorder.wait_committed(2)
    mic_seconds = recorder.committed("mic") / RATE
    if ending == "stop":
        recorder.send("stop")
        result = recorder.finish()[-1]
        assert result["success"] is True, result
        audio = tmp_path / "meeting.opus"
    else:
        recorder.kill()
        audio = recover_capture(tmp_path, recorder.capture)["audioPath"]
    sound = decode(audio)
    assert len(sound) / RATE >= mic_seconds - 0.05
    assert np.all(tone_strength(sound, MIC_HZ)[:-1] > 0.05)
    assert onset_seconds(audio, DESKTOP_HZ) == pytest.approx(0.8, abs=0.25)
    assert np.all(tone_strength(sound, DESKTOP_HZ)[12:-1] > 0.05)


def test_the_helper_time_of_audio_that_was_held_back_places_nothing():
    """The helper reports its first sample during the countdown, long before the opening."""
    capture = SwiftAudioCapture(helper_path=None)
    held = [True]
    capture.is_held = lambda: held[0]
    first = json.dumps({"type": "status", "status": "first_sample", "timestamp": time.time() - 0.01})
    stats = json.dumps({"type": "capture_stats", "firstAudioTimestamp": time.time() - 3})
    capture._process_status_line(first)
    assert capture.first_audio_time is None
    held[0] = False
    opened = time.monotonic()
    capture._ingest_audio_chunk(np.zeros((10, 2), dtype=np.float32), chunk_peak=0.0)
    capture._process_status_line(stats)
    assert capture.first_audio_time >= opened


def test_the_helper_time_of_the_first_sample_is_more_exact_than_its_arrival():
    capture = SwiftAudioCapture(helper_path=None)
    sampled = time.monotonic() - 0.2
    capture._process_status_line(
        json.dumps({"type": "status", "status": "first_sample", "timestamp": time.time() - 0.2}))
    capture._ingest_audio_chunk(np.zeros((10, 2), dtype=np.float32), chunk_peak=0.0)
    assert capture.first_audio_time == pytest.approx(sampled, abs=0.05)


@pytest.mark.parametrize("step", [-30, 30])
def test_a_clock_set_while_the_first_sample_is_on_its_way_places_nothing(step):
    capture = SwiftAudioCapture(helper_path=None)
    capture._process_status_line(
        json.dumps({"type": "status", "status": "first_sample", "timestamp": time.time() + step}))
    assert capture.first_audio_time is None
