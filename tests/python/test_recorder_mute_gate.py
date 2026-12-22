"""Unit and integration tests for live recording source mute (Slice H-17)."""

from __future__ import annotations

import importlib
import json
import shutil
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "backend"
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

from audio.capture_manifest import CaptureManifestCoordinator, MANIFEST_FILENAME  # noqa: E402
from audio.mute_gate import RecorderMuteController, SourceMuteGate  # noqa: E402
from audio.recorder_stdin import (  # noqa: E402
    RECORDER_STDIN_CANCEL,
    RECORDER_STDIN_MUTE_DESKTOP,
    RECORDER_STDIN_MUTE_MIC,
    RECORDER_STDIN_STOP,
    RECORDER_STDIN_UNMUTE_DESKTOP,
    RECORDER_STDIN_UNMUTE_MIC,
    parse_recorder_stdin_command,
    parse_recorder_stdin_control,
)
from audio.streaming_post_processor import finalize_capture  # noqa: E402
from audio.track_spool import TrackSpool  # noqa: E402


def test_stdin_control_exact_tokens_separate_mute_from_terminal():
    # Terminal parser must never classify mute tokens as stop/cancel.
    for token in (
        RECORDER_STDIN_MUTE_MIC,
        RECORDER_STDIN_UNMUTE_MIC,
        RECORDER_STDIN_MUTE_DESKTOP,
        RECORDER_STDIN_UNMUTE_DESKTOP,
    ):
        assert parse_recorder_stdin_command(f"{token}\n") is None

    assert parse_recorder_stdin_control("stop\n") == ("terminal", RECORDER_STDIN_STOP)
    assert parse_recorder_stdin_control("  CANCEL  \r\n") == ("terminal", RECORDER_STDIN_CANCEL)
    assert parse_recorder_stdin_control("mute_mic\n") == ("mute", ("mic", True))
    assert parse_recorder_stdin_control("  UNMUTE_MIC ") == ("mute", ("mic", False))
    assert parse_recorder_stdin_control("mute_desktop\n") == ("mute", ("desktop", True))
    assert parse_recorder_stdin_control("unmute_desktop\r\n") == ("mute", ("desktop", False))

    # Reject substrings, decorated tokens, and non-strings.
    for bad in (
        "",
        "   ",
        "mute_mic_now",
        "stop_mute_mic",
        "please mute_mic",
        "unmute_desktop!",
        "mute",
        "unmute",
        '{"cmd":"mute_mic"}',
        None,
        123,
    ):
        assert parse_recorder_stdin_command(bad) is None  # type: ignore[arg-type]
        assert parse_recorder_stdin_control(bad) is None  # type: ignore[arg-type]


def test_source_mute_gate_float32_fast_paths_and_edge_fades():
    gate = SourceMuteGate(sample_rate=48000, fade_ms=5.0)
    assert gate.fade_frames == 240
    assert gate.is_muted() is False

    # Unmuted fast path returns exact input object untouched.
    ones = np.ones((1024, 2), dtype=np.float32) * 0.5
    out_unmuted = gate.process_float32(ones)
    assert out_unmuted is ones

    # Idempotent set_muted(False) reports unchanged.
    assert gate.set_muted(False) is False
    assert gate.set_muted(True) is True
    assert gate.set_muted(True) is False
    assert gate.is_muted() is True

    # First muted chunk fades smoothly over 240 frames and zeroes the tail.
    fade_out = gate.process_float32(ones)
    assert fade_out.shape == ones.shape
    assert fade_out.dtype == np.float32
    assert fade_out[0, 0] == pytest.approx(0.5 * (239 / 240), abs=1e-5)
    assert fade_out[239, 0] == pytest.approx(0.0, abs=1e-6)
    assert np.all(fade_out[240:] == 0.0)
    # Monotonically non-increasing across the ramp.
    assert np.all(np.diff(fade_out[:240, 0]) <= 0.0)

    # Subsequent muted chunks take cached zero fast path (strictly zero, real PCM never leaked).
    loud = np.full((1024, 2), 0.99, dtype=np.float32)
    muted_chunk = gate.process_float32(loud)
    assert muted_chunk.shape == loud.shape
    assert muted_chunk.dtype == np.float32
    assert np.all(muted_chunk == 0.0)
    assert muted_chunk.tobytes() == b"\x00" * loud.nbytes

    # Unmute ramps smoothly back to unity over 240 frames.
    assert gate.set_muted(False) is True
    fade_in = gate.process_float32(ones)
    assert fade_in[0, 0] == pytest.approx(0.5 * (1 / 240), abs=1e-5)
    assert fade_in[239, 0] == pytest.approx(0.5, abs=1e-5)
    assert np.all(fade_in[240:] == 0.5)
    assert np.all(np.diff(fade_in[:240, 0]) >= 0.0)

    # Steady-state unmuted fast path resumes.
    assert gate.process_float32(ones) is ones


