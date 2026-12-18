"""Pure FFmpeg audio segmentation for Qwen3-ASR (zero onnxruntime imports).

Segments arbitrary audio files into <=30 s 16 kHz mono 16-bit PCM WAV chunks
inside a path-jailed temporary directory using FFmpeg ``silencedetect`` with
hard-split overlap fallback.
"""

from __future__ import annotations

import math
import os
import re
import shutil
import subprocess
import tempfile
import uuid
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterator, List, Optional, Sequence, Tuple, Union


SAMPLE_RATE = 16000
DEFAULT_MAX_CHUNK_SEC = 28.0
HARD_MAX_CHUNK_SEC = 30.0
DEFAULT_OVERLAP_SEC = 0.5
DEFAULT_MIN_CHUNK_SEC = 4.0
DEFAULT_SILENCE_NOISE_DB = -35.0
DEFAULT_MIN_SILENCE_SEC = 0.35

_DURATION_RE = re.compile(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)")
_SILENCE_START_RE = re.compile(r"silence_start:\s*(-?\d+(?:\.\d+)?)")
_SILENCE_END_RE = re.compile(r"silence_end:\s*(-?\d+(?:\.\d+)?)")


class Qwen3AsrChunkingError(RuntimeError):
    """Raised when audio probing, path jailing, or FFmpeg chunking fails."""


@dataclass(frozen=True)
class AudioChunk:
    """One 16 kHz mono PCM16 WAV chunk on disk with its source time span."""

    index: int
    path: str
    start_sec: float
    end_sec: float
    duration_sec: float


def resolve_ffmpeg_path(ffmpeg_path: Optional[str] = None) -> str:
    """Resolve an FFmpeg binary without importing onnxruntime."""
    explicit = str(ffmpeg_path or "").strip()
    if explicit:
        candidate = Path(explicit)
        if candidate.is_file():
            return str(candidate)
        located = shutil.which(explicit)
        if located:
            return located
        raise Qwen3AsrChunkingError(f"FFmpeg executable not found: {explicit}")

    for env_key in ("AVANEVIS_FFMPEG_PATH", "FFMPEG_PATH"):
        env_val = os.environ.get(env_key, "").strip()
        if not env_val:
            continue
        candidate = Path(env_val)
        if candidate.is_file():
            return str(candidate)
        located = shutil.which(env_val)
        if located:
            return located

    located = shutil.which("ffmpeg")
    if located:
        return located

    try:
        import imageio_ffmpeg  # type: ignore

        bundled = imageio_ffmpeg.get_ffmpeg_exe()
        if bundled and Path(bundled).is_file():
            return str(bundled)
    except Exception:
        pass

    raise Qwen3AsrChunkingError("FFmpeg executable not found on PATH or configured path.")


def _assert_no_symlink_components(path: Path) -> None:
    """Reject symlinks on the target path itself (and existing parent if created under root)."""
    if path.is_symlink():
        raise Qwen3AsrChunkingError(f"Refusing symlink path for temporary directory: {path}")


def create_jailed_temp_dir(
    temp_root: Optional[Union[str, Path]] = None,
    *,
    prefix: str = "avanevis-qwen3-asr-",
) -> Tuple[Path, Path]:
    """Create a per-job temp directory jailed strictly inside ``temp_root``.

    Returns ``(job_dir, resolved_root)``.
    """
    if temp_root is not None and str(temp_root).strip():
        root = Path(str(temp_root).strip())
        _assert_no_symlink_components(root)
        root.mkdir(parents=True, exist_ok=True)
        _assert_no_symlink_components(root)
        resolved_root = root.resolve()
    else:
        root = Path(tempfile.gettempdir()) / "avanevis-qwen3-asr"
        _assert_no_symlink_components(root)
        root.mkdir(parents=True, exist_ok=True)
        resolved_root = root.resolve()

    if not resolved_root.is_dir():
        raise Qwen3AsrChunkingError(f"Temporary root is not a directory: {resolved_root}")

    for _ in range(16):
        candidate = resolved_root / f"{prefix}{uuid.uuid4().hex[:12]}"
        try:
            candidate.mkdir(mode=0o700, parents=False, exist_ok=False)
        except FileExistsError:
            continue
        resolved_candidate = candidate.resolve()
        if candidate.is_symlink() or resolved_candidate.parent != resolved_root:
            shutil.rmtree(candidate, ignore_errors=True)
            raise Qwen3AsrChunkingError("Created temporary directory escaped temp_root jail.")
        return resolved_candidate, resolved_root

    raise Qwen3AsrChunkingError("Unable to allocate a unique temporary directory.")


