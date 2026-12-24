"""The system clock moves while a recording runs: no audio is dropped and no track is shifted."""

from __future__ import annotations

import json
import shutil
import time

import numpy as np
import pytest

from backend.audio.capture_recovery import recover_capture
from backend.audio.swift_audio_capture import SwiftAudioCapture
from recorder_process import DESKTOP_HZ, MIC_HZ, PLATFORMS, RATE, RecorderProcess, decode, heard_between, tone_strength

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
MIC_SECONDS, DESKTOP_SECONDS = 3.0, 1.5
EXACT = RATE // 40  # Both tones have whole waves in it, so neither is heard in the other.


@needs_ffmpeg
@pytest.mark.parametrize("ending", ["stop", "crash"])
@pytest.mark.parametrize("step", [-30.0, 15.0], ids=["back", "forward"])
@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_moved_system_clock_shifts_and_drops_nothing(tmp_path, platform, step, ending):
    """The clock moves after the microphone started and before the desktop does.

    Both sources play for a known time and are saved whole, so a dropped part shows at the end or as a hole.
    """
    # The macOS helper goes on without a sound, because one that ended would not send its last times.
    ended = ({"helper_process": True, "desktop_pause": f"{DESKTOP_SECONDS},60"} if platform == "macos"
             else {"desktop_seconds": DESKTOP_SECONDS, "desktop_end": "silent"})
    recorder = RecorderProcess(platform, tmp_path / "meeting.wav", desktop_delay=0.8, clock_step=step,
                               mic_seconds=MIC_SECONDS, **ended)
    recorder.wait_committed(1)
    mic, desktop = recorder.places()[MIC_HZ], recorder.places()[DESKTOP_HZ]
    # Only on Windows does a track hold the time before its first sound. The last block is longer than 0.04.
    before = (mic - 0.04, desktop - 0.04) if platform == "windows" else (0.0, 0.0)
    recorder.wait_until(lambda: recorder.committed("mic") >= (MIC_SECONDS + before[0]) * RATE
                        and recorder.committed("desktop") >= (DESKTOP_SECONDS + before[1]) * RATE)
    if ending == "stop":
        recorder.send("stop")
        result = recorder.finish()[-1]
        assert result["success"] is True, result
        audio = tmp_path / "meeting.opus"
    else:
        recorder.kill()
        audio = recover_capture(tmp_path, recorder.capture)["audioPath"]
    sound = decode(audio)
    assert len(sound) / RATE >= MIC_SECONDS - 0.05
    # The file ends with the microphone.
    ends = {MIC_HZ: mic + MIC_SECONDS, DESKTOP_HZ: min(desktop + DESKTOP_SECONDS, mic + MIC_SECONDS)}
    for hz, begin in ((MIC_HZ, mic), (DESKTOP_HZ, desktop)):
        assert heard_between(audio, hz, EXACT) == pytest.approx((begin, ends[hz]), abs=0.11)
        loud = np.flatnonzero(tone_strength(sound, hz, EXACT) > 0.05)
        assert np.all(np.diff(loud) == 1), "a hole in the sound"


@pytest.fixture
def standing_clocks(monkeypatch):
    """What the code reads and what the test reads is one moment, on a busy computer too."""
    for name in ("time", "monotonic"):
        monkeypatch.setattr(time, name, lambda now=getattr(time, name)(): now)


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


def test_the_helper_time_of_the_first_sample_is_more_exact_than_its_arrival(standing_clocks):
    capture = SwiftAudioCapture(helper_path=None)
    capture._process_status_line(
        json.dumps({"type": "status", "status": "first_sample", "timestamp": time.time() - 0.2}))
    capture._ingest_audio_chunk(np.zeros((10, 2), dtype=np.float32), chunk_peak=0.0)
    assert capture.first_audio_time == pytest.approx(time.monotonic() - 0.2, abs=0.001)


@pytest.mark.parametrize("step", [-30, 30])
def test_a_clock_set_while_the_first_sample_is_on_its_way_places_nothing(standing_clocks, step):
    capture = SwiftAudioCapture(helper_path=None)
    capture._process_status_line(
        json.dumps({"type": "status", "status": "first_sample", "timestamp": time.time() + step}))
    assert capture.first_audio_time is None
