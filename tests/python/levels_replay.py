"""Replays the levels loop of a recorder: its real ``main()`` on a fake clock, minutes in a moment.

A device is a list of moments at which its blocks arrive. A held recorder does not look and hands over
nothing until the hold ends. What arrived is noted on the recorder as its own callbacks do.
"""

from __future__ import annotations

import importlib
import random
import signal
import sys
import threading
import time
from types import SimpleNamespace
from unittest import mock

from backend.audio.capture_hold import CaptureHold

# windows_recorder imports pyaudiowpatch at module load; stub it for cross-platform CI.
sys.modules.setdefault("pyaudiowpatch", mock.MagicMock(paInt16=8, paContinue=0, paComplete=1))

DEVICE_ARGS = {
    "windows": ("AudioRecorder", ["--mic", "0", "--loopback", "1"]),
    "linux": ("LinuxAudioRecorder", ["--mic", "pulse-source:a", "--loopback", "pulse-monitor:b"]),
    "macos": ("MacOSAudioRecorder", ["--mic", "0", "--loopback", "1"]),
}
#: The microphones that a recorder can meet: platform, sample rate and frames in one block.
MICROPHONES = {
    "windows": ("windows", 48000, 16384),
    "windows-16k": ("windows", 16000, 16384),
    "windows-8k": ("windows", 8000, 16384),
    "macos": ("macos", 48000, 4096),
    "linux": ("linux", 48000, 1024),
}


def steady(device, seconds, late=lambda due: 0.0, start=0.0):
    """The moments at which the blocks of a device arrive. ``late(due)`` is the delay of one block."""
    _platform, rate, frames = MICROPHONES[device]
    block, moments, last = frames / rate, [], 0.0
    for index in range(1, int((seconds - start) / block) + 1):
        due = start + index * block
        last = max(last, due + late(due))
        moments.append(last)
    return moments


def held(moments, begin, end):
    """Everything that would arrive between the two moments comes at the second one."""
    return [end if begin < moment < end else moment for moment in moments]


def _recorder(platform, module, class_name, rate, frames, hold, options):
    """A recorder that is running, without devices. The loop reads from it what it reads in the app."""
    recorder = object.__new__(getattr(module, class_name))
    muted = options.get("muted", ())
    gate = {source: SimpleNamespace(is_muted=lambda source=source: source in muted) for source in ("mic", "desktop")}
    values = {
        "_hold": hold, "chunk_size": frames, "mic_level": 0.5, "desktop_level": 0.25,
        "include_mic": options.get("include_mic", True), "include_desktop": options.get("include_desktop", True),
        "level_lock": threading.Lock(), "recording_failure": None, "recording_duration": 1.0,
        "desktop_diagnostics": {}, "transcription_selection": None,
        "_get_mute_controller": lambda: SimpleNamespace(**gate),
        "start_recording": lambda: True, "stop_recording": lambda: None, "cleanup": lambda: None,
        "check_microphone_data": lambda: None, "check_desktop_stream": lambda: None,
        "get_async_capture_error": lambda: None, "_has_async_recording_error": lambda: False,
        "_consume_desktop_helper_failure": lambda: None, "_resolve_recoverable_output_path": lambda: "meeting.opus",
        "is_recording": True if platform == "windows" else lambda: True,
    }
    if platform == "windows":
        values.update(mic_sample_rate=rate, loopback_sample_rate=48000,
                      last_mic_callback_time=None, last_desktop_callback_time=None)
    else:
        values.update(sample_rate=rate, last_mic_data_time=None, _last_desktop_data_time=None,
                      desktop_capture=SimpleNamespace(last_audio_time=None))
    vars(recorder).update(values)
    return recorder


def _note(platform, recorder, source, moment):
    if platform == "windows":
        setattr(recorder, f"last_{source}_callback_time", moment)
    elif source == "mic":
        recorder.last_mic_data_time = moment
    elif platform == "linux":
        recorder._last_desktop_data_time = moment
    else:
        recorder.desktop_capture.last_audio_time = moment


def replay(monkeypatch, device, seconds, mic=(), desktop=(), holds=(), opens_at=None, seed=1, **options):
    """The levels messages of one recording as ``(moment, message)``.

    ``holds`` are the times, from and to, in which the recorder process stands still. ``opens_at`` is the
    end of the countdown. The loop wakes up to 15 ms late, as a real one does.
    """
    platform, rate, frames = MICROPHONES[device]
    class_name, arguments = DEVICE_ARGS[platform]
    module = importlib.import_module(f"backend.audio.{platform}_recorder")
    hold = CaptureHold(opens_at is not None)
    recorder = _recorder(platform, module, class_name, rate, frames, hold, options)
    chance = random.Random(seed)
    due = sorted([(moment, "mic") for moment in mic] + [(moment, "desktop") for moment in desktop], reverse=True)
    said, clock, stop = [], [1000.0], threading.Event()

    def advance(wait):
        now = clock[0] - 1000.0
        wake = now + wait + chance.uniform(0.0, 0.015)
        for begin, end in holds:
            if now < end and wake >= begin:
                wake = max(wake, end)
        while due and due[-1][0] <= wake:
            moment, source = due.pop()
            _note(platform, recorder, source, 1000.0 + moment)
        clock[0] = 1000.0 + wake
        if opens_at is not None and wake >= opens_at:
            hold.held = False
        if wake >= seconds:
            recorder.is_recording = False if platform == "windows" else lambda: False

    class ClockEvent(threading.Event):
        def wait(self, timeout=None):
            advance(timeout)
            return self.is_set()

    here, real_sleep, real_monotonic = threading.get_ident(), time.sleep, time.monotonic

    def sleep(wait):
        # A capture thread that an earlier test left behind keeps its own time.
        (advance if threading.get_ident() == here else real_sleep)(wait)

    def monotonic():
        return clock[0] if threading.get_ident() == here else real_monotonic()

    def send(message):
        if message.get("type") == "levels":
            said.append((clock[0] - 1000.0, message))

    with monkeypatch.context() as patch:
        patch.setattr(module, class_name, lambda **_options: recorder)
        patch.setattr(module, "log_recorder_ffmpeg_path", lambda: None)
        patch.setattr(module, "_send_json_message", send)
        patch.setattr(signal, "signal", lambda *_args: None)
        patch.setattr(time, "monotonic", monotonic)
        patch.setattr(time, "sleep", sleep)
        patch.setattr(sys, "stdin", SimpleNamespace(__iter__=None))
        patch.setattr(module, "read_stdin_commands", lambda *_args, **_options: stop.wait(60))
        if platform == "macos":
            patch.setattr(module, "SWIFT_CAPTURE_AVAILABLE", True)
            patch.setattr(module, "sd", SimpleNamespace(query_devices=lambda: []))
            patch.setattr(module, "threading", SimpleNamespace(Event=ClockEvent, Thread=threading.Thread))
        patch.setattr(sys, "argv", [f"{platform}_recorder", *arguments, "--output", "meeting.opus"])
        try:
            module.main()
        except SystemExit as exit_info:
            assert not exit_info.code, exit_info.code
        finally:
            stop.set()
    return said