def test_source_mute_gate_int16_bytes_zero_leak_and_mid_fade_reversal():
    gate = SourceMuteGate(sample_rate=48000, fade_ms=5.0)
    pcm = (np.full((100, 2), 16000, dtype="<i2")).tobytes()

    # Unmuted fast path returns exact bytes object.
    assert gate.process_int16_bytes(pcm, channels=2) is pcm

    # Mute with small 100-frame chunk: only partially faded (240 -> 140).
    gate.set_muted(True)
    part1 = gate.process_int16_bytes(pcm, channels=2)
    assert len(part1) == len(pcm)
    arr1 = np.frombuffer(part1, dtype="<i2").reshape(100, 2)
    assert arr1[0, 0] < 16000
    assert arr1[-1, 0] > 0

    # Reverse mid-fade back to unmuted: should smoothly climb back without clicking to 0.
    gate.set_muted(False)
    part2 = gate.process_int16_bytes(pcm, channels=2)
    arr2 = np.frombuffer(part2, dtype="<i2").reshape(100, 2)
    assert arr2[0, 0] >= arr1[-1, 0]
    assert arr2[-1, 0] == 16000

    # Full mute across 512 frames -> steady-state muted chunk is strictly zero bytes.
    big_pcm = (np.full((512, 2), 20000, dtype="<i2")).tobytes()
    gate.set_muted(True)
    _ = gate.process_int16_bytes(big_pcm, channels=2)
    silent = gate.process_int16_bytes(big_pcm, channels=2)
    assert silent == b"\x00" * len(big_pcm)


def test_source_mute_gate_zero_fade_ms_and_thread_safety():
    gate = SourceMuteGate(sample_rate=48000, fade_ms=0.0)
    assert gate.fade_frames == 0
    chunk = np.full((256, 1), 0.7, dtype=np.float32)
    gate.set_muted(True)
    out = gate.process_float32(chunk)
    assert np.all(out == 0.0)

    # Concurrent toggle + process must never raise or corrupt shape.
    errors = []
    stop = threading.Event()
    threaded_gate = SourceMuteGate(sample_rate=48000, fade_ms=5.0)

    def toggler():
        try:
            flag = False
            while not stop.is_set():
                flag = not flag
                threaded_gate.set_muted(flag)
        except Exception as exc:  # pragma: no cover
            errors.append(exc)

    t = threading.Thread(target=toggler, daemon=True)
    t.start()
    try:
        for _ in range(200):
            res = threaded_gate.process_float32(chunk)
            assert res.shape == chunk.shape
    finally:
        stop.set()
        t.join(timeout=2.0)
    assert errors == []


def test_recorder_mute_controller_respects_capture_mode():
    ctrl = RecorderMuteController(include_mic=True, include_desktop=False)
    assert ctrl.set_source_muted("desktop", True) is None
    assert ctrl.set_source_muted("unknown", True) is None
    assert ctrl.get_state() == {"micMuted": False, "desktopMuted": False}

    snap = ctrl.set_source_muted("mic", True)
    assert snap == {
        "source": "mic",
        "muted": True,
        "changed": True,
        "micMuted": True,
        "desktopMuted": False,
    }
    ctrl.reset()
    assert ctrl.get_state() == {"micMuted": False, "desktopMuted": False}


