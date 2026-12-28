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

# The Swift helper ships only on macOS and its readers select() on real pipes, which POSIX
# allows and Windows does not (select there takes sockets only). On Windows the reader would
# exit at once and the test's own os.write would then block forever on the full 4 KiB pipe.
# These tests keep real pipes and run on the macOS and Linux CI jobs.
requires_selectable_pipes = pytest.mark.skipif(
    sys.platform == "win32",
    reason="macOS Swift helper readers need select() on pipes, which Windows does not support",
)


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
        assert DEFAULT_FLUSH_INTERVAL_S == 1.0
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


@requires_selectable_pipes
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


@requires_selectable_pipes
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
        assert recorder._write_gated_desktop_chunk(recorder._gate_desktop_chunk(chunk)) is True
        mic_lvl, desk_lvl = recorder.get_audio_levels()
        assert mic_lvl == 0.0
        assert desk_lvl == pytest.approx(0.42, abs=1e-5)

        # Muting zeroes desktop level immediately and on subsequent sink chunks.
        assert recorder.set_source_muted("desktop", True) is True
        assert recorder.get_audio_levels()[1] == 0.0
        assert recorder._write_gated_desktop_chunk(recorder._gate_desktop_chunk(chunk)) is True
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


@requires_selectable_pipes
def test_swift_capture_mid_batch_mute_and_unmute_preserve_capture_time_mute_state(tmp_path):
    """H1: mute->unmute and unmute->mute mid-batch never leak nonzero muted frames to spool."""
    from audio.mute_gate import SourceMuteGate

    def run_transition(*, start_muted: bool, end_muted: bool) -> np.ndarray:
        r_fd, w_fd = os.pipe()
        r_file = os.fdopen(r_fd, "rb", buffering=0)

        class PipeProcess:
            def __init__(self, stdout_file):
                self.stdout = stdout_file
                self._done = False

            def poll(self):
                return 0 if self._done else None

        gate = SourceMuteGate(sample_rate=48000, fade_ms=0.0)
        gate.set_muted(start_muted)
        first_chunk_gated = threading.Event()
        gated_calls = 0

        def counting_gate(arr: np.ndarray) -> np.ndarray:
            nonlocal gated_calls
            out = gate.process_float32(arr)
            gated_calls += 1
            if gated_calls == 1:
                first_chunk_gated.set()
            return out

        received: list[np.ndarray] = []
        proc = PipeProcess(r_file)
        capture = SwiftAudioCapture(
            sample_rate=48000,
            channels=2,
            helper_path=Path("/nonexistent"),
            audio_filter=counting_gate,
            audio_sink=lambda arr: (received.append(arr.copy()), True)[1],
        )
        capture.process = proc
        capture._recording_event.set()
        capture._open_wakeup_pipes()

        # Two small 512-frame chunks (<4096 batch target) so both would sit in one batch.
        first_pcm = np.full((512, 2), 0.75, dtype=np.float32)
        second_pcm = np.full((512, 2), 0.5, dtype=np.float32)

        reader = threading.Thread(target=capture._read_audio_data, daemon=True)
        reader.start()
        try:
            os.write(w_fd, first_pcm.tobytes())
            assert first_chunk_gated.wait(timeout=2.0), "first chunk was not gated in time"
            # Flip mute mid-batch BEFORE the 4096-frame threshold or 60 ms deadline fires.
            gate.set_muted(end_muted)
            os.write(w_fd, second_pcm.tobytes())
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

        assert received, "expected audio chunks to reach sink"
        return np.concatenate(received, axis=0)

    # mute -> unmute: first 512 frames were muted and MUST be all zero; next 512 unmuted.
    mute_to_unmute = run_transition(start_muted=True, end_muted=False)
    assert mute_to_unmute.shape == (1024, 2)
    assert float(np.max(np.abs(mute_to_unmute[:512]))) == 0.0
    np.testing.assert_allclose(mute_to_unmute[512:], 0.5, atol=1e-6)

    # unmute -> mute: first 512 frames were unmuted; next 512 were muted and MUST be all zero.
    unmute_to_mute = run_transition(start_muted=False, end_muted=True)
    assert unmute_to_mute.shape == (1024, 2)
    np.testing.assert_allclose(unmute_to_mute[:512], 0.75, atol=1e-6)
    assert float(np.max(np.abs(unmute_to_mute[512:]))) == 0.0


