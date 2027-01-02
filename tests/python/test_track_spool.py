"""Tests for bounded per-track capture spools."""

from __future__ import annotations

import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "backend"
sys.path.insert(0, str(BACKEND))

from audio.capture_manifest import CaptureManifestCoordinator  # noqa: E402
from audio.track_spool import TrackSpool


def _int16_stereo_frames(frame_count: int, value: int = 1000) -> bytes:
    samples = np.full((frame_count, 2), value, dtype="<i2")
    return samples.tobytes()


class TrackSpoolTests(unittest.TestCase):
    def _open_spool(self, recordings_dir: Path, **kwargs):
        coordinator = CaptureManifestCoordinator.create(
            recordings_dir / "recording_spool.opus",
            started_at_ns=1,
            started_at_iso="2026-07-13T14:00:00.000Z",
        )
        coordinator.add_track("mic", sample_rate=48000, channels=2, dtype="<i2")
        spool = TrackSpool(
            coordinator,
            coordinator.session_dir,
            "mic",
            sample_rate=48000,
            channels=2,
            dtype="<i2",
            **kwargs,
        )
        return coordinator, spool

    def test_append_never_reports_success_for_a_chunk_close_will_drop(self):
        """append() and close() race at every stop: the capture thread is
        blocked inside record() while the main thread closes the spool.

        Returning True for a chunk enqueued after the writer already exited
        would silently drop committed-looking audio, so the closed check and
        the enqueue must be atomic with respect to close().
        """
        with tempfile.TemporaryDirectory() as tmp:
            coordinator, spool = self._open_spool(Path(tmp), flush_interval_s=0.01)
            try:
                chunk = np.zeros((64, 2), dtype="<i2").tobytes()
                accepted = []
                start = threading.Event()

                def writer():
                    start.wait()
                    for _ in range(200):
                        accepted.append(spool.append(chunk))

                thread = threading.Thread(target=writer)
                thread.start()
                start.set()
                time.sleep(0.02)
                result = spool.close()
                thread.join(timeout=5)
                self.assertFalse(thread.is_alive())

                accepted_count = sum(1 for ok in accepted if ok)
                # Every append that returned True must be represented in the
                # durable committed frame count.
                self.assertGreaterEqual(result.committed_frames, accepted_count * 64)
                # And once close() wins, no later append may claim success.
                true_indexes = [i for i, ok in enumerate(accepted) if ok]
                last_true = true_indexes[-1] if true_indexes else -1
                self.assertTrue(all(not ok for ok in accepted[last_true + 1:]))
            finally:
                coordinator.close()

    def test_a_track_of_any_format_has_room_until_the_stall_limit(self):
        """A disk may stand still for 30 seconds, also with many channels."""
        for channels, rate, dtype in ((2, 48000, "<i2"), (18, 48000, "<i2"), (2, 96000, "<f4")):
            with self.subTest(channels=channels, rate=rate), tempfile.TemporaryDirectory() as temp_dir:
                coordinator = CaptureManifestCoordinator.create(
                    Path(temp_dir) / "meeting.opus", started_at_ns=1, started_at_iso="2026-07-13T12:00:00.000Z")
                coordinator.add_track("mic", sample_rate=rate, channels=channels, dtype=dtype)
                hold = threading.Event()
                spool = TrackSpool(
                    coordinator, coordinator.session_dir, "mic", rate, channels, dtype, pause_writer=hold)
                try:
                    second = bytes(rate * channels * np.dtype(dtype).itemsize)
                    self.assertTrue(all(spool.append(second) for _ in range(29)), spool.fail_reason)
                    self.assertGreaterEqual(spool.queue_headroom_seconds, 30)
                    # A small format keeps the room it always had.
                    self.assertGreaterEqual(spool._max_queue_bytes, 8 * 1024 * 1024)
                finally:
                    hold.set()
                    spool.close(discard=True)
                    coordinator.close()

    def test_sequential_writes_and_close_commit_frames(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            recordings_dir = Path(temp_dir)
            coordinator, spool = self._open_spool(
                recordings_dir,
                max_queue_bytes=1024 * 1024,
                segment_bytes=64 * 1024,
                stall_timeout_s=5,
                flush_interval_s=0.05,
            )
            try:
                chunk = _int16_stereo_frames(100)
                self.assertTrue(spool.append(chunk))
                self.assertTrue(spool.append(chunk, frame_position=100))
                result = spool.close(final_frame_count=200)
                self.assertEqual(result.committed_frames, 200)
                self.assertEqual(result.written_frames, 200)
                self.assertGreaterEqual(len(result.segments), 1)
                track = coordinator.get_track("mic")
                self.assertEqual(track["committedFrames"], 200)
                total_bytes = sum(
                    (coordinator.session_dir / name).stat().st_size for name in track["segments"]
                )
                self.assertEqual(total_bytes, 200 * 2 * 2)
            finally:
                coordinator.close()

    def test_frame_position_inserts_silence_and_trims_overlap(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            recordings_dir = Path(temp_dir)
            coordinator, spool = self._open_spool(
                recordings_dir,
                max_queue_bytes=1024 * 1024,
                segment_bytes=64 * 1024,
                stall_timeout_s=5,
                flush_interval_s=0.05,
            )
            try:
                first = _int16_stereo_frames(50, value=11)
                self.assertTrue(spool.append(first, frame_position=0))
                # Gap of 25 frames should become silence.
                second = _int16_stereo_frames(50, value=22)
                self.assertTrue(spool.append(second, frame_position=75))
                # Overlap of 10 frames should trim the start of the new chunk.
                third = _int16_stereo_frames(20, value=33)
                self.assertTrue(spool.append(third, frame_position=115))
                result = spool.close()
                self.assertEqual(result.committed_frames, 135)

                pcm = b"".join(
                    (coordinator.session_dir / name).read_bytes()
                    for name in coordinator.get_track("mic")["segments"]
                )
                samples = np.frombuffer(pcm, dtype="<i2").reshape(-1, 2)
                self.assertEqual(len(samples), 135)
                self.assertTrue(np.all(samples[0:50] == 11))
                self.assertTrue(np.all(samples[50:75] == 0))
                self.assertTrue(np.all(samples[75:125] == 22))
                self.assertTrue(np.all(samples[125:135] == 33))
            finally:
                coordinator.close()

    def test_segment_rollover_with_small_threshold(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            recordings_dir = Path(temp_dir)
            # 400 bytes/segment → 100 stereo int16 frames per segment
            coordinator, spool = self._open_spool(
                recordings_dir,
                max_queue_bytes=1024 * 1024,
                segment_bytes=400,
                stall_timeout_s=5,
                flush_interval_s=0.05,
            )
            try:
                for i in range(5):
                    self.assertTrue(spool.append(_int16_stereo_frames(100), frame_position=i * 100))
                result = spool.close()
                self.assertGreaterEqual(len(result.segments), 5)
                self.assertEqual(result.committed_frames, 500)
            finally:
                coordinator.close()

    def test_hard_cap_rejects_without_dropping_or_blocking(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            recordings_dir = Path(temp_dir)
            soft_warnings = []
            pause = threading.Event()  # cleared → writer paused
            coordinator, spool = self._open_spool(
                recordings_dir,
                max_queue_bytes=64,
                segment_bytes=1024,
                stall_timeout_s=30,
                flush_interval_s=60,
                on_soft_warning=lambda **kwargs: soft_warnings.append(kwargs),
                pause_writer=pause,
            )
            try:
                frame_bytes = 2 * 2  # stereo int16
                chunk = _int16_stereo_frames(4)  # 16 bytes
                self.assertEqual(len(chunk), 16)
                accepted = 0
                while spool.append(chunk):
                    accepted += 1
                    if accepted > 20:
                        self.fail("hard cap never fired")
                self.assertGreater(accepted, 0)
                self.assertFalse(spool.append(chunk))
                self.assertGreaterEqual(len(soft_warnings), 1)

                # Unblock writer and close committed audio.
                pause.set()
                result = spool.close()
                self.assertGreaterEqual(result.committed_frames, 0)
                self.assertLessEqual(
                    result.committed_frames * frame_bytes,
                    accepted * len(chunk),
                )
            finally:
                pause.set()
                coordinator.close()

    def test_writer_exception_makes_append_return_false(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            recordings_dir = Path(temp_dir)
            coordinator, spool = self._open_spool(
                recordings_dir,
                max_queue_bytes=1024 * 1024,
                segment_bytes=64 * 1024,
                stall_timeout_s=5,
                flush_interval_s=0.01,
            )
            try:
                spool._test_raise_on_write = True
                # Give the writer a chance to fail on the first chunk.
                self.assertTrue(spool.append(_int16_stereo_frames(10)))
                deadline = time.time() + 2.0
                rejected = False
                while time.time() < deadline:
                    if not spool.append(_int16_stereo_frames(10)):
                        rejected = True
                        break
                    time.sleep(0.01)
                self.assertTrue(rejected)
            finally:
                coordinator.close()

    def test_close_pads_to_final_frame_count(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            recordings_dir = Path(temp_dir)
            coordinator, spool = self._open_spool(
                recordings_dir,
                max_queue_bytes=1024 * 1024,
                segment_bytes=64 * 1024,
                stall_timeout_s=5,
                flush_interval_s=0.05,
            )
            try:
                self.assertTrue(spool.append(_int16_stereo_frames(40)))
                result = spool.close(final_frame_count=100)
                self.assertEqual(result.committed_frames, 100)
                pcm = b"".join(
                    (coordinator.session_dir / name).read_bytes()
                    for name in coordinator.get_track("mic")["segments"]
                )
                self.assertEqual(len(pcm), 100 * 4)
            finally:
                coordinator.close()

    def test_rejects_misaligned_pcm_bytes(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            recordings_dir = Path(temp_dir)
            coordinator, spool = self._open_spool(recordings_dir)
            try:
                with self.assertRaises(ValueError):
                    spool.append(b"\x00\x01\x02")  # not divisible by frame size
            finally:
                spool.close()
                coordinator.close()

    def test_flush_interval_throttles_manifest_commits(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            recordings_dir = Path(temp_dir)
            coordinator, spool = self._open_spool(
                recordings_dir,
                max_queue_bytes=8 * 1024 * 1024,
                segment_bytes=8 * 1024 * 1024,
                stall_timeout_s=30,
                flush_interval_s=0.1,
            )
            commits = []
            original = coordinator.commit_track

            def counting_commit(*args, **kwargs):
                commits.append(time.monotonic())
                return original(*args, **kwargs)

            coordinator.commit_track = counting_commit  # type: ignore[method-assign]
            try:
                started = time.monotonic()
                # ~50 callbacks over ~0.22s — without throttling this would be ~50 commits.
                for i in range(50):
                    self.assertTrue(spool.append(_int16_stereo_frames(10), frame_position=i * 10))
                    time.sleep(0.004)
                elapsed = time.monotonic() - started
                result = spool.close()
                self.assertEqual(result.committed_frames, 500)
                # Expect roughly elapsed/flush_interval (+ close force + optional rolls).
                expected_upper = int(elapsed / 0.1) + 5
                self.assertLessEqual(
                    len(commits),
                    expected_upper,
                    f"commit_track called {len(commits)} times over {elapsed:.2f}s "
                    f"(upper bound {expected_upper}); flush_interval throttling is broken",
                )
                self.assertGreaterEqual(len(commits), 1)
            finally:
                coordinator.commit_track = original  # type: ignore[method-assign]
                coordinator.close()

    def test_sustained_no_progress_stall_rejects_append(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            recordings_dir = Path(temp_dir)
            pause = threading.Event()
            clock = {"t": 100.0}

            def fake_clock():
                return clock["t"]

            coordinator, spool = self._open_spool(
                recordings_dir,
                max_queue_bytes=1024 * 1024,
                segment_bytes=64 * 1024,
                stall_timeout_s=1.0,
                flush_interval_s=60.0,
                clock=fake_clock,
                pause_writer=pause,
            )
            try:
                chunk = _int16_stereo_frames(4)
                self.assertTrue(spool.append(chunk))
                # Still below stall timeout.
                clock["t"] += 0.5
                self.assertTrue(spool.append(chunk))
                # Past stall_timeout with queued bytes and no commit progress.
                clock["t"] += 1.0
                self.assertFalse(spool.append(chunk))
                self.assertEqual(spool.fail_reason, "sustained no-progress")
            finally:
                pause.set()
                spool.close()
                coordinator.close()

    def test_idle_then_burst_does_not_false_positive_stall(self):
        """Legitimate silence (empty queue) then a burst must not stall the track."""
        with tempfile.TemporaryDirectory() as temp_dir:
            recordings_dir = Path(temp_dir)
            pause = threading.Event()
            clock = {"t": 100.0}

            def fake_clock():
                return clock["t"]

            coordinator, spool = self._open_spool(
                recordings_dir,
                max_queue_bytes=1024 * 1024,
                segment_bytes=64 * 1024,
                stall_timeout_s=1.0,
                flush_interval_s=60.0,
                clock=fake_clock,
                pause_writer=pause,
            )
            try:
                chunk = _int16_stereo_frames(4)
                self.assertTrue(spool.append(chunk))
                pause.set()
                # Drain the first chunk.
                for _ in range(50):
                    if spool.committed_frames >= 4:
                        break
                    time.sleep(0.01)
                pause.clear()
                # Simulate ≥30s of track silence with nothing queued.
                clock["t"] += 45.0
                # Burst resumes — must not fail as sustained no-progress.
                self.assertTrue(spool.append(chunk))
                self.assertIsNone(spool.fail_reason)
            finally:
                pause.set()
                spool.close()
                coordinator.close()

    def test_idle_flush_does_not_spam_manifest_commits(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            recordings_dir = Path(temp_dir)
            clock = {"t": 0.0}
            commits = []

            def fake_clock():
                return clock["t"]

            coordinator, spool = self._open_spool(
                recordings_dir,
                max_queue_bytes=1024 * 1024,
                segment_bytes=64 * 1024,
                stall_timeout_s=60.0,
                flush_interval_s=1.0,
                clock=fake_clock,
                idle_poll_timeout_s=0.005,
            )
            original = coordinator.commit_track

            def counting_commit(*args, **kwargs):
                commits.append(clock["t"])
                return original(*args, **kwargs)

            try:
                coordinator.commit_track = counting_commit  # type: ignore[method-assign]
                chunk = _int16_stereo_frames(8)
                self.assertTrue(spool.append(chunk))
                for _ in range(50):
                    if spool.committed_frames >= 8:
                        break
                    time.sleep(0.01)
                before = len(commits)
                empty_before = spool._idle_empty_polls
                # Advance through at least 10 real Empty polls while idle (~2s fake time).
                deadline = time.monotonic() + 2.0
                while spool._idle_empty_polls - empty_before < 10 and time.monotonic() < deadline:
                    clock["t"] += 0.08
                    time.sleep(0.005)
                self.assertGreaterEqual(spool._idle_empty_polls - empty_before, 10)
                after = len(commits)
                # At most one interval-due flush while idle (~2s of fake time), never one per Empty poll.
                self.assertLessEqual(after - before, 3)
            finally:
                coordinator.commit_track = original  # type: ignore[method-assign]
                spool.close()
                coordinator.close()

    def test_silence_gap_is_clamped(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            recordings_dir = Path(temp_dir)
            coordinator, spool = self._open_spool(
                recordings_dir,
                max_queue_bytes=8 * 1024 * 1024,
                # Larger segments avoid hundreds of Windows temp-file rolls while
                # the writer fills the clamped 180s gap (CI flake: join timeout).
                segment_bytes=2 * 1024 * 1024,
                stall_timeout_s=30.0,
                flush_interval_s=0.05,
                close_join_timeout_s=60.0,
            )
            try:
                chunk = _int16_stereo_frames(10)
                # Jump ~10 minutes ahead — must clamp to ~180s.
                self.assertTrue(spool.append(chunk, frame_position=48000 * 600))
                result = spool.close()
                self.assertIsNone(result.fail_reason)
                self.assertLessEqual(result.committed_frames, 48000 * 180 + 20)
            finally:
                if spool._worker.is_alive():
                    try:
                        spool._queue.put(None)
                    except Exception:
                        pass
                    spool._worker.join(timeout=5.0)
                coordinator.close()

    def test_close_skips_mutation_when_writer_still_alive(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            recordings_dir = Path(temp_dir)
            pause = threading.Event()
            coordinator, spool = self._open_spool(
                recordings_dir,
                max_queue_bytes=1024 * 1024,
                segment_bytes=64 * 1024,
                stall_timeout_s=0.2,
                flush_interval_s=60.0,
                pause_writer=pause,
                close_join_timeout_s=0.3,
            )
            try:
                self.assertTrue(spool.append(_int16_stereo_frames(20)))
                # Keep writer paused so join times out; close must not pad/write.
                result = spool.close(final_frame_count=5000)
                self.assertEqual(result.fail_reason, "writer did not exit at close")
                self.assertLess(result.committed_frames, 5000)
                track = coordinator.get_track("mic")
                total_bytes = sum(
                    (coordinator.session_dir / name).stat().st_size
                    for name in track["segments"]
                ) if track["segments"] else 0
                self.assertLess(total_bytes, 5000 * 4)
            finally:
                pause.set()
                try:
                    spool._queue.put(None)
                except Exception:
                    pass
                spool._worker.join(timeout=2.0)
                coordinator.close()

    def _failed_track(self, coordinator, spool, frames=100):
        """Close to a longer length, as at Stop, and check that only real audio is counted."""
        spool._worker.join(5)
        result = spool.close(final_frame_count=5000)
        track = coordinator.get_track("mic")
        pcm = b"".join((coordinator.session_dir / name).read_bytes() for name in track["segments"])
        counted = np.frombuffer(pcm, dtype="<i2")[: result.committed_frames * 2]
        self.assertIsNotNone(result.fail_reason)
        self.assertEqual(track["committedFrames"], result.committed_frames)
        self.assertEqual(result.committed_frames, frames)
        self.assertEqual(result.written_frames, frames)
        self.assertEqual(len(counted), frames * 2)
        self.assertTrue(np.all(counted == 1000))

    def test_a_track_whose_writer_failed_is_not_padded_with_silence(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            coordinator, spool = self._open_spool(Path(temp_dir))
            try:
                real = spool._apply_chunk

                def broken(payload, position):
                    if spool._written_frames:
                        raise OSError("disk error")
                    real(payload, position)

                spool._apply_chunk = broken
                self.assertTrue(spool.append(_int16_stereo_frames(100)))
                spool.append(_int16_stereo_frames(100))
                self._failed_track(coordinator, spool)
            finally:
                coordinator.close()

    def test_a_failed_segment_roll_does_not_count_what_was_not_written(self):
        for silence in (False, True):
            with self.subTest(silence=silence), tempfile.TemporaryDirectory() as temp_dir:
                # 100 frames in a segment. The commit at the first roll fails.
                coordinator, spool = self._open_spool(Path(temp_dir), segment_bytes=400)
                try:
                    def refuse(*_args, **_kwargs):
                        raise OSError("no space left")

                    coordinator.commit_track = refuse
                    chunk = _int16_stereo_frames(0 if silence else 450)
                    self.assertTrue(spool.append(chunk, frame_position=450 if silence else None))
                    spool._worker.join(5)
                    result = spool.close(final_frame_count=5000)
                    self.assertIn("no space left", result.fail_reason)
                    self.assertEqual((result.written_frames, result.committed_frames), (100, 0))
                finally:
                    coordinator.close()

    def test_audio_that_did_not_reach_the_disk_is_never_committed(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            coordinator, spool = self._open_spool(Path(temp_dir), flush_interval_s=0.01)
            try:
                self.assertTrue(spool.append(_int16_stereo_frames(100)))
                deadline = time.monotonic() + 5
                while spool.committed_frames < 100 and time.monotonic() < deadline:
                    time.sleep(0.005)
                failures = [OSError("I/O error")]

                def fsync(_fd):
                    # The system reports a lost write once. The next call succeeds without the data.
                    if failures:
                        raise failures.pop()

                with patch("audio.track_spool.os.fsync", fsync):
                    self.assertTrue(spool.append(_int16_stereo_frames(100)))
                    self._failed_track(coordinator, spool)
            finally:
                coordinator.close()

    def test_float32_stereo_spool_round_trip(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            recordings_dir = Path(temp_dir)
            coordinator = CaptureManifestCoordinator.create(
                recordings_dir / "recording_f4.opus",
                started_at_ns=1,
                started_at_iso="2026-07-13T15:00:00.000Z",
            )
            try:
                coordinator.add_track("mic", sample_rate=48000, channels=2, dtype="<f4")
                spool = TrackSpool(
                    coordinator,
                    coordinator.session_dir,
                    "mic",
                    sample_rate=48000,
                    channels=2,
                    dtype="<f4",
                    max_queue_bytes=1024 * 1024,
                    segment_bytes=64 * 1024,
                    stall_timeout_s=5,
                    flush_interval_s=0.05,
                )
                samples = np.full((80, 2), 0.25, dtype="<f4")
                self.assertTrue(spool.append(samples.tobytes()))
                result = spool.close()
                self.assertEqual(result.committed_frames, 80)
                pcm = b"".join(
                    (coordinator.session_dir / name).read_bytes()
                    for name in coordinator.get_track("mic")["segments"]
                )
                out = np.frombuffer(pcm, dtype="<f4").reshape(-1, 2)
                self.assertEqual(len(out), 80)
                self.assertTrue(np.allclose(out, 0.25))
            finally:
                coordinator.close()

    def test_close_discard_exits_promptly_when_writer_paused(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            pause = threading.Event()
            coordinator, spool = self._open_spool(
                Path(temp_dir),
                stall_timeout_s=30.0,
                flush_interval_s=60.0,
                pause_writer=pause,
            )
            try:
                self.assertTrue(spool.append(_int16_stereo_frames(100)))
                started = time.monotonic()
                result = spool.close(final_frame_count=48000 * 60, discard=True)
                elapsed = time.monotonic() - started
                self.assertLess(elapsed, 1.0)
                self.assertIsNone(result.fail_reason)
                self.assertEqual(result.committed_frames, 0)
                self.assertEqual(coordinator.get_track("mic")["committedFrames"], 0)
                self.assertIsNone(spool._current_handle)
            finally:
                pause.set()
                coordinator.close()

    def test_close_discard_caps_join_timeout_when_writer_blocked(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            entered = threading.Event()
            release = threading.Event()
            coordinator, spool = self._open_spool(
                Path(temp_dir),
                stall_timeout_s=30.0,
                flush_interval_s=60.0,
            )
            original_write_bytes = spool._write_bytes

            def blocked_write(payload: bytes) -> None:
                entered.set()
                release.wait(timeout=5.0)
                original_write_bytes(payload)

            spool._write_bytes = blocked_write  # type: ignore[method-assign]
            try:
                self.assertTrue(spool.append(_int16_stereo_frames(100)))
                self.assertTrue(entered.wait(timeout=2.0))
                started = time.monotonic()
                result = spool.close(final_frame_count=48000 * 60, discard=True)
                elapsed = time.monotonic() - started
                self.assertLess(elapsed, 2.0)
                self.assertEqual(result.fail_reason, "writer did not exit at close")
                self.assertEqual(result.committed_frames, 0)
            finally:
                release.set()
                spool._worker.join(timeout=2.0)
                coordinator.close()

    def test_close_discard_preserves_smaller_explicit_join_timeout(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            entered = threading.Event()
            release = threading.Event()
            coordinator, spool = self._open_spool(
                Path(temp_dir),
                stall_timeout_s=30.0,
                flush_interval_s=60.0,
                close_join_timeout_s=0.15,
            )
            original_write_bytes = spool._write_bytes

            def blocked_write(payload: bytes) -> None:
                entered.set()
                release.wait(timeout=5.0)
                original_write_bytes(payload)

            spool._write_bytes = blocked_write  # type: ignore[method-assign]
            try:
                self.assertTrue(spool.append(_int16_stereo_frames(100)))
                self.assertTrue(entered.wait(timeout=2.0))
                started = time.monotonic()
                result = spool.close(discard=True)
                elapsed = time.monotonic() - started
                self.assertLess(elapsed, 0.75)
                self.assertEqual(result.fail_reason, "writer did not exit at close")
            finally:
                release.set()
                spool._worker.join(timeout=2.0)
                coordinator.close()

    def test_close_discard_aborts_silence_write_and_skips_commit_and_fsync(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            coordinator, spool = self._open_spool(
                Path(temp_dir),
                max_queue_bytes=8 * 1024 * 1024,
                segment_bytes=4 * 1024 * 1024,
                stall_timeout_s=30.0,
                flush_interval_s=60.0,
            )
            commits = []
            original_commit = coordinator.commit_track

            def counting_commit(*args, **kwargs):
                commits.append((args, kwargs))
                return original_commit(*args, **kwargs)

            coordinator.commit_track = counting_commit  # type: ignore[method-assign]
            first_write = threading.Event()
            real_write_bytes = spool._write_bytes

            def slow_after_first(payload: bytes) -> None:
                real_write_bytes(payload)
                first_write.set()
                time.sleep(0.05)

            spool._write_bytes = slow_after_first  # type: ignore[method-assign]
            try:
                # 180s gap would otherwise write ~34 MiB of silence across many 1 MiB chunks.
                self.assertTrue(spool.append(_int16_stereo_frames(10), frame_position=48000 * 180))
                self.assertTrue(first_write.wait(timeout=2.0))
                commits_before = len(commits)
                fsync_calls = []
                started = time.monotonic()
                with patch("audio.track_spool.sync_handle", side_effect=fsync_calls.append):
                    result = spool.close(final_frame_count=48000 * 600, discard=True)
                elapsed = time.monotonic() - started
                self.assertLess(elapsed, 1.0)
                self.assertIsNone(spool._current_handle)
                self.assertEqual(len(commits), commits_before)
                self.assertEqual(fsync_calls, [])
                self.assertLess(result.written_frames, 48000 * 180)
                self.assertEqual(result.committed_frames, 0)
            finally:
                coordinator.commit_track = original_commit  # type: ignore[method-assign]
                coordinator.close()

    def test_close_discard_does_not_block_when_commit_track_hangs(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            entered_commit = threading.Event()
            release_commit = threading.Event()
            coordinator, spool = self._open_spool(
                Path(temp_dir),
                stall_timeout_s=30.0,
                flush_interval_s=60.0,
                close_join_timeout_s=0.15,
            )
            original_commit = coordinator.commit_track

            def blocked_commit(*args, **kwargs):
                entered_commit.set()
                release_commit.wait(timeout=5.0)
                return original_commit(*args, **kwargs)

            coordinator.commit_track = blocked_commit  # type: ignore[method-assign]
            try:
                self.assertTrue(spool.append(_int16_stereo_frames(100)))
                self.assertTrue(entered_commit.wait(timeout=2.0))
                started = time.monotonic()
                result = spool.close(discard=True)
                elapsed = time.monotonic() - started
                self.assertLess(elapsed, 0.75)
                self.assertEqual(result.fail_reason, "writer did not exit at close")
                self.assertEqual(result.committed_frames, 0)
            finally:
                release_commit.set()
                spool._worker.join(timeout=2.0)
                coordinator.commit_track = original_commit  # type: ignore[method-assign]
                coordinator.close()

    def test_close_discard_skips_commit_track_when_discard_arrives_during_sync(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            in_sync = threading.Event()
            release_sync = threading.Event()
            commits = []

            def controlled_sync(_fd: int) -> None:
                in_sync.set()
                release_sync.wait(timeout=5.0)

            with patch("audio.track_spool.sync_handle", side_effect=controlled_sync):
                coordinator, spool = self._open_spool(
                    Path(temp_dir),
                    stall_timeout_s=30.0,
                    flush_interval_s=60.0,
                )
                original_commit = coordinator.commit_track

                def counting_commit(*args, **kwargs):
                    commits.append((args, kwargs))
                    return original_commit(*args, **kwargs)

                coordinator.commit_track = counting_commit  # type: ignore[method-assign]
                close_result = []

                def run_close() -> None:
                    close_result.append(spool.close(discard=True))

                closer = threading.Thread(target=run_close)
                try:
                    self.assertTrue(spool.append(_int16_stereo_frames(100)))
                    self.assertTrue(in_sync.wait(timeout=2.0))
                    closer.start()
                    deadline = time.monotonic() + 2.0
                    while not spool._discarded and time.monotonic() < deadline:
                        time.sleep(0.005)
                    self.assertTrue(spool._discarded)
                    release_sync.set()
                    closer.join(timeout=2.0)
                    self.assertFalse(closer.is_alive())
                    self.assertEqual(len(close_result), 1)
                    self.assertIsNone(close_result[0].fail_reason)
                    self.assertEqual(commits, [])
                    self.assertEqual(close_result[0].committed_frames, 0)
                finally:
                    release_sync.set()
                    closer.join(timeout=2.0)
                    spool._worker.join(timeout=2.0)
                    coordinator.commit_track = original_commit  # type: ignore[method-assign]
                    coordinator.close()


if __name__ == "__main__":
    unittest.main()