def test_all_muted_spools_finalize_cleanly_without_distortion(tmp_path):
    """Muting both sources for the whole session produces valid silence in finalize_capture."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        pytest.skip("ffmpeg not available")

    output_wav = tmp_path / "all_muted.wav"
    manifest = CaptureManifestCoordinator.create(
        str(output_wav),
        started_at_ns=time.time_ns(),
        started_at_iso="2026-12-12T00:00:00.000Z",
    )
    manifest.set_processing_profile("macos-v1")
    manifest.add_track("mic", sample_rate=48000, channels=1, dtype="<f4")
    manifest.add_track("desktop", sample_rate=48000, channels=2, dtype="<f4")
    manifest.set_primary_track("mic")

    mic_spool = TrackSpool(manifest, manifest.session_dir, "mic", sample_rate=48000, channels=1, dtype="<f4")
    desk_spool = TrackSpool(manifest, manifest.session_dir, "desktop", sample_rate=48000, channels=2, dtype="<f4")

    ctrl = RecorderMuteController(include_mic=True, include_desktop=True, fade_ms=0.0)
    ctrl.set_source_muted("mic", True)
    ctrl.set_source_muted("desktop", True)

    t = np.arange(4800, dtype=np.float32) / 48000.0
    loud_mic = (0.6 * np.sin(2 * np.pi * 440.0 * t)).reshape(-1, 1)
    loud_desk = np.repeat((0.5 * np.sin(2 * np.pi * 660.0 * t)).reshape(-1, 1), 2, axis=1)

    for _ in range(10):  # 1.0 second total
        mic_pcm = np.ascontiguousarray(ctrl.mic.process_float32(loud_mic), dtype=np.float32).tobytes()
        desk_pcm = np.ascontiguousarray(ctrl.desktop.process_float32(loud_desk), dtype=np.float32).tobytes()
        assert mic_pcm == b"\x00" * loud_mic.nbytes
        assert desk_pcm == b"\x00" * loud_desk.nbytes
        assert mic_spool.append(mic_pcm)
        assert desk_spool.append(desk_pcm)

    mic_res = mic_spool.close()
    desk_res = desk_spool.close(final_frame_count=mic_res.committed_frames)
    assert mic_res.committed_frames == 48000
    assert desk_res.committed_frames == 48000

    manifest.set_include_desktop(True)
    manifest.set_state("finalizing")

    result = finalize_capture(
        manifest.session_dir / MANIFEST_FILENAME,
        str(output_wav),
        ffmpeg_path=ffmpeg,
        coordinator=manifest,
    )
    assert Path(result.final_path).is_file()
    assert result.duration == pytest.approx(1.0, abs=0.1)


def test_macos_recorder_mute_gates_desktop_sink_and_levels(tmp_path, capsys):
    from audio import macos_recorder

    rec = macos_recorder.MacOSAudioRecorder(
        mic_device_id=0,
        desktop_device_id=0,
        output_path=str(tmp_path / "mac_mute.wav"),
        preroll_seconds=0,
        capture_mode="mic-and-desktop",
    )
    written = []

    class FakeSpool:
        def append(self, pcm: bytes) -> bool:
            written.append(pcm)
            return True

    rec._desktop_spool = FakeSpool()
    rec.mic_level = 0.75
    rec.desktop_level = 0.65
    capsys.readouterr()

    # Mute desktop: resets desktop_level, emits source_mute_changed, keeps mic unmuted.
    assert rec.set_source_muted("desktop", True) is True
    out = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.strip()]
    assert out[-1]["type"] == "event"
    assert out[-1]["event"] == "source_mute_changed"
    assert out[-1]["source"] == "desktop"
    assert out[-1]["muted"] is True
    assert out[-1]["micMuted"] is False
    assert out[-1]["desktopMuted"] is True
    assert rec.get_audio_levels() == (0.75, 0.0)

    # First sink chunk completes 5ms fade; second chunk is strictly zero bytes.
    chunk = np.full((1024, 2), 0.8, dtype=np.float32)
    assert rec._write_gated_desktop_chunk(rec._gate_desktop_chunk(chunk)) is True
    assert rec._write_gated_desktop_chunk(rec._gate_desktop_chunk(chunk)) is True
    assert len(written) == 2
    assert written[1] == b"\x00" * chunk.nbytes

    # Even if level poll tried to set desktop_level, get_audio_levels stays 0.0 while muted.
    rec.desktop_level = 0.9
    assert rec.get_audio_levels()[1] == 0.0

    # Degraded desktop rejects further desktop mute toggles.
    rec._desktop_runtime_failure = "helper crashed"
    assert rec.set_source_muted("desktop", False) is False

    # Unrequested desktop in mic-only mode is ignored.
    mic_only = macos_recorder.MacOSAudioRecorder(
        mic_device_id=0,
        desktop_device_id=-1,
        output_path=str(tmp_path / "mac_mic_only.wav"),
        preroll_seconds=0,
        capture_mode="mic-only",
    )
    assert mic_only.set_source_muted("desktop", True) is False


def test_linux_recorder_mute_gates_levels_and_emits_event(tmp_path, capsys):
    from audio import linux_recorder

    rec = linux_recorder.LinuxAudioRecorder(
        mic_device_id="pulse-source:mic0",
        desktop_device_id="pulse-monitor:sink0.monitor",
        output_path=str(tmp_path / "linux_mute.wav"),
        preroll_seconds=0,
        capture_mode="mic-and-desktop",
    )
    rec.mic_level = 0.5
    rec.desktop_level = 0.4
    capsys.readouterr()

    assert rec.set_source_muted("mic", True) is True
    out = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.strip()]
    assert out[-1]["event"] == "source_mute_changed"
    assert out[-1]["source"] == "mic"
    assert out[-1]["muted"] is True
    assert out[-1]["micMuted"] is True
    assert out[-1]["desktopMuted"] is False
    assert rec.get_audio_levels() == (0.0, 0.4)

    # Disabled/degraded desktop rejects desktop mute toggles while running or degraded.
    rec._set_running(True)
    rec._desktop_enabled = False
    assert rec.set_source_muted("desktop", True) is False
    rec._desktop_enabled = True
    rec._desktop_runtime_failure = "monitor vanished"
    assert rec.set_source_muted("desktop", True) is False


def test_linux_recorder_mute_zeroes_spools_and_keeps_monitor_watchdog_active(tmp_path):
    from audio import linux_recorder

    rec = linux_recorder.LinuxAudioRecorder(
        mic_device_id="pulse-source:mic0",
        desktop_device_id="pulse-monitor:sink0.monitor",
        output_path=str(tmp_path / "linux_spool.wav"),
        preroll_seconds=0,
        capture_mode="mic-and-desktop",
    )
    mic_written = []
    desktop_written = []

    class FakeSpool:
        def __init__(self, sink):
            self._sink = sink

        def append(self, pcm_bytes):
            self._sink.append(bytes(pcm_bytes))
            return True

    rec._mic_spool = FakeSpool(mic_written)
    rec._desktop_spool = FakeSpool(desktop_written)
    controller = rec._get_mute_controller()
    controller.mic = SourceMuteGate(sample_rate=48000, fade_ms=0.0)
    controller.desktop = SourceMuteGate(sample_rate=48000, fade_ms=0.0)
    rec.set_source_muted("mic", True)
    rec.set_source_muted("desktop", True)

    # Mic spool receives zero-filled int16 PCM and reports 0.0 level while muted.
    raw_mic = np.full((960, 1), 0.5, dtype=np.float32)
    gated_mic = controller.mic.process_float32(raw_mic)
    pcm_mic = (np.clip(gated_mic, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
    rec._mic_spool.append(pcm_mic)
    assert all(b == 0 for b in mic_written[0])
    assert rec.get_audio_levels()[0] == 0.0

    # Desktop spool receives zero-filled stereo PCM while monitor watchdog remains callable.
    raw_desk = np.full((960, 2), 0.4, dtype=np.float32)
    gated_desk = controller.desktop.process_float32(raw_desk)
    pcm_desk = (np.clip(gated_desk, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
    rec._desktop_spool.append(pcm_desk)
    assert all(b == 0 for b in desktop_written[0])
    assert rec.get_audio_levels()[1] == 0.0

    watch_calls = []
    rec._desktop_pulse_name = "sink0.monitor"
    rec._watch_source_names = lambda: (watch_calls.append(1) or {"sink0.monitor"})
    assert rec._monitor_still_listed() is True
    assert len(watch_calls) == 1


def test_stdin_control_sequence_mute_tokens_do_not_trigger_stop_event():
    import threading
    from audio.recorder_stdin import parse_recorder_stdin_control

    stop_event = threading.Event()
    stdin_command = {"cmd": "stop"}
    mute_calls = []
    lines = ["mute_mic\n", "unmute_mic\n", "mute_desktop\n", "invalid_line\n", "cancel\n", "stop\n"]
    for line in lines:
        control = parse_recorder_stdin_control(line)
        if control is None:
            continue
        if control[0] == "terminal":
            stdin_command["cmd"] = control[1]
            stop_event.set()
            break
        if control[0] == "mute":
            mute_calls.append(control[1])
            assert not stop_event.is_set()

    assert mute_calls == [("mic", True), ("mic", False), ("desktop", True)]
    assert stop_event.is_set()
    assert stdin_command["cmd"] == "cancel"


def test_windows_recorder_mute_gates_deferred_and_live_callbacks(tmp_path, monkeypatch, capsys):
    """Windows callbacks must zero muted PCM before deferred queue and spool writes."""
    fake_devices = [
        {"name": "Mic", "maxInputChannels": 1, "defaultSampleRate": 48000.0},
        {"name": "Loopback", "maxInputChannels": 2, "defaultSampleRate": 48000.0},
    ]

    class FakeStream:
        def close(self):
            pass

    class FakePyAudio:
        def get_device_count(self):
            return len(fake_devices)

        def get_device_info_by_index(self, idx):
            return fake_devices[idx]

        def open(self, **kwargs):
            return FakeStream()

        def terminate(self):
            pass

    fake_pa_mod = SimpleNamespace(
        PyAudio=FakePyAudio,
        paInt16=8,
        paContinue=0,
        paComplete=1,
    )
    monkeypatch.setitem(sys.modules, "pyaudiowpatch", fake_pa_mod)
    sys.modules.pop("audio.windows_recorder", None)
    win_mod = importlib.import_module("audio.windows_recorder")

    rec = win_mod.AudioRecorder(
        mic_device_id=0,
        loopback_device_id=1,
        output_path=str(tmp_path / "win_mute.wav"),
        preroll_seconds=0.0,
        capture_mode="mic-and-desktop",
    )
    rec.is_recording = True
    rec.recording_start_time = time.time() - 1.0
    rec.mic_first_capture_time = None
    rec.desktop_first_capture_time = None
    rec.mic_first_callback_time = None
    rec.desktop_first_callback_time = None

    mic_written = []
    desk_written = []

    class FakeSpool:
        def __init__(self, sink):
            self._sink = sink

        def append(self, pcm: bytes, frame_position=None) -> bool:
            self._sink.append((pcm, frame_position))
            return True

    rec._mic_spool = FakeSpool(mic_written)
    rec._desktop_spool = FakeSpool(desk_written)
    # Use zero fade to verify immediate zeroing on the very first deferred chunk too.
    rec._mute_controller = RecorderMuteController(
        include_mic=True,
        include_desktop=True,
        mic_sample_rate=48000,
        desktop_sample_rate=48000,
        fade_ms=0.0,
    )
    capsys.readouterr()

    assert rec.set_source_muted("desktop", True) is True
    assert rec.set_source_muted("mic", True) is True

    loud_desk = np.full((512, 2), 22000, dtype="<i2").tobytes()
    loud_mic = np.full((512, 1), 18000, dtype="<i2").tobytes()

    # Desktop callback arrives BEFORE mic_first_capture_time -> deferred queue must hold only zeros!
    rec._desktop_callback(loud_desk, 512, None, 0)
    assert rec.desktop_level == 0.0
    assert len(rec._deferred_desktop_chunks) == 1
    assert rec._deferred_desktop_chunks[0][1] == b"\x00" * len(loud_desk)

    # Mic callback sets mic_first_capture_time, writes zeroed mic PCM, advances mic_total_bytes,
    # and flushes deferred desktop zeros.
    rec._mic_callback(loud_mic, 512, None, 0)
    assert rec.mic_level == 0.0
    assert rec.mic_total_bytes == len(loud_mic)
    assert rec.mic_first_capture_time is not None
    assert len(mic_written) == 1
    assert mic_written[0][0] == b"\x00" * len(loud_mic)

    # Live desktop callback after mic_first_capture_time also writes strictly zeros.
    rec._desktop_callback(loud_desk, 512, None, 0)
    assert rec.desktop_level == 0.0
    assert len(desk_written) >= 1
    assert all(pcm == b"\x00" * len(loud_desk) for pcm, _ in desk_written)
