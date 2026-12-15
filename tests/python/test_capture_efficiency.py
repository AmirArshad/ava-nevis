"""Regression tests for Track 5 live capture loop efficiency optimizations."""

from __future__ import annotations

import os
import sys
import threading
import time
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "backend"
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

from audio.capture_manifest import CaptureManifestCoordinator, CaptureManifestError
from audio.macos_recorder import (
    MacOSAudioRecorder,
    _compute_subsampled_peak,
    _float32_to_pcm_bytes,
)
from audio.swift_audio_capture import SwiftAudioCapture, _float32_peak
from audio.swift_pcm_alignment import SwiftPcmAligner
from audio.track_spool import DEFAULT_FLUSH_INTERVAL_S, TrackSpool


def _open_spool(tmp_path: Path, **spool_kwargs):
    coordinator = CaptureManifestCoordinator.create(
        tmp_path / "eff_session.opus",
        started_at_ns=1,
        started_at_iso="2026-12-15T12:00:00.000Z",
    )
    coordinator.add_track("mic", sample_rate=48000, channels=2, dtype="<f4")
    spool = TrackSpool(
        coordinator,
        coordinator.session_dir,
        "mic",
        sample_rate=48000,
        channels=2,
        dtype="<f4",
        **spool_kwargs,
    )
    return coordinator, spool


def test_track_spool_event_driven_wait_has_zero_idle_empty_polls(tmp_path):
    """Paced audio arrivals (~85 ms apart) must not cause empty poll wakeups."""
    coordinator, spool = _open_spool(tmp_path)
    commits = []
    orig_commit = coordinator.commit_track

    def counting_commit(*args, **kwargs):
        commits.append(kwargs.get("committed_frames", args[2] if len(args) > 2 else None))
        return orig_commit(*args, **kwargs)

    coordinator.commit_track = counting_commit  # type: ignore[method-assign]
    try:
        chunk = np.full((4096, 2), 0.1, dtype=np.float32).tobytes()
        for _ in range(5):
            assert spool.append(chunk)
            time.sleep(0.085)

        assert spool._idle_empty_polls == 0
        t_close = time.perf_counter()
        result = spool.close()
        close_ms = (time.perf_counter() - t_close) * 1000.0

        assert result.fail_reason is None
        assert result.committed_frames == 5 * 4096
        assert close_ms < 250.0
        # 1 initial commit + 1 final sentinel commit (no redundant close rewrite).
        assert len(commits) == 2
        assert DEFAULT_FLUSH_INTERVAL_S >= 3.0
    finally:
        coordinator.commit_track = orig_commit  # type: ignore[method-assign]
        coordinator.close()


def test_track_spool_commits_uncommitted_tail_once_then_blocks_without_polling(tmp_path):
    """After flushing uncommitted frames once on idle, writer blocks with zero wakeups."""
    coordinator, spool = _open_spool(tmp_path, flush_interval_s=0.06)
    commits = []
    orig_commit = coordinator.commit_track

    def counting_commit(*args, **kwargs):
        commits.append(time.monotonic())
        return orig_commit(*args, **kwargs)

    coordinator.commit_track = counting_commit  # type: ignore[method-assign]
    try:
        c1 = np.full((256, 2), 0.2, dtype=np.float32).tobytes()
        c2 = np.full((256, 2), 0.3, dtype=np.float32).tobytes()
        # First chunk triggers initial commit.
        assert spool.append(c1)
        deadline = time.monotonic() + 1.0
        while spool.committed_frames < 256 and time.monotonic() < deadline:
            time.sleep(0.005)
        assert spool.committed_frames == 256

        # Second chunk waits for flush_interval_s (60 ms), commits once, then goes idle.
        assert spool.append(c2)
        deadline = time.monotonic() + 1.0
        while spool.committed_frames < 512 and time.monotonic() < deadline:
            time.sleep(0.005)
        assert spool.committed_frames == 512

        polls_after_commit = spool._idle_empty_polls
        commits_after_flush = len(commits)
        time.sleep(0.22)  # > 3x flush_interval_s while fully committed
        assert spool._idle_empty_polls == polls_after_commit
        assert len(commits) == commits_after_flush

        t_close = time.perf_counter()
        result = spool.close()
        assert (time.perf_counter() - t_close) * 1000.0 < 200.0
        assert result.committed_frames == 512
        # Close must not perform a redundant commit when already committed.
        assert len(commits) == commits_after_flush
    finally:
        coordinator.commit_track = orig_commit  # type: ignore[method-assign]
        coordinator.close()