def cleanup_jailed_temp_dir(
    job_dir: Optional[Union[str, Path]],
    *,
    temp_root: Optional[Union[str, Path]] = None,
) -> bool:
    """Safely remove a jailed temporary directory without following symlinks."""
    if not job_dir:
        return False
    target = Path(job_dir)
    try:
        if target.is_symlink() or not target.exists():
            return False
        resolved_target = target.resolve()
        if temp_root is not None and str(temp_root).strip():
            resolved_root = Path(str(temp_root).strip()).resolve()
            if resolved_target == resolved_root or resolved_root not in resolved_target.parents:
                return False
        shutil.rmtree(resolved_target, ignore_errors=True)
        return not resolved_target.exists()
    except OSError:
        return False


def probe_wav_duration(audio_path: Union[str, Path]) -> Optional[float]:
    """Read PCM WAV duration via stdlib ``wave`` without spawning FFmpeg."""
    path = Path(audio_path)
    try:
        if not path.is_file() or path.stat().st_size < 44:
            return None
        with path.open("rb") as fh:
            header = fh.read(12)
            if len(header) < 12 or header[:4] != b"RIFF" or header[8:12] != b"WAVE":
                return None
        with wave.open(str(path), "rb") as wf:
            if wf.getcomptype() != "NONE":
                return None
            rate = wf.getframerate()
            frames = wf.getnframes()
            if rate <= 0 or frames < 0:
                return None
            duration = float(frames) / float(rate)
            return duration if math.isfinite(duration) and duration >= 0 else None
    except (wave.Error, OSError, EOFError):
        return None


