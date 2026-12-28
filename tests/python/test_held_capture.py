"""``--hold-capture``: the devices open during the countdown, the audio is kept from its end.

Each recorder runs in its own process with fake devices that never stop playing, so audio from
before the opening would show up in the file.
"""

from __future__ import annotations

import itertools
import os
import shutil
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from backend.audio import macos_capture_spools, swift_audio_capture
from backend.audio.capture_hold import NOT_HELD, CaptureHold
from backend.audio.recorder_stdin import parse_recorder_stdin_command, parse_recorder_stdin_control
from backend.audio.swift_audio_capture import SwiftAudioCapture
from recorder_process import (
    BLOCK, DESKTOP_HZ, MIC_HZ, PLATFORMS, RATE, TIMEOUT, RecorderProcess, decode, heard_between,
    onset_seconds, tone_strength,
)

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
EXACT = RATE // 40  # Both tones have whole waves in it, so neither is heard in the other.
CANCELLED = {"success": True, "cancelled": True}


def levels(recorder):
    with recorder.changed:
        return [item for item in recorder.messages if item.get("type") == "levels"]


def held(platform, tmp_path, *extra, **kwargs):
    recorder = RecorderProcess(platform, tmp_path / "meeting.wav", "--hold-capture", *extra, **kwargs)
    recorder.wait_until(lambda: any(item["mic"] > 0.1 and item["desktop"] > 0.1 for item in levels(recorder)))
    recorder.wait_for_opening()
    return recorder


def assert_heard(audio, hz, begin, end):
    assert heard_between(audio, hz, EXACT) == pytest.approx((begin, end), abs=0.11)
    loud = np.flatnonzero(tone_strength(decode(audio), hz, EXACT) > 0.05)
    assert np.all(np.diff(loud) == 1), "a hole in the sound"


@needs_ffmpeg
@pytest.mark.parametrize("platform", PLATFORMS)
def test_nothing_is_kept_before_the_opening_and_everything_after_it(tmp_path, platform):
    # Both sources start before the opening and end before the stop.
    recorder = held(platform, tmp_path, mic_seconds=2.5, desktop_seconds=2.5, desktop_end="silent")
    assert recorder.committed("mic") == recorder.committed("desktop") == 0
    assert not list(recorder.capture.glob("*.part"))
    assert not recorder.events("capture_started")

    recorder.send("begin_capture")
    recorder.send("BEGIN_CAPTURE")
    recorder.wait_until(lambda: recorder.ended(MIC_HZ) and recorder.ended(DESKTOP_HZ))
    recorder.send("stop")
    result = recorder.finish()[-1]
    assert result["success"] is True and len(recorder.events("capture_started")) == 1
    audio = tmp_path / "meeting.opus"
    first, places = recorder.times()[1], recorder.places()
    kept = {hz: recorder.ended(hz) - first[hz][1] for hz in places}
    end = places[MIC_HZ] + kept[MIC_HZ]  # The file ends with the microphone.
    assert len(decode(audio)) / RATE == pytest.approx(end, abs=0.11)
    for hz, place in places.items():
        assert_heard(audio, hz, max(0.0, place), min(place + kept[hz], end))


@needs_ffmpeg
@pytest.mark.parametrize("platform", PLATFORMS)
def test_desktop_only_times_start_at_the_opening(tmp_path, platform):
    recorder = RecorderProcess(
        platform, tmp_path / "meeting.wav", "--hold-capture", "--capture-mode", "desktop-only")
    recorder.wait_for_opening()
    recorder.send("begin_capture")
    recorder.wait_until(lambda: recorder.committed("desktop") >= 48000)
    recorder.send("stop")
    assert recorder.finish()[-1]["success"] is True
    assert onset_seconds(tmp_path / "meeting.opus", DESKTOP_HZ) == pytest.approx(0.0, abs=0.11)