def test_capture_manifest_batch_coalesces_writes_and_rolls_back_on_error(tmp_path):
    coordinator = CaptureManifestCoordinator.create(
        tmp_path / "batch_test.opus",
        started_at_ns=10,
        started_at_iso="2026-12-15T12:00:00.000Z",
    )
    writes = []
    orig_write = coordinator._write_atomic_unlocked

    def counting_write():
        writes.append(1)
        return orig_write()

    coordinator._write_atomic_unlocked = counting_write  # type: ignore[method-assign]
    try:
        with coordinator.batch():
            coordinator.set_processing_profile("macos-v1")
            coordinator.set_mix_params(mic_volume=1.0, desktop_volume=0.8, mic_boost=2.0)
            coordinator.add_track("mic", sample_rate=48000, channels=2, dtype="<f4")
            coordinator.add_track("desktop", sample_rate=48000, channels=2, dtype="<f4")
            coordinator.set_primary_track("mic")
        assert len(writes) == 1

        # No-op commit_track must not rewrite manifest.json.
        coordinator.commit_track("mic", segments=["mic_0000.pcm.part"], committed_frames=128)
        assert len(writes) == 2
        coordinator.commit_track("mic", segments=["mic_0000.pcm.part"], committed_frames=128)
        assert len(writes) == 2

        # Validation error inside batch rolls back all in-batch mutations without writing.
        with pytest.raises(CaptureManifestError):
            with coordinator.batch():
                coordinator.set_include_desktop(True)
                coordinator.set_state("not-a-valid-state")
        assert len(writes) == 2
        assert coordinator.to_dict().get("includeDesktop") is None
        assert coordinator.state == "recording"
    finally:
        coordinator._write_atomic_unlocked = orig_write  # type: ignore[method-assign]
        coordinator.close()


def test_swift_audio_capture_batches_small_pipe_reads_losslessly():
    """16 x 512-frame writes on stdout pipe batch into ~2 sink calls with exact PCM parity."""
    r_fd, w_fd = os.pipe()
    r_file = os.fdopen(r_fd, "rb", buffering=0)

    class PipeProcess:
        def __init__(self, stdout_file):
            self.stdout = stdout_file
            self._done = False

        def poll(self):
            return 0 if self._done else None

    received = []
    proc = PipeProcess(r_file)
    capture = SwiftAudioCapture(sample_rate=48000, channels=2, helper_path=Path("/nonexistent"))
    capture.audio_sink = lambda arr: (received.append(arr.copy()), True)[1]
    capture.process = proc
    capture._recording_event.set()
    capture._open_wakeup_pipes()

    # 16 small CoreAudio-like writes (512 stereo float32 frames = 4096 bytes each) + 123-frame tail.
    total_frames = 16 * 512 + 123
    expected = (
        np.arange(total_frames * 2, dtype=np.float32).reshape(total_frames, 2)
        / float(total_frames * 2)
        * np.float32(0.5)
    )
    expected[100, 1] = -0.875  # dominant negative peak check

    reader = threading.Thread(target=capture._read_audio_data, daemon=True)
    reader.start()

    try:
        offset = 0
        while offset < 16 * 512:
            os.write(w_fd, expected[offset : offset + 512].tobytes())
            offset += 512
            time.sleep(0.002)
        # Write uneven tail and close pipe (EOF).
        os.write(w_fd, expected[offset:].tobytes())
        os.close(w_fd)
        w_fd = -1
        proc._done = True

        reader.join(timeout=3.0)
        assert not reader.is_alive()
    finally:
        if w_fd >= 0:
            os.close(w_fd)
        r_file.close()
        capture._close_wakeup_pipes()

    assert len(received) < 16, f"Expected batched reads (<16 chunks), got {len(received)}"
    merged = np.concatenate(received, axis=0)
    assert merged.dtype == np.float32
    assert merged.shape == expected.shape
    np.testing.assert_array_equal(merged, expected)
    assert capture.read_peak_level == pytest.approx(0.875, abs=1e-6)