def probe_audio_duration(
    audio_path: Union[str, Path],
    *,
    ffmpeg_path: str,
    timeout: float = 60.0,
) -> float:
    """Return audio duration in seconds using WAV header or FFmpeg stderr probe."""
    wav_dur = probe_wav_duration(audio_path)
    if wav_dur is not None:
        return wav_dur

    proc = subprocess.run(
        [ffmpeg_path, "-hide_banner", "-nostdin", "-i", str(audio_path)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )
    match = _DURATION_RE.search(proc.stderr or "")
    if not match:
        raise Qwen3AsrChunkingError(f"Unable to determine audio duration for: {audio_path}")
    duration = int(match.group(1)) * 3600 + int(match.group(2)) * 60 + float(match.group(3))
    if not math.isfinite(duration) or duration < 0:
        raise Qwen3AsrChunkingError(f"Invalid audio duration parsed for: {audio_path}")
    return duration


def parse_silencedetect_output(stderr_text: str) -> List[Tuple[float, float]]:
    """Parse ``ffmpeg -af silencedetect`` stderr into sorted ``(start, end)`` pairs."""
    intervals: List[Tuple[float, float]] = []
    pending_start: Optional[float] = None
    for line in str(stderr_text or "").splitlines():
        start_match = _SILENCE_START_RE.search(line)
        if start_match:
            val = float(start_match.group(1))
            if math.isfinite(val):
                pending_start = max(0.0, val)
            continue
        end_match = _SILENCE_END_RE.search(line)
        if end_match:
            val = float(end_match.group(1))
            if math.isfinite(val):
                end_val = max(0.0, val)
                start_val = pending_start if pending_start is not None else end_val
                if end_val >= start_val:
                    intervals.append((start_val, end_val))
                pending_start = None
    intervals.sort(key=lambda item: (item[0], item[1]))
    return intervals


def detect_silences(
    audio_path: Union[str, Path],
    *,
    ffmpeg_path: str,
    noise_db: float = DEFAULT_SILENCE_NOISE_DB,
    min_silence_sec: float = DEFAULT_MIN_SILENCE_SEC,
    timeout: float = 180.0,
) -> List[Tuple[float, float]]:
    """Run FFmpeg ``silencedetect`` and return silence intervals; returns ``[]`` on failure."""
    filter_expr = f"silencedetect=noise={noise_db}dB:d={min_silence_sec}"
    try:
        proc = subprocess.run(
            [
                ffmpeg_path,
                "-hide_banner",
                "-nostdin",
                "-i",
                str(audio_path),
                "-af",
                filter_expr,
                "-f",
                "null",
                "-",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    return parse_silencedetect_output(proc.stderr or "")


def plan_chunk_windows(
    duration_sec: float,
    *,
    silences: Sequence[Tuple[float, float]] = (),
    max_chunk_sec: float = DEFAULT_MAX_CHUNK_SEC,
    single_chunk_max_sec: float = HARD_MAX_CHUNK_SEC,
    overlap_sec: float = DEFAULT_OVERLAP_SEC,
    min_chunk_sec: float = DEFAULT_MIN_CHUNK_SEC,
) -> List[Tuple[float, float]]:
    """Plan <=30 s chunk ``(start_sec, end_sec)`` windows using silence boundaries when possible."""
    if not math.isfinite(duration_sec) or duration_sec < 0:
        raise Qwen3AsrChunkingError(f"Invalid audio duration: {duration_sec}")
    if duration_sec == 0:
        return []

    bounded_max = min(max(1.0, float(max_chunk_sec)), HARD_MAX_CHUNK_SEC)
    bounded_single_max = min(max(bounded_max, float(single_chunk_max_sec)), HARD_MAX_CHUNK_SEC)
    bounded_overlap = max(0.0, min(float(overlap_sec), bounded_max * 0.25))
    bounded_min = max(1.0, min(float(min_chunk_sec), bounded_max * 0.5))

    if duration_sec <= bounded_single_max + 1e-6:
        return [(0.0, round(duration_sec, 6))]

    normalized_silences = sorted(
        (max(0.0, float(s)), min(duration_sec, float(e)))
        for s, e in silences
        if math.isfinite(s) and math.isfinite(e) and e >= s
    )

    windows: List[Tuple[float, float]] = []
    cursor = 0.0
    eps = 1e-6

    while cursor < duration_sec - eps:
        remaining = duration_sec - cursor
        if remaining <= bounded_max + eps:
            windows.append((round(cursor, 6), round(duration_sec, 6)))
            break

        limit = min(duration_sec, cursor + bounded_max)
        earliest = cursor + bounded_min

        # Score silence boundaries inside [earliest, limit], preferring longer
        # sentence/turn pauses over brief mid-phrase dips while keeping chunks well-filled.
        best_cut: Optional[float] = None
        best_score: float = float("-inf")
        for s_start, s_end in normalized_silences:
            if s_end < earliest:
                continue
            if s_start > limit:
                break
            mid = 0.5 * (s_start + s_end)
            if earliest <= mid <= limit:
                candidate = mid
            elif earliest <= s_end <= limit:
                candidate = s_end
            elif earliest <= s_start <= limit:
                candidate = s_start
            else:
                # Silence spans across the whole [earliest, limit] window.
                candidate = limit
            fill_ratio = (candidate - cursor) / bounded_max
            silence_dur = max(0.0, s_end - s_start)
            score = fill_ratio + 0.5 * min(silence_dur, 1.5)
            if best_cut is None or score > best_score or (score == best_score and candidate > best_cut):
                best_cut = candidate
                best_score = score

        if best_cut is not None and best_cut > cursor + eps:
            windows.append((round(cursor, 6), round(best_cut, 6)))
            cursor = best_cut
        else:
            cut = limit
            windows.append((round(cursor, 6), round(cut, 6)))
            next_cursor = cut - bounded_overlap
            if next_cursor <= cursor + eps:
                next_cursor = cut
            cursor = next_cursor

    return windows


def decode_wav_chunk(
    audio_path: Union[str, Path],
    output_wav: Union[str, Path],
    *,
    ffmpeg_path: str,
    start_sec: Optional[float] = None,
    duration_sec: Optional[float] = None,
    timeout: float = 180.0,
) -> Path:
    """Decode an audio file (or time slice) into a 16 kHz mono 16-bit PCM WAV file."""
    target = Path(output_wav)
    cmd = [ffmpeg_path, "-hide_banner", "-nostdin", "-v", "error", "-y"]
    if start_sec is not None and start_sec > 0:
        cmd.extend(["-ss", f"{start_sec:.6f}"])
    cmd.extend(["-i", str(audio_path)])
    if duration_sec is not None:
        cmd.extend(["-t", f"{duration_sec:.6f}"])
    cmd.extend([
        "-ac", "1",
        "-ar", str(SAMPLE_RATE),
        "-f", "wav",
        "-acodec", "pcm_s16le",
        str(target),
    ])
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as exc:
        raise Qwen3AsrChunkingError(f"FFmpeg timed out decoding chunk: {target.name}") from exc
    except OSError as exc:
        raise Qwen3AsrChunkingError(f"FFmpeg failed to launch: {exc}") from exc

    if proc.returncode != 0:
        detail = (proc.stderr or "").strip()
        raise Qwen3AsrChunkingError(
            f"FFmpeg failed decoding chunk {target.name} (exit {proc.returncode}): {detail}"
        )
    if not target.is_file() or target.stat().st_size < 44:
        raise Qwen3AsrChunkingError(f"FFmpeg produced an empty or invalid WAV chunk: {target.name}")
    return target


class ChunkedAudioSession:
    """Manages the lifecycle and jailed cleanup of segmented WAV chunks."""

    def __init__(
        self,
        *,
        chunks: List[AudioChunk],
        temp_dir: Path,
        temp_root: Path,
        duration_sec: float,
    ) -> None:
        self.chunks = chunks
        self.temp_dir = temp_dir
        self.temp_root = temp_root
        self.duration_sec = duration_sec
        self._cleaned = False

    def cleanup(self) -> bool:
        if self._cleaned:
            return False
        self._cleaned = True
        return cleanup_jailed_temp_dir(self.temp_dir, temp_root=self.temp_root)

    def __enter__(self) -> "ChunkedAudioSession":
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        self.cleanup()


class AudioChunkPlan:
    """Planned chunk windows and jailed temp directory for incremental decoding."""

    def __init__(
        self,
        *,
        source_path: Path,
        ffmpeg_path: str,
        windows: List[Tuple[float, float]],
        temp_dir: Path,
        temp_root: Path,
        duration_sec: float,
        single_full_file: bool = False,
    ) -> None:
        self.source_path = source_path
        self.ffmpeg_path = ffmpeg_path
        self.windows = windows
        self.temp_dir = temp_dir
        self.temp_root = temp_root
        self.duration_sec = duration_sec
        self.single_full_file = single_full_file
        self._cleaned = False

    def cleanup(self) -> bool:
        if self._cleaned:
            return False
        self._cleaned = True
        return cleanup_jailed_temp_dir(self.temp_dir, temp_root=self.temp_root)

    def __enter__(self) -> "AudioChunkPlan":
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        self.cleanup()


def plan_audio_chunks(
    audio_path: Union[str, Path],
    *,
    ffmpeg_path: Optional[str] = None,
    temp_root: Optional[Union[str, Path]] = None,
    max_chunk_sec: float = DEFAULT_MAX_CHUNK_SEC,
    single_chunk_max_sec: float = HARD_MAX_CHUNK_SEC,
    overlap_sec: float = DEFAULT_OVERLAP_SEC,
    min_chunk_sec: float = DEFAULT_MIN_CHUNK_SEC,
    noise_db: float = DEFAULT_SILENCE_NOISE_DB,
    min_silence_sec: float = DEFAULT_MIN_SILENCE_SEC,
    cancel_check: Optional[Callable[[], None]] = None,
) -> AudioChunkPlan:
    """Plan chunk windows for ``audio_path`` inside a jailed temp dir without decoding WAVs yet.

    Checks ``cancel_check`` before probing duration, before running ``silencedetect``,
    and after ``silencedetect`` completes. Cleans up the jailed temp dir on any error.
    """
    if cancel_check is not None:
        cancel_check()

    source = Path(audio_path)
    if not source.is_file():
        raise Qwen3AsrChunkingError(f"Audio file not found: {source}")

    ffmpeg = resolve_ffmpeg_path(ffmpeg_path)
    if cancel_check is not None:
        cancel_check()

    duration_sec = probe_audio_duration(source, ffmpeg_path=ffmpeg)
    if cancel_check is not None:
        cancel_check()

    job_dir, resolved_root = create_jailed_temp_dir(temp_root=temp_root)

    try:
        if duration_sec == 0:
            return AudioChunkPlan(
                source_path=source,
                ffmpeg_path=ffmpeg,
                windows=[],
                temp_dir=job_dir,
                temp_root=resolved_root,
                duration_sec=0.0,
                single_full_file=False,
            )

        bounded_max = min(max(1.0, float(max_chunk_sec)), HARD_MAX_CHUNK_SEC)
        bounded_single_max = min(max(bounded_max, float(single_chunk_max_sec)), HARD_MAX_CHUNK_SEC)

        if duration_sec <= bounded_single_max + 1e-6:
            return AudioChunkPlan(
                source_path=source,
                ffmpeg_path=ffmpeg,
                windows=[(0.0, round(duration_sec, 6))],
                temp_dir=job_dir,
                temp_root=resolved_root,
                duration_sec=duration_sec,
                single_full_file=True,
            )

        if cancel_check is not None:
            cancel_check()
        silences = detect_silences(
            source,
            ffmpeg_path=ffmpeg,
            noise_db=noise_db,
            min_silence_sec=min_silence_sec,
        )
        if cancel_check is not None:
            cancel_check()

        raw_windows = plan_chunk_windows(
            duration_sec,
            silences=silences,
            max_chunk_sec=bounded_max,
            single_chunk_max_sec=bounded_single_max,
            overlap_sec=overlap_sec,
            min_chunk_sec=min_chunk_sec,
        )
        windows = [
            (start_sec, end_sec)
            for start_sec, end_sec in raw_windows
            if round(max(0.0, end_sec - start_sec), 6) > 0
        ]
        return AudioChunkPlan(
            source_path=source,
            ffmpeg_path=ffmpeg,
            windows=windows,
            temp_dir=job_dir,
            temp_root=resolved_root,
            duration_sec=duration_sec,
            single_full_file=False,
        )
    except BaseException:
        cleanup_jailed_temp_dir(job_dir, temp_root=resolved_root)
        raise


def decode_single_chunk(
    plan: AudioChunkPlan,
    index: int,
    start_sec: float,
    end_sec: float,
) -> AudioChunk:
    """Decode one planned chunk window into ``plan.temp_dir``."""
    chunk_dur = round(max(0.0, end_sec - start_sec), 6)
    wav_path = plan.temp_dir / f"chunk_{index:04d}.wav"
    if plan.single_full_file and index == 0:
        decode_wav_chunk(plan.source_path, wav_path, ffmpeg_path=plan.ffmpeg_path)
    else:
        decode_wav_chunk(
            plan.source_path,
            wav_path,
            ffmpeg_path=plan.ffmpeg_path,
            start_sec=start_sec,
            duration_sec=chunk_dur,
        )
    return AudioChunk(
        index=index,
        path=str(wav_path),
        start_sec=start_sec,
        end_sec=end_sec,
        duration_sec=chunk_dur,
    )


def iter_audio_chunks(
    plan: AudioChunkPlan,
    *,
    cancel_check: Optional[Callable[[], None]] = None,
) -> Iterator[AudioChunk]:
    """Yield one decoded chunk WAV at a time and unlink it immediately after use."""
    for idx, (start_sec, end_sec) in enumerate(plan.windows):
        if cancel_check is not None:
            cancel_check()
        chunk = decode_single_chunk(plan, idx, start_sec, end_sec)
        try:
            yield chunk
        finally:
            try:
                Path(chunk.path).unlink(missing_ok=True)
            except OSError:
                pass


def segment_audio_to_chunks(
    audio_path: Union[str, Path],
    *,
    ffmpeg_path: Optional[str] = None,
    temp_root: Optional[Union[str, Path]] = None,
    max_chunk_sec: float = DEFAULT_MAX_CHUNK_SEC,
    single_chunk_max_sec: float = HARD_MAX_CHUNK_SEC,
    overlap_sec: float = DEFAULT_OVERLAP_SEC,
    min_chunk_sec: float = DEFAULT_MIN_CHUNK_SEC,
    noise_db: float = DEFAULT_SILENCE_NOISE_DB,
    min_silence_sec: float = DEFAULT_MIN_SILENCE_SEC,
) -> ChunkedAudioSession:
    """Segment ``audio_path`` into <=30 s 16 kHz mono WAV chunks inside a jailed temp dir.

    On any error during segmentation, the created temporary directory is cleaned up
    before re-raising.
    """
    plan = plan_audio_chunks(
        audio_path,
        ffmpeg_path=ffmpeg_path,
        temp_root=temp_root,
        max_chunk_sec=max_chunk_sec,
        single_chunk_max_sec=single_chunk_max_sec,
        overlap_sec=overlap_sec,
        min_chunk_sec=min_chunk_sec,
        noise_db=noise_db,
        min_silence_sec=min_silence_sec,
    )
    try:
        chunks = [
            decode_single_chunk(plan, idx, start_sec, end_sec)
            for idx, (start_sec, end_sec) in enumerate(plan.windows)
        ]
        return ChunkedAudioSession(
            chunks=chunks,
            temp_dir=plan.temp_dir,
            temp_root=plan.temp_root,
            duration_sec=plan.duration_sec,
        )
    except BaseException:
        plan.cleanup()
        raise