@requires_selectable_pipes
def test_swift_capture_batching_does_not_shift_first_audio_time(monkeypatch):
    """M8: first_audio_time reflects arrival of first contributing bytes, not delayed batch flush."""
    r_fd, w_fd = os.pipe()
    r_file = os.fdopen(r_fd, "rb", buffering=0)

    class PipeProcess:
        def __init__(self, stdout_file):
            self.stdout = stdout_file
            self._done = False

        def poll(self):
            return 0 if self._done else None

    ingested = threading.Event()
    ingest_times: list[float] = []
    read_times: list[float] = []
    real_read = os.read

    def timed_read(fd, size):
        # A busy machine may start the reader late. The arrival is the moment the read returns.
        data = real_read(fd, size)
        if fd == r_fd and data:
            read_times.append(time.monotonic())
        return data

    monkeypatch.setattr(os, "read", timed_read)

    def sink(_arr: np.ndarray) -> bool:
        ingest_times.append(time.monotonic())
        ingested.set()
        return True

    proc = PipeProcess(r_file)
    capture = SwiftAudioCapture(
        sample_rate=48000,
        channels=2,
        helper_path=Path("/nonexistent"),
        audio_sink=sink,
    )
    capture.process = proc
    capture._recording_event.set()
    capture._open_wakeup_pipes()

    reader = threading.Thread(target=capture._read_audio_data, daemon=True)
    reader.start()
    try:
        small_chunk = np.full((256, 2), 0.25, dtype=np.float32).tobytes()
        os.write(w_fd, small_chunk)
        # Wait for the 60 ms batch deadline to flush this partial chunk.
        assert ingested.wait(timeout=2.0)
        t_flushed = ingest_times[0]
        os.close(w_fd)
        w_fd = -1
        proc._done = True
        reader.join(timeout=2.0)
    finally:
        if w_fd >= 0:
            os.close(w_fd)
        r_file.close()
        capture._close_wakeup_pipes()

    assert capture.first_audio_time is not None
    # Flush happened ~60 ms after the read, but first_audio_time stayed anchored to that read.
    assert (t_flushed - capture.first_audio_time) >= 0.035
    assert abs(capture.first_audio_time - read_times[0]) < 0.03


def test_swift_capture_open_wakeup_pipes_closes_fds_on_partial_failure(monkeypatch):
    """L4: partial failure during _open_wakeup_pipes must not leak already-allocated fds."""
    capture = SwiftAudioCapture(sample_rate=48000, channels=2, helper_path=Path("/nonexistent"))
    real_pipe = os.pipe
    real_close = os.close
    opened_fds: list[int] = []
    closed_fds: list[int] = []
    pipe_calls = 0

    def flaky_pipe():
        nonlocal pipe_calls
        pipe_calls += 1
        if pipe_calls == 2:
            raise OSError("EMFILE simulated")
        r, w = real_pipe()
        opened_fds.extend((r, w))
        return r, w

    def tracking_close(fd: int):
        closed_fds.append(fd)
        real_close(fd)

    monkeypatch.setattr(os, "pipe", flaky_pipe)
    monkeypatch.setattr(os, "close", tracking_close)

    with pytest.raises(OSError, match="EMFILE simulated"):
        capture._open_wakeup_pipes()

    assert len(opened_fds) == 2
    assert set(opened_fds).issubset(set(closed_fds))
    assert capture._audio_wakeup_r is None
    assert capture._audio_wakeup_w is None
    assert capture._status_wakeup_r is None
    assert capture._status_wakeup_w is None


def test_manifest_commit_retries_transient_permission_error_and_rolls_back_on_persistent_failure(
    tmp_path, monkeypatch
):
    """H4: transient PermissionError retries succeed; persistent failure rolls back & never suppresses."""
    from audio import capture_manifest as cm_mod

    monkeypatch.setattr(cm_mod, "_MANIFEST_REPLACE_BACKOFF_S", (0.001, 0.001))
    coordinator = CaptureManifestCoordinator.create(
        tmp_path / "perm_test.opus",
        started_at_ns=100,
        started_at_iso="2026-12-15T12:00:00.000Z",
    )
    coordinator.add_track("mic", sample_rate=48000, channels=2, dtype="<f4")

    real_replace = os.replace
    transient_attempts = 0

    def flaky_once_replace(src, dst):
        nonlocal transient_attempts
        transient_attempts += 1
        if transient_attempts <= 2:
            raise PermissionError("sharing violation")
        return real_replace(src, dst)

    try:
        # 1. Transient sharing violation succeeds on retry.
        monkeypatch.setattr(os, "replace", flaky_once_replace)
        coordinator.commit_track("mic", segments=["mic_0000.pcm.part"], committed_frames=512)
        assert transient_attempts == 3
        assert coordinator.get_track("mic")["committedFrames"] == 512

        # 2. Persistent PermissionError rolls back in-memory state and never suppresses retry.
        fail_attempts = 0

        def always_fail_replace(_src, _dst):
            nonlocal fail_attempts
            fail_attempts += 1
            raise PermissionError("locked manifest")

        monkeypatch.setattr(os, "replace", always_fail_replace)
        with pytest.raises(PermissionError, match="locked manifest"):
            coordinator.commit_track("mic", segments=["mic_0000.pcm.part"], committed_frames=1024)
        assert coordinator.get_track("mic")["committedFrames"] == 512

        # Next commit with same 1024 frames must NOT be treated as a no-op!
        monkeypatch.setattr(os, "replace", real_replace)
        coordinator.commit_track("mic", segments=["mic_0000.pcm.part"], committed_frames=1024)
        assert coordinator.get_track("mic")["committedFrames"] == 1024
    finally:
        monkeypatch.setattr(os, "replace", real_replace)
        coordinator.close()