@needs_ffmpeg
@pytest.mark.parametrize("mode", ["mic-and-desktop", "desktop-only"])
def test_a_pause_that_starts_before_the_opening_does_not_delay_the_desktop_audio(tmp_path, mode):
    """The macOS helper sends the silence of a pause with the sound that ends it."""
    recorder = RecorderProcess("macos", tmp_path / "meeting.wav", "--hold-capture", "--capture-mode", mode,
                               helper_process=True, desktop_pause="1,3", mic_seconds=5.0, open_after=1.52)
    recorder.wait_until(lambda: any(item["desktop"] > 0.1 for item in levels(recorder)))
    recorder.wait_for_opening()
    recorder.send("begin_capture")
    recorder.wait_until(lambda: recorder.committed("desktop") >= 2.5 * RATE)
    if mode == "mic-and-desktop":
        recorder.wait_until(lambda: recorder.ended(MIC_HZ))
    recorder.send("stop")
    assert recorder.finish()[-1]["success"] is True
    audio = tmp_path / "meeting.opus"
    opened, first = recorder.times()
    came, played = first[DESKTOP_HZ]
    began = came - BLOCK / RATE - played - opened  # Before the opening, so it is below zero.
    end = desktop_end = began + recorder.ended(DESKTOP_HZ)
    if mode == "mic-and-desktop":  # The file ends with the microphone.
        end = recorder.places()[MIC_HZ] + recorder.ended(MIC_HZ) - first[MIC_HZ][1]
    assert_heard(audio, DESKTOP_HZ, began + 3, min(desktop_end, end))
    assert len(decode(audio)) / RATE == pytest.approx(end, abs=0.11)


@pytest.mark.parametrize("ending", ["stop", "cancel", "end-of-input"])
@pytest.mark.parametrize("platform", PLATFORMS)
def test_an_end_before_the_opening_leaves_no_recording(tmp_path, platform, ending):
    recorder = held(platform, tmp_path)
    if ending == "end-of-input":
        recorder.process.stdin.close()
    else:
        recorder.send(ending)
    messages = recorder.finish()
    assert messages[-1] == CANCELLED and recorder.process.returncode == 0
    assert not recorder.events("capture_started")
    assert not [item for item in messages if item.get("type") in ("error", "warning")]
    assert [path for path in tmp_path.iterdir() if path.suffix != ".lock"] == []


@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_forgotten_hold_opens_by_itself(tmp_path, platform):
    recorder = held(platform, tmp_path, hold_timeout=1.0)
    recorder.wait_event("capture_started")
    recorder.wait_committed(1)
    recorder.send("begin_capture")
    recorder.send("cancel")
    assert recorder.finish()[-1] == CANCELLED
    assert len(recorder.events("capture_started")) == 1


@pytest.mark.parametrize("platform", PLATFORMS)
def test_without_the_argument_nothing_changes(tmp_path, platform):
    recorder = RecorderProcess(platform, tmp_path / "meeting.wav")
    recorder.wait_committed(1)
    recorder.send("begin_capture")
    recorder.send("cancel")
    recorder.finish()
    assert not recorder.events("capture_started")


# --- the gate itself -----------------------------------------------------------------------------


def make_hold():
    events, recorder = [], SimpleNamespace(recording_start_time=None, capture_clock=time.monotonic)
    hold = CaptureHold(True)
    return hold, recorder, events, lambda name, _message: events.append((name, recorder.recording_start_time, hold.held))


def test_a_command_that_comes_before_the_devices_are_ready_waits_for_them():
    hold, recorder, events, send = make_hold()
    hold.begin()
    assert hold.held and events == []
    before = time.monotonic()
    hold.recorder_ready(recorder, send)
    hold.begin()
    assert [(name, held) for name, _start, held in events] == [("capture_started", False)]
    assert before <= events[0][1] <= time.monotonic()


def test_the_start_time_is_set_before_any_audio_is_let_in():
    hold, _recorder, _events, send = make_hold()
    seen = []

    class Recorder:
        capture_clock = staticmethod(time.monotonic)

        def __setattr__(self, name, value):
            seen.append((name, hold.held))

    hold.recorder_ready(Recorder(), send)
    hold.begin()
    assert seen == [("recording_start_time", True)] and not hold.held


