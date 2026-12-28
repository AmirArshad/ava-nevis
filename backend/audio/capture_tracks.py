"""Bounded reads of capture tracks and their normalising to 48 kHz stereo."""

from __future__ import annotations

import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Union

import numpy as np

from .constants import (
    DEFAULT_FINALIZATION_CHUNK_FRAMES,
    DEFAULT_SAMPLE_RATE,
    NORMALIZATION_BOOST_TARGET,
    NORMALIZATION_HIGH_THRESHOLD,
    NORMALIZATION_LOW_THRESHOLD,
    NORMALIZATION_SILENCE_PEAK,
    ONE_SIDED_MAX_PEAK_RATIO,
    ONE_SIDED_MAX_RMS_RATIO,
    ONE_SIDED_SILENCE_PEAK,
    ONE_SIDED_SILENCE_RMS,
    SOFT_LIMIT_THRESHOLD,
)
from .processor import (
    ChannelEnhancePlan,
    StatefulResampler,
    downmix_macos_frames_to_stereo,
    downmix_windows_frames_to_stereo,
)
from .track_spool import DEFAULT_SEGMENT_BYTES, frame_byte_size

PathLike = Union[str, Path]

TARGET_RATE = DEFAULT_SAMPLE_RATE


def _profile_requires_native_48k(profile: str) -> bool:
    return profile == "macos-v1"


class FinalizationError(RuntimeError):
    """Bounded finalization failed before verified completion."""

    def __init__(self, message: str, *, recoverable_path: Optional[str] = None) -> None:
        super().__init__(message)
        self.recoverable_path = recoverable_path


@dataclass
class _OneSidedDecision:
    repair: bool = False
    dominant_left: bool = True


@dataclass
class _TrackStats:
    frames: int = 0
    channels: int = 0
    sum_left: float = 0.0
    sum_right: float = 0.0
    sum_sq_left: float = 0.0
    sum_sq_right: float = 0.0
    peak_left: float = 0.0
    peak_right: float = 0.0
    min_left: float = float("inf")
    max_left: float = float("-inf")
    min_right: float = float("inf")
    max_right: float = float("-inf")
    # Frames that the manifest names and the disk lost, at the end of the track. The mix is silent there.
    lost_end_frames: int = 0