def test_track_spool_does_not_advance_committed_frames_on_manifest_permission_error(
    tmp_path, monkeypatch
):
    """H4: TrackSpool marks failed and preserves durable committed_frames on PermissionError."""
    from audio import capture_manifest as cm_mod

    monkeypatch.setattr(cm_mod, "_MANIFEST_REPLACE_BACKOFF_S", (0.001,))
    coordinator, spool = _open_spool(tmp_path, flush_interval_s=0.05)
    real_replace = os.replace
    try:
        c1 = np.full((256, 2), 0.1, dtype=np.float32).tobytes()
        assert spool.append(c1)
        deadline = time.monotonic() + 1.0
        while spool.committed_frames < 256 and time.monotonic() < deadline:
            time.sleep(0.005)
        assert spool.committed_frames == 256

        # Now fail all subsequent manifest replacements with PermissionError.
        monkeypatch.setattr(
            os,
            "replace",
            lambda _src, _dst: (_ for _ in ()).throw(PermissionError("antivirus lock")),
        )
        c2 = np.full((256, 2), 0.2, dtype=np.float32).tobytes()
        assert spool.append(c2)
        result = spool.close()
        assert result.fail_reason is not None
        assert "manifest commit failed" in result.fail_reason
        assert result.committed_frames == 256
        assert coordinator.get_track("mic")["committedFrames"] == 256
    finally:
        monkeypatch.setattr(os, "replace", real_replace)
        coordinator.close()


def test_track_spool_commit_oserror_does_not_busy_spin_and_closes_promptly(tmp_path):
    """H1: Manifest commit OSError must not busy-spin _writer_loop or hang close()."""
    coordinator, spool = _open_spool(tmp_path, flush_interval_s=0.05)
    commit_calls = 0
    original_commit = coordinator.commit_track

    def failing_commit(*args, **kwargs):
        nonlocal commit_calls
        commit_calls += 1
        if commit_calls == 1:
            return original_commit(*args, **kwargs)
        raise OSError("disk full during manifest commit")

    coordinator.commit_track = failing_commit  # type: ignore[method-assign]
    try:
        chunk = np.full((256, 2), 0.1, dtype=np.float32).tobytes()
        assert spool.append(chunk)
        deadline = time.monotonic() + 2.0
        while spool.committed_frames < 256 and time.monotonic() < deadline:
            time.sleep(0.005)
        assert spool.committed_frames == 256

        # Trigger a second commit past flush_interval_s that fails with OSError.
        time.sleep(0.07)
        assert spool.append(chunk)

        # Wait for the writer thread to see the failure and exit cleanly rather than spinning.
        spool._worker.join(timeout=2.0)
        assert not spool._worker.is_alive(), "writer thread stayed alive / busy-spun after commit OSError"
        assert commit_calls == 2, f"expected 1 success + 1 failed commit, got {commit_calls}"

        # Ensure subsequent appends reject immediately and close() returns promptly.
        assert not spool.append(chunk)
        started_close = time.monotonic()
        result = spool.close()
        close_elapsed = time.monotonic() - started_close
        assert close_elapsed < 1.0, f"close() took {close_elapsed:.2f}s"
        assert result.fail_reason is not None
        assert "manifest commit failed" in result.fail_reason
        assert result.committed_frames == 256
        assert commit_calls == 2
    finally:
        coordinator.commit_track = original_commit  # type: ignore[method-assign]
        coordinator.close()