def test_swift_audio_capture_self_pipe_wakes_readers_immediately_on_stop():
    """Both stdout and stderr reader threads wake in <100 ms via wakeup self-pipe."""
    out_r, out_w = os.pipe()
    err_r, err_w = os.pipe()
    out_file = os.fdopen(out_r, "rb", buffering=0)
    err_file = os.fdopen(err_r, "rb", buffering=0)

    class HungProcess:
        def __init__(self, stdout_f, stderr_f):
            self.stdout = stdout_f
            self.stderr = stderr_f

        def poll(self):
            return None  # Simulates an unreaped child that never closes its pipes

    capture = SwiftAudioCapture(sample_rate=48000, channels=2, helper_path=Path("/nonexistent"))
    capture.process = HungProcess(out_file, err_file)
    capture._recording_event.set()
    capture._open_wakeup_pipes()

    t_out = threading.Thread(target=capture._read_audio_data, daemon=True)
    t_err = threading.Thread(target=capture._read_status_messages, daemon=True)
    t_out.start()
    t_err.start()
    try:
        # Let both threads enter blocking select().
        time.sleep(0.03)
        assert t_out.is_alive()
        assert t_err.is_alive()

        t0 = time.perf_counter()
        capture._recording_event.clear()
        capture._signal_wakeup_pipes()
        t_out.join(timeout=1.0)
        t_err.join(timeout=1.0)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

        assert not t_out.is_alive()
        assert not t_err.is_alive()
        assert elapsed_ms < 200.0
    finally:
        capture._close_wakeup_pipes()
        os.close(out_w)
        os.close(err_w)
        out_file.close()
        err_file.close()


def test_float32_peak_and_pcm_serialization_helpers():
    assert _float32_peak(np.array([], dtype=np.float32)) == 0.0
    assert _float32_peak(np.zeros((64, 2), dtype=np.float32)) == 0.0
    arr = np.array([[0.25, -0.75], [0.5, -0.1]], dtype=np.float32)
    assert _float32_peak(arr) == pytest.approx(0.75)
    assert _compute_subsampled_peak(arr, stride=1) == pytest.approx(0.75)
    assert np.isnan(_float32_peak(np.array([0.1, np.nan], dtype=np.float32)))

    # Contiguous float32 fast path vs non-contiguous view produce identical bytes.
    raw = _float32_to_pcm_bytes(arr)
    assert raw == arr.tobytes()
    strided = arr[:, ::-1]
    assert not strided.flags.c_contiguous
    assert _float32_to_pcm_bytes(strided) == np.ascontiguousarray(strided, dtype="<f4").tobytes()

    # SwiftPcmAligner fast path matches general alignment.
    aligner = SwiftPcmAligner(channels=2)
    frames = aligner.process_audio_bytes(raw)
    assert frames is not None
    assert frames.dtype == np.float32
    assert frames.shape == (2, 2)
    np.testing.assert_array_equal(frames, arr)


def test_macos_recorder_sink_updates_desktop_level_and_batches_manifest_setup(tmp_path):
    recorder = MacOSAudioRecorder(
        mic_device_id=0,
        desktop_device_id=0,
        output_path=str(tmp_path / "mac_eff.opus"),
        preroll_seconds=0,
        capture_mode="mic-and-desktop",
    )
    # Ensure desktop capture placeholder exists so both tracks open.
    recorder.desktop_capture = object()
    recorder._open_capture_spools(mic_channels=2)
    try:
        chunk = np.full((64, 2), -0.42, dtype=np.float32)
        assert recorder._desktop_audio_sink(chunk) is True
        mic_lvl, desk_lvl = recorder.get_audio_levels()
        assert mic_lvl == 0.0
        assert desk_lvl == pytest.approx(0.42, abs=1e-5)

        # Muting zeroes desktop level immediately and on subsequent sink chunks.
        assert recorder.set_source_muted("desktop", True) is True
        assert recorder.get_audio_levels()[1] == 0.0
        assert recorder._desktop_audio_sink(chunk) is True
        assert recorder.get_audio_levels()[1] == 0.0

        # Stopping signals all event-driven waits instantaneously.
        ext_stop = threading.Event()
        recorder._external_stop_event = ext_stop
        recorder._set_running(True)
        assert not recorder._get_stop_signal().is_set()
        assert not recorder._get_desktop_wake_event().is_set()
        recorder._set_running(False)
        assert recorder._get_stop_signal().is_set()
        assert recorder._get_desktop_wake_event().is_set()
        assert ext_stop.is_set()
    finally:
        recorder._release_capture_spools()