def test_an_ended_hold_never_opens():
    hold, recorder, events, send = make_hold()
    hold.recorder_ready(recorder, send)
    assert hold.end_command("stop") == "cancel"
    hold.begin()
    assert hold.held and events == [] and recorder.recording_start_time is None
    assert NOT_HELD.end_command("stop") == "stop" and not NOT_HELD.held


def test_begin_capture_is_an_exact_command_that_does_not_end_the_capture():
    assert parse_recorder_stdin_control(" begin_capture\r\n") == ("begin", "capture")
    assert parse_recorder_stdin_command("begin_capture\n") is None
    for other in ("begin", "begin_capture_now", "xbegin_capture"):
        assert parse_recorder_stdin_control(other) is None


def test_an_opening_inside_the_silence_of_a_pause_drops_the_rest_of_it(monkeypatch):
    """The helper sends that silence at once, so its arrival does not say which time it is for."""
    now = [100.0]
    monkeypatch.setattr(macos_capture_spools.time, "monotonic", lambda: now[0])
    spools = macos_capture_spools.MacOSCaptureSpools()
    spools.sample_rate, spools._desktop_held_until, spools._desktop_frames_before_opening = 1000, None, 0
    spools.desktop_capture = SimpleNamespace(first_audio_time=None)
    for step in (0.02, 0.1, 0.02):  # A late chunk is not a pause.
        now[0] += step
        spools._note_held_desktop_audio(20)
        assert spools._desktop_held_until == now[0]
    now[0] += 3.0
    spools._note_held_desktop_audio(500)
    spools._note_held_desktop_audio(500)
    spools.recording_start_time = now[0]
    kept = spools._drop_desktop_audio_before_opening(np.arange(2300))
    assert len(kept) == 300 and spools.desktop_capture.first_audio_time == now[0]


# --- the macOS helper's reader -------------------------------------------------------------------


@pytest.mark.skipif(os.name == "nt", reason="select() needs POSIX pipes")
def test_the_helper_reader_drops_held_audio_before_it_builds_batches(monkeypatch):
    # Before the opening each look at the clock is 4 seconds later, past the no-samples limit at once.
    # After it the time stands still, so this test cannot be late with the audio that follows.
    stands_still, ticks = [], itertools.count(time.monotonic(), 4.0)
    clock = SimpleNamespace(monotonic=lambda: stands_still[0] if stands_still else next(ticks))
    monkeypatch.setattr(swift_audio_capture, "time", clock)
    read_fd, write_fd = os.pipe()
    received, opened, dropped = [], threading.Event(), []
    capture = SwiftAudioCapture(sample_rate=48000, channels=2, helper_path=Path("/nonexistent"))
    capture.is_held = lambda: not opened.is_set()
    capture.audio_filter = lambda chunk: chunk if opened.is_set() else dropped.append(len(chunk))
    capture.audio_sink = lambda chunk: received.append(chunk.copy()) or True
    with os.fdopen(read_fd, "rb", buffering=0) as stdout:
        capture.process = SimpleNamespace(stdout=stdout, poll=lambda: None)
        capture._recording_event.set()
        capture._open_wakeup_pipes()
        reader = threading.Thread(target=capture._read_audio_data, daemon=True)
        reader.start()
        # Nothing at all for longer than the no-samples limit, then audio that is not wanted yet.
        time.sleep(0.3)
        for _ in range(3):
            os.write(write_fd, np.full((100, 2), -1, dtype=np.float32).tobytes())
        while sum(dropped) < 300 and reader.is_alive():
            time.sleep(0.01)
        assert capture.first_audio_time is None and received == []
        stands_still.append(time.monotonic())
        opened.set()
        wanted = np.arange(600, dtype=np.float32).reshape(300, 2)
        for part in np.split(wanted, 3):
            os.write(write_fd, part.tobytes())
        os.close(write_fd)
        reader.join(TIMEOUT)
        assert not reader.is_alive()
        capture._close_wakeup_pipes()
    np.testing.assert_array_equal(np.concatenate(received), wanted)
    assert capture.first_audio_time == stands_still[0]
    assert capture.drain_warnings() == []