def test_capture_manifest_batch_resets_depth_and_rolls_back_on_base_exception(tmp_path):
    """L3: KeyboardInterrupt inside batch() must reset _batch_depth and roll back state."""
    coordinator = CaptureManifestCoordinator.create(
        tmp_path / "batch_base_exc.opus",
        started_at_ns=1,
        started_at_iso="2026-07-13T10:00:00.000Z",
    )
    try:
        coordinator.add_track("mic", sample_rate=48000, channels=2, dtype="<f4")
        coordinator.commit_track("mic", segments=["mic_0000.pcm.part"], committed_frames=100)
        with pytest.raises(KeyboardInterrupt):
            with coordinator.batch():
                coordinator.commit_track("mic", segments=["mic_0000.pcm.part"], committed_frames=999)
                raise KeyboardInterrupt("simulated ctrl-c")

        assert coordinator._batch_depth == 0
        assert coordinator._batch_dirty is False
        assert coordinator.get_track("mic")["committedFrames"] == 100

        # Subsequent commits must still persist normally.
        coordinator.commit_track("mic", segments=["mic_0000.pcm.part"], committed_frames=200)
        assert coordinator.get_track("mic")["committedFrames"] == 200
    finally:
        coordinator.close()


def test_macos_recorder_main_emits_live_recording_thread_failed_on_mic_stall(
    tmp_path, monkeypatch
):
    """M5: Mic stall setting _external_stop_event must still emit live RECORDING_THREAD_FAILED."""
    import io
    import json
    import sys
    from audio import macos_recorder

    emitted_messages = []

    class FakeMacOSRecorder:
        def __init__(self, **kwargs):
            self.is_running = False
            self._running_lock = threading.Lock()
            self._error_lock = threading.Lock()
            self._error_event = threading.Event()
            self._last_error = None
            self._external_stop_event = None
            self.recording_failure = None
            self.recording_duration = 0.0
            self.final_output_path = None
            self.desktop_diagnostics = {}
            self.transcription_selection = None
            self.output_path = kwargs["output_path"]

        def start_recording(self):
            self.is_running = True
            return True

        def is_recording(self):
            with self._running_lock:
                return self.is_running

        def _has_async_recording_error(self):
            return self._error_event.is_set()

        def _consume_desktop_helper_failure(self):
            return None

        check_microphone_data = _consume_desktop_helper_failure

        def get_audio_levels(self):
            # Simulate mic writer stall: record error, then _set_running(False)
            # sets _external_stop_event while main loop is about to re-check it.
            with self._error_lock:
                self._last_error = "Audio capture writer stalled"
            self._error_event.set()
            with self._running_lock:
                self.is_running = False
            if self._external_stop_event is not None:
                self._external_stop_event.set()
            return (0.1, 0.0)

        def stop_recording(self):
            self.recording_failure = {
                "code": "RECORDING_THREAD_FAILED",
                "message": "Audio capture writer stalled",
            }
            return False

        def cancel_recording(self):
            return True

        def _resolve_recoverable_output_path(self):
            return None

        def _abort_startup(self):
            pass

    monkeypatch.setattr(macos_recorder, "MacOSAudioRecorder", FakeMacOSRecorder)
    monkeypatch.setattr(macos_recorder, "log_recorder_ffmpeg_path", lambda: None)
    monkeypatch.setattr(macos_recorder, "_send_configuring_devices_event", lambda: None)
    monkeypatch.setattr(macos_recorder, "_send_json_message", lambda payload: emitted_messages.append(payload))
    monkeypatch.setattr(
        macos_recorder,
        "_send_error_message",
        lambda code, message, **extra: emitted_messages.append(
            {"type": "error", "code": code, "message": message, **extra}
        ),
    )
    monkeypatch.setattr(
        macos_recorder,
        "sd",
        type("FakeSD", (), {"query_devices": staticmethod(lambda: [])})(),
        raising=False,
    )
    stdin_release = threading.Event()

    class BlockingStdin:
        def __iter__(self):
            stdin_release.wait(timeout=5.0)
            return iter(())

    monkeypatch.setattr(sys, "stdin", BlockingStdin())
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "macos_recorder.py",
            "--mic",
            "0",
            "--loopback",
            "0",
            "--capture-mode",
            "mic-only",
            "--output",
            str(tmp_path / "stall.opus"),
        ],
    )

    try:
        with pytest.raises(SystemExit) as exc_info:
            macos_recorder.main()
        assert exc_info.value.code == 1
    finally:
        stdin_release.set()

    live_errors = [
        m for m in emitted_messages
        if m.get("type") == "error" and m.get("code") == "RECORDING_THREAD_FAILED"
    ]
    assert len(live_errors) == 1, f"expected live RECORDING_THREAD_FAILED event, got: {emitted_messages}"
    assert "stalled" in live_errors[0]["message"].lower()
    final_results = [m for m in emitted_messages if m.get("success") is False]
    assert len(final_results) == 1
    assert final_results[0]["code"] == "RECORDING_THREAD_FAILED"
