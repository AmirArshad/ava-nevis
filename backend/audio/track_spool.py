"""Bounded segmented PCM track spool with non-blocking callback enqueue.

Callbacks copy contiguous PCM into a byte-counted queue and return immediately.
A writer thread owns segment files, rolls at ``segment_bytes``, fsyncs at least
once per ``flush_interval_s``, then atomically advances ``committedFrames``.
In-memory ``writtenFrames`` may be newer between commits.

``append`` returns ``False`` on hard-cap overflow, sustained no-progress, or a
writer exception. It never blocks and never silently drops the chunk.
"""

from __future__ import annotations

import math
import os
import queue
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, List, Optional, Union

import numpy as np

from .capture_manifest import CaptureManifestCoordinator, CaptureManifestError
from .disk_sync import sync_handle

PathLike = Union[str, Path]

# The least room of a queue. A format with more bytes per second gets room until the stall limit.
DEFAULT_MAX_QUEUE_BYTES = 8 * 1024 * 1024
DEFAULT_SEGMENT_BYTES = 64 * 1024 * 1024
DEFAULT_SEGMENT_BUFFER_BYTES = 256 * 1024
DEFAULT_STALL_TIMEOUT_S = 30.0
DEFAULT_FLUSH_INTERVAL_S = 1.0
SOFT_HIGH_WATER_RATIO = 0.75
# Hours of silence can take the disk a minute to write. The sound behind it may use this many
# times the normal queue meanwhile.
SILENCE_QUEUE_FACTOR = 8
# Bound silence-fill allocations independently of segment size (64 MiB segments
# must not imply 64 MiB zero buffers for long Windows desktop gaps).
MAX_SILENCE_CHUNK_BYTES = 1 * 1024 * 1024
# Match the macOS helper gap-fill policy: clamp single position jumps so an
# NTP/suspend skew cannot materialize unbounded zeros mid-capture.
MAX_SILENCE_GAP_SECONDS = 180.0


class TrackSpoolBackpressureError(RuntimeError):
    """Raised by recorders when ``TrackSpool.append`` returns False."""


@dataclass
class TrackSpoolResult:
    written_frames: int
    committed_frames: int
    segments: List[str]
    soft_warning_emitted: bool
    fail_reason: Optional[str] = None


def _dtype_itemsize(dtype: str) -> int:
    return int(np.dtype(dtype).itemsize)


def frame_byte_size(channels: int, dtype: str) -> int:
    if channels <= 0:
        raise ValueError("channels must be positive")
    return channels * _dtype_itemsize(dtype)


def queue_headroom_seconds(
    *,
    max_queue_bytes: int,
    sample_rate: int,
    channels: int,
    dtype: str,
) -> float:
    if sample_rate <= 0:
        raise ValueError("sample_rate must be positive")
    bytes_per_second = sample_rate * frame_byte_size(channels, dtype)
    return float(max_queue_bytes) / float(bytes_per_second)