class TrackFrameReader:
    """Sequential frame reader over capture segment files (bounded reads only).

    When ``committed_frames`` is set, reading stops at that durable manifest
    boundary even if segment files contain a longer uncommitted tail.
    """

    def __init__(
        self,
        session_dir: PathLike,
        segments: List[str],
        *,
        channels: int,
        dtype: str,
        chunk_frames: int = DEFAULT_FINALIZATION_CHUNK_FRAMES,
        max_chunk_frames: Optional[int] = None,
        committed_frames: Optional[int] = None,
    ) -> None:
        if channels <= 0:
            raise ValueError("channels must be positive")
        if chunk_frames <= 0:
            raise ValueError("chunk_frames must be positive")
        if committed_frames is not None and committed_frames < 0:
            raise ValueError("committed_frames must be non-negative")
        self._session_dir = Path(session_dir)
        self._segments = list(segments)
        self._channels = int(channels)
        self._dtype = np.dtype(dtype)
        self._frame_bytes = self._channels * self._dtype.itemsize
        self._chunk_frames = int(chunk_frames)
        self._max_chunk_frames = int(max_chunk_frames or chunk_frames)
        self._committed_frames = (
            None if committed_frames is None else int(committed_frames)
        )
        self._frames_read = 0
        self._seg_index = 0
        self._seg_offset = 0
        self._handle: Optional[Any] = None
        self._opened_path: Optional[Path] = None

    @property
    def chunk_frames(self) -> int:
        return self._chunk_frames

    @property
    def frames_read(self) -> int:
        return self._frames_read

    def close(self) -> None:
        if self._handle is not None:
            try:
                self._handle.close()
            except Exception:
                pass
            self._handle = None
            self._opened_path = None

    def __enter__(self) -> "TrackFrameReader":
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()

    def read_frames(self, frame_count: Optional[int] = None) -> np.ndarray:
        requested = self._chunk_frames if frame_count is None else int(frame_count)
        if requested <= 0:
            raise ValueError("frame_count must be positive")
        if requested > self._max_chunk_frames:
            raise ValueError(
                f"Rejecting oversize chunk read: requested {requested} frames "
                f"exceeds max_chunk_frames={self._max_chunk_frames}"
            )
        if self._committed_frames is not None:
            remaining_frames = self._committed_frames - self._frames_read
            if remaining_frames <= 0:
                return np.zeros((0, self._channels), dtype=self._dtype)
            requested = min(requested, remaining_frames)

        remaining = requested * self._frame_bytes
        # Prefer a single preallocated buffer over joining byte fragments.
        buffer = bytearray()
        while remaining > 0:
            handle = self._ensure_handle()
            if handle is None:
                break
            chunk = handle.read(remaining)
            if not chunk:
                handle.close()
                self._handle = None
                self._opened_path = None
                self._seg_index += 1
                self._seg_offset = 0
                continue
            if len(chunk) % self._frame_bytes != 0:
                usable = (len(chunk) // self._frame_bytes) * self._frame_bytes
                chunk = chunk[:usable]
                if not chunk:
                    break
            buffer.extend(chunk)
            remaining -= len(chunk)
            self._seg_offset += len(chunk)

        if not buffer:
            return np.zeros((0, self._channels), dtype=self._dtype)

        samples = np.frombuffer(buffer, dtype=self._dtype)
        frames = samples.reshape(-1, self._channels).copy()
        self._frames_read += int(frames.shape[0])
        return frames

    def _ensure_handle(self) -> Optional[Any]:
        if self._handle is not None:
            return self._handle
        while self._seg_index < len(self._segments):
            path = self._session_dir / self._segments[self._seg_index]
            if not path.is_file():
                raise FileNotFoundError(f"Missing capture segment: {path}")
            handle = open(path, "rb")
            if self._seg_offset:
                handle.seek(self._seg_offset)
            self._handle = handle
            self._opened_path = path
            return handle
        return None


# A power cut can lose the last audio bytes although the manifest that counts them is on the disk.
LOST_TAIL_LIMIT_S = 5.0


def full_segment_bytes(track: Dict[str, Any]) -> int:
    frame_bytes = frame_byte_size(int(track["channels"]), str(track["dtype"]))
    return DEFAULT_SEGMENT_BYTES // frame_bytes * frame_bytes


def _last_segment_bytes(path: Path) -> int:
    """The file of the last segment can be missing: a power cut can take a file that was just made."""
    try:
        return path.stat().st_size
    except FileNotFoundError:
        return 0


def damaged_earlier_segment(session_dir: Path, track: Dict[str, Any]) -> Optional[str]:
    """The first segment before the last one that is not full although audio follows it, or None.

    Every recorder since v0.5.0 fills a segment before it opens the next. What was recorded behind a
    short one would move, and more audio in the last segment can hide that in the total. When nothing
    follows the short one, only the end of the track is missing.
    """
    full_segment = full_segment_bytes(track)
    segments = track.get("segments") or []
    short = None
    for name in segments[:-1]:
        size = (session_dir / name).stat().st_size
        if size > full_segment or (short and size):
            return short or name
        if size < full_segment and short is None:
            short = name
    return short if short and _last_segment_bytes(session_dir / segments[-1]) else None


def lost_end_frames(session_dir: Path, track: Dict[str, Any]) -> Optional[int]:
    """How many committed frames are missing at the end of a track. 0 for a whole one.

    None when the track cannot be read: a fault in an earlier segment, behind which the audio would
    move, or no file at all, which is what a discard that was cut off leaves.
    """
    committed = int(track.get("committedFrames") or 0)
    segments = track.get("segments") or []
    if committed <= 0:
        return 0
    frame_bytes = frame_byte_size(int(track["channels"]), str(track["dtype"]))
    try:
        if not segments or damaged_earlier_segment(session_dir, track):
            return None
        last = session_dir / segments[-1]
        if len(segments) == 1 and not last.exists():
            return None
        sizes = [(session_dir / name).stat().st_size for name in segments[:-1]] + [_last_segment_bytes(last)]
    except OSError:
        return None
    return max(0, committed - sum(size // frame_bytes for size in sizes))


def lost_end_needs_a_choice(track: Dict[str, Any], lost: int) -> bool:
    """More than a few seconds are missing, or nothing is left. Then only the person can say to save it."""
    return lost > LOST_TAIL_LIMIT_S * int(track["sampleRate"]) or 0 < lost == int(track["committedFrames"])


def _int16_frames_to_float(frames: np.ndarray) -> np.ndarray:
    return frames.astype(np.float32) / 32768.0


def _float_stereo_to_int16_interleaved(frames: np.ndarray) -> np.ndarray:
    clipped = np.clip(frames, -1.0, 1.0)
    return (clipped * 32767.0).astype(np.int16).reshape(-1)


def _accumulate_stereo_stats(
    stats: _TrackStats,
    frames: np.ndarray,
    *,
    include_energy: bool = True,
) -> None:
    if frames.size == 0:
        return
    data = frames if frames.ndim == 2 else frames.reshape(-1, frames.shape[-1] if frames.ndim else 1)
    if data.shape[1] == 1:
        left = data[:, 0]
        right = left
    else:
        left = data[:, 0]
        right = data[:, 1]
    stats.frames += int(data.shape[0])
    stats.channels = 2
    stats.sum_left += float(left.sum())
    stats.sum_right += float(right.sum())
    if include_energy:
        stats.sum_sq_left += float(np.dot(left, left))
        stats.sum_sq_right += float(np.dot(right, right))
    left_min = float(left.min())
    left_max = float(left.max())
    right_min = float(right.min())
    right_max = float(right.max())
    stats.min_left = min(stats.min_left, left_min)
    stats.max_left = max(stats.max_left, left_max)
    stats.min_right = min(stats.min_right, right_min)
    stats.max_right = max(stats.max_right, right_max)
    stats.peak_left = max(stats.peak_left, abs(left_min), abs(left_max))
    stats.peak_right = max(stats.peak_right, abs(right_min), abs(right_max))


def _plan_stereo_enhance_from_stats(
    stats: _TrackStats,
) -> tuple[ChannelEnhancePlan, ChannelEnhancePlan]:
    if stats.frames <= 0:
        return ChannelEnhancePlan(), ChannelEnhancePlan()

    def _plan(total: float, minimum: float, maximum: float) -> ChannelEnhancePlan:
        # NumPy's existing whole-array planner subtracts the scalar from a
        # float32 channel, so preserve that rounding before deriving extrema.
        mean = float(np.float32(total / stats.frames))
        peak = max(abs(minimum - mean), abs(maximum - mean))
        scale = 1.0
        if peak > NORMALIZATION_HIGH_THRESHOLD:
            scale = NORMALIZATION_HIGH_THRESHOLD / peak
        elif NORMALIZATION_SILENCE_PEAK < peak < NORMALIZATION_LOW_THRESHOLD:
            scale = NORMALIZATION_BOOST_TARGET / peak
        return ChannelEnhancePlan(
            mean=mean,
            scale=scale,
            soft_limit=(peak * scale) > SOFT_LIMIT_THRESHOLD,
        )

    return (
        _plan(stats.sum_left, stats.min_left, stats.max_left),
        _plan(stats.sum_right, stats.min_right, stats.max_right),
    )


def _decide_one_sided(stats: _TrackStats) -> _OneSidedDecision:
    if stats.frames <= 0:
        return _OneSidedDecision(repair=False)
    left_rms = float(np.sqrt(stats.sum_sq_left / stats.frames))
    right_rms = float(np.sqrt(stats.sum_sq_right / stats.frames))
    left_peak = stats.peak_left
    right_peak = stats.peak_right
    max_rms = max(left_rms, right_rms)
    min_rms = min(left_rms, right_rms)
    max_peak = max(left_peak, right_peak)
    min_peak = min(left_peak, right_peak)
    if max_rms < ONE_SIDED_SILENCE_RMS or max_peak < ONE_SIDED_SILENCE_PEAK:
        return _OneSidedDecision(repair=False)
    if min_rms > max_rms * ONE_SIDED_MAX_RMS_RATIO or min_peak > max_peak * ONE_SIDED_MAX_PEAK_RATIO:
        return _OneSidedDecision(repair=False)
    return _OneSidedDecision(repair=True, dominant_left=left_rms >= right_rms)


def _apply_one_sided(frames: np.ndarray, decision: _OneSidedDecision) -> np.ndarray:
    if not decision.repair or frames.size == 0:
        return frames
    dominant = frames[:, 0] if decision.dominant_left else frames[:, 1]
    return np.column_stack([dominant, dominant])


def _read_float32_stereo_chunk(source: Any, start_frame: int, frame_count: int) -> np.ndarray:
    if frame_count <= 0:
        return np.zeros((0, 2), dtype=np.float32)
    frame_bytes = 2 * 4
    owns_handle = not hasattr(source, "read")
    handle = open(source, "rb") if owns_handle else source
    try:
        byte_offset = start_frame * frame_bytes
        if handle.tell() != byte_offset:
            handle.seek(byte_offset)
        payload = handle.read(frame_count * frame_bytes)
    finally:
        if owns_handle:
            handle.close()
    if not payload:
        return np.zeros((0, 2), dtype=np.float32)
    samples = np.frombuffer(payload, dtype=np.float32)
    usable = (samples.size // 2) * 2
    return samples[:usable].reshape(-1, 2).copy()


def _resample_quality(profile: str, track_role: str) -> str:
    """windows-v1 microphone resampling uses HQ. Desktop and other profiles stay VHQ."""
    if profile == "windows-v1" and track_role == "mic":
        return "HQ"
    return "VHQ"


def _normalize_track_to_stereo_file(
    *,
    session_dir: Path,
    track: Dict[str, Any],
    profile: str,
    output_name: str,
    track_role: str,
    chunk_frames: int,
    target_rate: int = TARGET_RATE,
    recovered: bool = False,
    accepted_lost_frames: int = 0,
) -> tuple[int, _TrackStats]:
    """Write a track as 48 kHz stereo. Returns the frames written and what the mix has to know of them.

    A recovery accepts a track without its last seconds, and without the ``accepted_lost_frames`` that the
    person chose to do without. The manifest keeps the count, so that a later try still knows what the
    recording had.
    """
    sample_rate = int(track["sampleRate"])
    channels = int(track["channels"])
    dtype = str(track["dtype"])
    if _profile_requires_native_48k(profile) and sample_rate != target_rate:
        raise FinalizationError(
            f"macOS-v1 capture rate {sample_rate} Hz is unsupported; expected {target_rate} Hz"
        )

    out_path = session_dir / output_name
    if out_path.exists():
        out_path.unlink()

    written = 0
    stats = _TrackStats()
    resample_quality = _resample_quality(profile, track_role)
    resampler = StatefulResampler(sample_rate, target_rate, channels, quality=resample_quality)
    downmix = (
        downmix_windows_frames_to_stereo
        if profile == "windows-v1"
        else downmix_macos_frames_to_stereo
    )
    committed = int(track.get("committedFrames") or 0)
    damaged = damaged_earlier_segment(session_dir, track)
    if damaged:
        raise FinalizationError(f"A segment inside the {track_role} track has the wrong size: {damaged}")
    lost = lost_end_frames(session_dir, track) if recovered else 0
    if not lost or (lost_end_needs_a_choice(track, lost) and lost > accepted_lost_frames):
        lost = 0  # The track is whole, or reading it fails below.
    on_disk = committed - lost
    if lost:
        # Never 0: that would say that the track is whole.
        stats.lost_end_frames = max(1, round(lost * target_rate / sample_rate))
        print(f"Recovering without {lost / sample_rate:.3f} s missing at the end of the {track_role} track",
              file=sys.stderr)

    with (
        TrackFrameReader(
            session_dir,
            track.get("segments") or [],
            channels=channels,
            dtype=dtype,
            chunk_frames=chunk_frames,
            max_chunk_frames=chunk_frames,
            committed_frames=on_disk,
        ) as reader,
        open(out_path, "wb") as output_handle,
    ):
        pending_flush = False
        while True:
            raw = reader.read_frames()
            if raw.shape[0] == 0:
                if written == 0 and not pending_flush:
                    break
                float_in = (
                    np.zeros((0, channels), dtype=np.float32)
                    if channels > 1
                    else np.zeros(0, dtype=np.float32)
                )
                last = True
            else:
                pending_flush = True
                if dtype in ("<i2", "int16"):
                    float_in = _int16_frames_to_float(raw)
                else:
                    float_in = raw.astype(np.float32, copy=False)
                last = False

            resampled = resampler.process(float_in, last=last)
            if resampled.size:
                stereo = downmix(resampled, channels)
                output_handle.write(
                    np.ascontiguousarray(stereo, dtype=np.float32).tobytes()
                )
                _accumulate_stereo_stats(stats, stereo)
                written += int(stereo.shape[0])
            if last:
                break

        if reader.frames_read != on_disk:
            raise FinalizationError(
                f"Track short of committed frames for {output_name}: "
                f"read {reader.frames_read}, expected {committed}"
            )

    return written, stats