class TrackSpool:
    def __init__(
        self,
        manifest_coordinator: CaptureManifestCoordinator,
        session_dir: PathLike,
        track_name: str,
        sample_rate: int,
        channels: int,
        dtype: str,
        *,
        max_queue_bytes: Optional[int] = None,
        segment_bytes: int = DEFAULT_SEGMENT_BYTES,
        stall_timeout_s: float = DEFAULT_STALL_TIMEOUT_S,
        flush_interval_s: float = DEFAULT_FLUSH_INTERVAL_S,
        on_soft_warning: Optional[Callable[..., None]] = None,
        max_silence_gap_s: Optional[float] = MAX_SILENCE_GAP_SECONDS,
        clock: Callable[[], float] = time.monotonic,
        pause_writer: Optional[threading.Event] = None,
        close_join_timeout_s: Optional[float] = None,
        idle_poll_timeout_s: Optional[float] = None,
    ) -> None:
        if max_queue_bytes is not None and max_queue_bytes <= 0:
            raise ValueError("max_queue_bytes must be positive")
        if segment_bytes <= 0:
            raise ValueError("segment_bytes must be positive")
        if stall_timeout_s <= 0:
            raise ValueError("stall_timeout_s must be positive")
        if flush_interval_s <= 0:
            raise ValueError("flush_interval_s must be positive")
        if idle_poll_timeout_s is not None and idle_poll_timeout_s <= 0:
            raise ValueError("idle_poll_timeout_s must be positive")

        self._coordinator = manifest_coordinator
        self._session_dir = Path(session_dir)
        self._track_name = track_name
        self._sample_rate = sample_rate
        self._channels = channels
        self._dtype = dtype
        self._frame_bytes = frame_byte_size(channels, dtype)
        if max_queue_bytes is None:
            max_queue_bytes = max(
                DEFAULT_MAX_QUEUE_BYTES, math.ceil(stall_timeout_s * sample_rate) * self._frame_bytes
            )
        self._max_queue_bytes = int(max_queue_bytes)
        self._queue_limit_bytes = self._max_queue_bytes
        self._segment_bytes = int(segment_bytes)
        self._stall_timeout_s = float(stall_timeout_s)
        self._flush_interval_s = float(flush_interval_s)
        self._idle_poll_timeout_s = (
            float(idle_poll_timeout_s) if idle_poll_timeout_s is not None else None
        )
        self._max_silence_gap_s = max_silence_gap_s
        self._idle_empty_polls = 0
        self._on_soft_warning = on_soft_warning
        self._clock = clock
        self._close_join_timeout_s = close_join_timeout_s

        self._queue: queue.Queue[Optional[tuple[bytes, Optional[int]]]] = queue.Queue()
        self._queued_bytes = 0
        self._queued_lock = threading.Lock()
        # Set when the queue transitions empty→nonempty; cleared when drained.
        # Stall detection uses this (writer stuck with pending work), not idle gaps.
        self._pending_since: Optional[float] = None
        self._written_at: Optional[float] = None
        self._soft_warning_emitted = False
        self._failed = False
        self._commit_failed = False
        self._fail_reason: Optional[str] = None
        self._closed = False
        self._discarded = False
        self._silence_gap_warning_emitted = False

        self._written_frames = 0
        self._committed_frames = 0
        self._segments: List[str] = []
        self._committed_segments: List[str] = []
        self._current_handle = None
        self._current_segment_name: Optional[str] = None
        self._current_segment_bytes = 0
        self._handle_dirty = False
        self._segment_index = 0
        # Advances on every executed flush — used for interval_due so idle tracks
        # do not fsync+rewrite the manifest on every Empty poll.
        self._last_flush_at = self._clock()
        self._commit_lock = threading.Lock()

        # Test seams (optional).
        self._test_block_writer = pause_writer
        self._test_raise_on_write = False

        self._worker = threading.Thread(
            target=self._writer_loop,
            name=f"track-spool-{track_name}",
            daemon=True,
        )
        self._worker.start()

    @property
    def queue_headroom_seconds(self) -> float:
        return queue_headroom_seconds(
            max_queue_bytes=self._max_queue_bytes,
            sample_rate=self._sample_rate,
            channels=self._channels,
            dtype=self._dtype,
        )

    def has_room(self, more_bytes: int) -> bool:
        """Whether this much more audio fits into the queue now."""
        return self._queued_bytes + more_bytes <= self._queue_limit_bytes

    @property
    def written_frames(self) -> int:
        return self._written_frames

    @property
    def committed_frames(self) -> int:
        with self._commit_lock:
            return self._committed_frames

    @property
    def fail_reason(self) -> Optional[str]:
        return self._fail_reason

    def append(self, pcm: bytes, frame_position: Optional[int] = None) -> bool:
        """Queue audio. A ``frame_position`` behind the end of the track is reached with silence, also without audio."""
        if self._closed or self._failed:
            return False
        if type(pcm) is bytes:
            payload = pcm
        elif isinstance(pcm, (bytes, bytearray, memoryview)):
            payload = bytes(pcm)
        else:
            raise TypeError("pcm must be bytes-like")
        payload_len = len(payload)
        if payload_len % self._frame_bytes != 0:
            raise ValueError(
                f"PCM byte length {payload_len} is not divisible by frame size {self._frame_bytes}"
            )
        if frame_position is not None:
            if isinstance(frame_position, bool) or not isinstance(frame_position, int) or frame_position < 0:
                raise ValueError("frame_position must be a non-negative int")

        # The closed check, stall check, byte accounting, and enqueue all happen
        # under one lock, and close() flips _closed under the same lock. Without
        # that, a chunk could pass the check, close() could complete (writer
        # joined, segments closed), and the enqueue would then report success
        # for bytes nobody will ever write.
        with self._queued_lock:
            if self._closed or self._failed:
                return False
            if (
                self._queued_bytes > 0
                and self._pending_since is not None
                and (self._clock() - self._pending_since) >= self._stall_timeout_s
            ):
                self._mark_failed("sustained no-progress")
                return False
            if self._queued_bytes + payload_len > self._queue_limit_bytes:
                self._mark_failed("hard queue cap exceeded")
                return False
            was_empty = self._queued_bytes <= 0
            self._queued_bytes += payload_len
            if was_empty and self._queued_bytes > 0:
                self._pending_since = self._clock()
            queued_after, limit = self._queued_bytes, self._queue_limit_bytes
            try:
                self._queue.put_nowait((payload, frame_position))
            except queue.Full:
                self._queued_bytes = max(0, self._queued_bytes - payload_len)
                if self._queued_bytes <= 0:
                    self._pending_since = None
                self._mark_failed("queue put failed")
                return False

        if (
            not self._soft_warning_emitted
            and queued_after >= int(limit * SOFT_HIGH_WATER_RATIO)
            and callable(self._on_soft_warning)
        ):
            self._soft_warning_emitted = True
            try:
                self._on_soft_warning(
                    track=self._track_name,
                    queued_bytes=queued_after,
                    max_queue_bytes=limit,
                )
            except Exception:
                pass

        if self._failed:
            return False
        return True

    def close(self, final_frame_count: Optional[int] = None, *, discard: bool = False) -> TrackSpoolResult:
        """End the track. With ``discard`` nobody needs the audio, so a busy writer is not waited for long."""
        if self._closed:
            return self._result()

        if final_frame_count is not None:
            if (
                isinstance(final_frame_count, bool)
                or not isinstance(final_frame_count, int)
                or final_frame_count < 0
            ):
                raise ValueError("final_frame_count must be a non-negative int")

        with self._queued_lock:
            # Paired with append()'s check: after this point no further chunk
            # can be accepted, so nothing is silently dropped on the floor.
            self._closed = True
            if discard:
                self._discarded = True
        try:
            self._queue.put(None)
        except Exception:
            pass

        if self._close_join_timeout_s is not None:
            join_timeout = float(self._close_join_timeout_s)
        else:
            join_timeout = max(5.0, self._stall_timeout_s + 1.0)
        if discard:
            join_timeout = min(join_timeout, 1.0)
        self._worker.join(timeout=join_timeout)
        while not discard and self._worker.is_alive() and self._written_at is not None:
            # Hours of silence can take longer than that. Go on waiting while the disk takes the audio.
            remaining = self._written_at + join_timeout - time.monotonic()
            if remaining <= 0:
                break
            self._worker.join(timeout=remaining)

        # If the writer is still hung (slow fsync/disk), do not mutate segment
        # handles or frame counters from this thread — last committed state is
        # the durable contract.
        if self._worker.is_alive():
            self._mark_failed("writer did not exit at close")
            return self._result()

        try:
            # A failed track ends at its last committed frame: silence would hide what was lost,
            # and frames that the writer could not store must not be committed here either.
            if not self._failed and not discard:
                if final_frame_count is not None and final_frame_count > self._written_frames:
                    self._write_silence(final_frame_count - self._written_frames)
                self._flush_and_commit(force=True)
            self._close_current_segment()
        except Exception as exc:  # noqa: BLE001 - close must not raise into stop path
            self._mark_failed(f"close failed: {exc}")

        return self._result()

    def _result(self) -> TrackSpoolResult:
        return TrackSpoolResult(
            written_frames=self._written_frames,
            committed_frames=self.committed_frames,
            segments=list(self._segments),
            soft_warning_emitted=self._soft_warning_emitted,
            fail_reason=self._fail_reason,
        )

    def _mark_failed(self, reason: str) -> None:
        self._failed = True
        if self._fail_reason is None:
            self._fail_reason = reason

    def _has_uncommitted_data(self) -> bool:
        return (
            self._written_frames != self._committed_frames
            or self._segments != self._committed_segments
        )

    def _next_wait_timeout(self) -> Optional[float]:
        if self._commit_failed:
            return None
        if self._idle_poll_timeout_s is not None:
            return self._idle_poll_timeout_s
        if not self._has_uncommitted_data():
            # Everything written is already durably committed; block indefinitely
            # until the next chunk or close() sentinel arrives.
            return None
        remaining = self._flush_interval_s - (self._clock() - self._last_flush_at)
        return max(0.0, remaining)

    def _writer_loop(self) -> None:
        try:
            while True:
                if self._commit_failed or self._discarded:
                    return
                if self._test_block_writer is not None and not self._test_block_writer.is_set():
                    # Test seam: wait until the test unblocks the writer.
                    self._test_block_writer.wait(timeout=0.05)
                    continue

                timeout = self._next_wait_timeout()
                if timeout is not None and timeout <= 0.0:
                    self._flush_and_commit(force=False)
                    if self._commit_failed or self._discarded:
                        return
                    continue

                try:
                    item = self._queue.get(timeout=timeout)
                except queue.Empty:
                    if self._discarded:
                        return
                    self._idle_empty_polls += 1
                    self._flush_and_commit(force=False)
                    if self._commit_failed or self._discarded:
                        return
                    continue

                if self._discarded:
                    return
                if item is None:
                    self._flush_and_commit(force=True)
                    return

                # Drain any immediately queued chunks in one batch to cut lock/GIL churn.
                drained_bytes = 0
                stop_requested = False
                current = item
                while True:
                    payload, frame_position = current
                    drained_bytes += len(payload)

                    if self._test_raise_on_write:
                        with self._queued_lock:
                            self._queued_bytes = max(0, self._queued_bytes - drained_bytes)
                            if self._queued_bytes <= 0:
                                self._pending_since = None
                        raise RuntimeError("injected writer failure")

                    self._apply_chunk(payload, frame_position)
                    if self._commit_failed or self._discarded:
                        break

                    if self._test_block_writer is not None and not self._test_block_writer.is_set():
                        break

                    try:
                        nxt = self._queue.get_nowait()
                    except queue.Empty:
                        break
                    if nxt is None:
                        stop_requested = True
                        break
                    current = nxt

                with self._queued_lock:
                    self._queued_bytes = max(0, self._queued_bytes - drained_bytes)
                    if self._queued_bytes <= 0:
                        self._pending_since = None
                    if self._queued_bytes <= self._max_queue_bytes:
                        self._queue_limit_bytes = self._max_queue_bytes

                if self._commit_failed or self._discarded:
                    return

                if stop_requested:
                    self._flush_and_commit(force=True)
                    return

                self._flush_and_commit(force=False)
                if self._commit_failed or self._discarded:
                    return
        except Exception as exc:  # noqa: BLE001 - surface via append False
            if self._discarded:
                return
            self._mark_failed(f"writer exception: {exc}")
            try:
                self._flush_and_commit(force=True)
            except Exception:
                pass
        finally:
            try:
                self._close_current_segment()
            except Exception:
                pass

    def _apply_chunk(self, payload: bytes, frame_position: Optional[int]) -> None:
        if frame_position is None:
            frame_position = self._written_frames

        if frame_position > self._written_frames:
            gap = frame_position - self._written_frames
            # None: the caller's clock cannot jump, so the gap is as long as it says.
            limit = self._max_silence_gap_s
            max_gap = gap if limit is None else max(1, int(self._sample_rate * limit))
            fill = min(gap, max_gap)
            if gap > max_gap and not self._silence_gap_warning_emitted:
                self._silence_gap_warning_emitted = True
                try:
                    import sys

                    print(
                        f"Track spool {self._track_name}: clamped {gap} frame silence gap "
                        f"to {max_gap} frames (~{limit:.0f}s)",
                        file=sys.stderr,
                    )
                except Exception:
                    pass
            self._write_silence(fill)
            # Excess gap is dropped from the timeline (matches macOS helper policy).
        elif frame_position < self._written_frames:
            overlap_frames = self._written_frames - frame_position
            overlap_bytes = overlap_frames * self._frame_bytes
            if overlap_bytes >= len(payload):
                return
            payload = payload[overlap_bytes:]

        if payload:
            self._write_bytes(payload)

    def _write_silence(self, frame_count: int) -> None:
        if frame_count <= 0:
            return
        max_chunk_frames = max(1, MAX_SILENCE_CHUNK_BYTES // self._frame_bytes)
        remaining = frame_count
        with self._queued_lock:
            # Not more for a large queue, which already has room for the stall limit.
            self._queue_limit_bytes = max(
                self._max_queue_bytes,
                min(self._max_queue_bytes, DEFAULT_MAX_QUEUE_BYTES) * SILENCE_QUEUE_FACTOR,
            )
        while remaining > 0 and not self._commit_failed and not self._discarded:
            chunk_frames = min(remaining, max_chunk_frames)
            self._write_bytes(b"\x00" * (chunk_frames * self._frame_bytes))
            remaining -= chunk_frames

    def _write_bytes(self, payload: bytes) -> None:
        """Write whole frames and count each part as it is written, so a failure counts no more."""
        payload_len = len(payload)
        offset = 0
        while offset < payload_len and not self._commit_failed and not self._discarded:
            self._ensure_segment_open()
            remaining_capacity = self._segment_bytes - self._current_segment_bytes
            if remaining_capacity <= 0:
                self._roll_segment()
                if self._commit_failed:
                    return
                continue
            take = min(payload_len - offset, remaining_capacity)
            # Keep frame alignment inside a segment.
            take -= take % self._frame_bytes
            if take <= 0:
                self._roll_segment()
                if self._commit_failed:
                    return
                continue
            if offset == 0 and take == payload_len:
                self._current_handle.write(payload)
            else:
                self._current_handle.write(memoryview(payload)[offset : offset + take])
            self._handle_dirty = True
            self._current_segment_bytes += take
            self._written_frames += take // self._frame_bytes
            offset += take
            self._written_at = time.monotonic()
            with self._queued_lock:
                # Hours of silence and the sound behind it take a while. That is progress, not a stall.
                if self._pending_since is not None:
                    self._pending_since = self._clock()
            if self._current_segment_bytes >= self._segment_bytes:
                if self._discarded:
                    return
                self._roll_segment()
                if self._commit_failed:
                    return

    def _ensure_segment_open(self) -> None:
        if self._current_handle is not None:
            return
        name = f"{self._track_name}_{self._segment_index:04d}.pcm.part"
        path = self._session_dir / name
        self._current_handle = open(path, "ab", buffering=DEFAULT_SEGMENT_BUFFER_BYTES)
        self._current_segment_name = name
        self._current_segment_bytes = path.stat().st_size if path.exists() else 0
        self._handle_dirty = False
        if name not in self._segments:
            self._segments.append(name)

    def _roll_segment(self) -> None:
        self._flush_and_commit(force=True)
        self._close_current_segment()
        self._segment_index += 1

    def _close_current_segment(self) -> None:
        if self._current_handle is None:
            return
        try:
            if self._handle_dirty and not self._discarded:
                self._current_handle.flush()
                sync_handle(self._current_handle.fileno())
                self._handle_dirty = False
        finally:
            self._current_handle.close()
            self._current_handle = None
            self._current_segment_name = None
            self._current_segment_bytes = 0

    def _flush_and_commit(self, *, force: bool) -> None:
        """Fsync + manifest commit at most once per flush_interval unless forced.

        ``writtenFrames`` may be ahead of ``committedFrames`` between intervals.
        The first written chunk commits promptly so crash recovery immediately
        sees the active segment; subsequent steady-state commits are paced by
        ``flush_interval_s`` and skipped entirely when no new frames were written.
        """
        now = self._clock()
        if self._commit_failed or self._discarded:
            self._last_flush_at = now
            return
        if not self._has_uncommitted_data():
            if not force:
                self._last_flush_at = now
            return

        initial_commit = self._committed_frames == 0 and self._written_frames > 0
        if not force and not initial_commit and (now - self._last_flush_at) < self._flush_interval_s:
            return

        if self._current_handle is not None and self._handle_dirty:
            try:
                self._current_handle.flush()
                sync_handle(self._current_handle.fileno())
            except OSError as exc:
                # A second try can report success although the data is gone, so nothing after the
                # last commit counts.
                self._commit_failed = True
                self._mark_failed(f"segment write failed: {exc}")
                self._written_frames = self._committed_frames
                return
            self._handle_dirty = False

        if self._discarded:
            self._last_flush_at = self._clock()
            return

        segments_snapshot = list(self._segments)
        try:
            self._coordinator.commit_track(
                self._track_name,
                segments=segments_snapshot,
                committed_frames=self._written_frames,
            )
        except (CaptureManifestError, OSError) as exc:
            self._commit_failed = True
            self._mark_failed(f"manifest commit failed: {exc}")
            self._last_flush_at = self._clock()
            return
        with self._commit_lock:
            self._committed_frames = self._written_frames
            self._committed_segments = segments_snapshot
            self._last_flush_at = self._clock()
