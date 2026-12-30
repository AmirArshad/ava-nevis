"""Pure FFmpeg audio segmentation for Qwen3-ASR (zero onnxruntime imports).

Segments arbitrary audio files into <=30 s 16 kHz mono 16-bit PCM WAV chunks
inside a path-jailed temporary directory using FFmpeg ``silencedetect`` with
hard-split overlap fallback.
"""

from __future__ import annotations

import logging
import math
import os
import re
import shutil
import subprocess
import tempfile
import time
import uuid
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Dict, Iterator, List, Optional, Sequence, Tuple, Union

from common.audio_decode import KEEP_TIMES, says_disk_full
from common.wav_extent import verify_riff_wav_data_extent

from .readable_audio import count_seconds


_LOGGER = logging.getLogger(__name__)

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


# How often a running program is checked for a cancel.
CANCEL_POLL_SEC = 0.2

# Counting the length of a file that states none decodes all of it: about 10 s for 3 hours.
COUNT_TIMEOUT_SEC = 30 * 60.0


class Qwen3AsrChunkingError(RuntimeError):
    """Raised when audio probing, path jailing, or FFmpeg chunking fails."""


class _SoundNotReadError(Qwen3AsrChunkingError):
    """FFmpeg ran to its end and could not read the sound. A full disk, a timeout and a program that did not start are not this."""


@dataclass(frozen=True)
class AudioChunk:
    """One 16 kHz mono PCM16 WAV chunk on disk with its source time span."""

    index: int
    path: str
    start_sec: float
    end_sec: float
    duration_sec: float


def run_program(
    cmd: Sequence[str],
    *,
    timeout: float,
    cancel_check: Optional[Callable[[], None]] = None,
    env: Optional[Dict[str, str]] = None,
) -> "subprocess.CompletedProcess[str]":
    """Run a program to its end like ``subprocess.run``; it never outlives this call.

    ``cancel_check`` raises to cancel. It is asked while the program runs, so a
    cancel only has to set a flag, also when it comes while the program starts.
    """
    if cancel_check is not None:
        cancel_check()
    deadline = time.monotonic() + timeout
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
        errors="replace",
        env=env,
    )
    try:
        while True:
            if cancel_check is not None:
                cancel_check()
            try:
                stdout, stderr = proc.communicate(
                    timeout=max(0.0, min(CANCEL_POLL_SEC, deadline - time.monotonic())))
                break
            except subprocess.TimeoutExpired:
                if time.monotonic() >= deadline:
                    raise subprocess.TimeoutExpired(cmd, timeout) from None
    except BaseException:
        proc.kill()
        try:
            # Wait for the end: the caller removes the files the program had open.
            proc.communicate(timeout=5.0)
        except (OSError, ValueError, subprocess.TimeoutExpired):
            pass
        raise
    if cancel_check is not None:
        cancel_check()
    return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)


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
        for _ in range(5):
            shutil.rmtree(resolved_target, ignore_errors=True)
            if not resolved_target.exists():
                return True
            # Windows keeps a file while a virus scanner still has it open.
            time.sleep(0.1)
        return False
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
            data_bytes = frames * wf.getnchannels() * wf.getsampwidth()
            if not verify_riff_wav_data_extent(path, data_bytes, path.stat().st_size):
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
    cancel_check: Optional[Callable[[], None]] = None,
) -> float:
    """The length in seconds that the file states, in a WAV header or to FFmpeg. If it states none, it is counted."""
    wav_dur = probe_wav_duration(audio_path)
    if wav_dur is not None:
        return wav_dur

    proc = run_program(
        [ffmpeg_path, "-hide_banner", "-nostdin", "-i", str(audio_path)],
        timeout=timeout,
        cancel_check=cancel_check,
    )
    match = _DURATION_RE.search(proc.stderr or "")
    if not match:
        return _count_duration(audio_path, ffmpeg_path=ffmpeg_path, cancel_check=cancel_check)
    duration = int(match.group(1)) * 3600 + int(match.group(2)) * 60 + float(match.group(3))
    if not math.isfinite(duration) or duration < 0:
        raise Qwen3AsrChunkingError(f"Invalid audio duration parsed for: {audio_path}")
    return duration


def _count_duration(audio_path: Union[str, Path], *, ffmpeg_path: str, cancel_check: Optional[Callable[[], None]]) -> float:
    """The length of the sound as the parts will have it, with its gaps filled: a file without a length can have those too."""
    deadline = time.monotonic() + COUNT_TIMEOUT_SEC

    def ask() -> None:
        if cancel_check is not None:
            cancel_check()
        if time.monotonic() >= deadline:
            raise Qwen3AsrChunkingError(f"FFmpeg timed out counting the length of: {audio_path}")

    try:
        seconds, exit_code, _ = count_seconds(str(audio_path), ffmpeg_path, KEEP_TIMES, ask)
    except OSError as exc:
        raise Qwen3AsrChunkingError(f"FFmpeg could not count the length: {exc}") from exc
    if exit_code != 0 or seconds <= 0:
        raise Qwen3AsrChunkingError(f"Unable to determine audio duration for: {audio_path}")
    return seconds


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
    cancel_check: Optional[Callable[[], None]] = None,
) -> List[Tuple[float, float]]:
    """Run FFmpeg ``silencedetect`` and return silence intervals; returns ``[]`` on failure."""
    filter_expr = f"silencedetect=noise={noise_db}dB:d={min_silence_sec}"
    try:
        proc = run_program(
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
            timeout=timeout,
            cancel_check=cancel_check,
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

        earliest = cursor + bounded_min
        # Leave enough new audio for the final window when the sizes permit it.
        limit = min(cursor + bounded_max, max(earliest, duration_sec - bounded_min))

        # Score silence boundaries inside [earliest, limit], preferring longer
        # sentence/turn pauses over brief mid-phrase dips while keeping chunks well-filled.
        best_cut: Optional[float] = None
        best_score: float = float("-inf")
        for s_start, s_end in normalized_silences:
            if s_end < earliest:
                continue
            if s_start > limit:
                break
            # Center the cut in the usable part of the pause, away from speech.
            candidate = 0.5 * (max(earliest, s_start) + min(limit, s_end))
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
    cancel_check: Optional[Callable[[], None]] = None,
) -> Path:
    """Decode an audio file (or time slice) into a 16 kHz mono 16-bit PCM WAV file.

    A piece that cannot be read becomes silence where the file says when the sound behind it comes, so that keeps its
    time. A missing end stays missing: the chunk is then shorter, or has no sound at all.
    """
    target = Path(output_wav)
    seek = ["-ss", f"{start_sec:.6f}"] if start_sec is not None and start_sec > 0 else []
    try:
        _decode_wav(target, ffmpeg_path, [*seek, "-i", str(audio_path)], duration_sec, timeout, cancel_check)
        if not seek or probe_wav_duration(target) != 0:
            return target
    except _SoundNotReadError:
        if not seek:
            raise
    # In a damaged file the jump to the start can fail, or end where nothing can be read. FFmpeg then reports an error,
    # or in a FLAC file that all went well without any sound. So everything before the start is read too.
    _decode_wav(target, ffmpeg_path, ["-i", str(audio_path), *seek], duration_sec, timeout, cancel_check)
    return target


def _decode_wav(
    target: Path,
    ffmpeg_path: str,
    source: List[str],
    duration_sec: Optional[float],
    timeout: float,
    cancel_check: Optional[Callable[[], None]],
) -> None:
    cmd = [ffmpeg_path, "-hide_banner", "-nostdin", "-v", "error", "-y", *source]
    if duration_sec is not None:
        cmd.extend(["-t", f"{duration_sec:.6f}"])
    cmd.extend([
        *KEEP_TIMES,
        "-ac", "1",
        "-ar", str(SAMPLE_RATE),
        "-f", "wav",
        "-acodec", "pcm_s16le",
        str(target),
    ])
    try:
        proc = run_program(cmd, timeout=timeout, cancel_check=cancel_check)
    except subprocess.TimeoutExpired as exc:
        raise Qwen3AsrChunkingError(f"FFmpeg timed out decoding chunk: {target.name}") from exc
    except OSError as exc:
        raise Qwen3AsrChunkingError(f"FFmpeg failed to launch: {exc}") from exc

    if proc.returncode != 0:
        detail = (proc.stderr or "").strip()
        kind = Qwen3AsrChunkingError if says_disk_full(detail) else _SoundNotReadError
        raise kind(
            f"FFmpeg failed decoding chunk {target.name} (exit {proc.returncode}): {detail}"
        )
    if not target.is_file() or target.stat().st_size < 44:
        raise Qwen3AsrChunkingError(f"FFmpeg produced an empty or invalid WAV chunk: {target.name}")


def _keep_evened_part(path: Path, offset: int, count: Optional[int]) -> None:
    """Raise quiet speech in a decoded file and keep `count` samples from `offset` on, or all of them."""
    import numpy as np

    from .evened_sound import evened
    with wave.open(str(path), "rb") as source:
        sound = np.frombuffer(source.readframes(source.getnframes()), dtype="<i2")
    samples = evened(lambda first, last: sound[first:last], len(sound), offset,
                     len(sound) if count is None else min(len(sound), offset + count))
    if not len(samples):
        raise ValueError("The sound around a chunk does not reach it.")
    with wave.open(str(path), "wb") as out:
        out.setparams((1, 2, SAMPLE_RATE, len(samples), "NONE", ""))
        out.writeframes(samples.astype("<i2").tobytes())


def decode_heard_chunk(
    audio_path: Union[str, Path],
    output_wav: Union[str, Path],
    *,
    ffmpeg_path: str,
    raise_quiet: bool,
    start_sec: float = 0.0,
    duration_sec: Optional[float] = None,
    cancel_check: Optional[Callable[[], None]] = None,
) -> Path:
    """Decode a part of the recording as the engine hears it, with `raise_quiet` with quiet speech raised.

    The sound around the part is decoded with it, so its first and last seconds are raised as in the whole recording.
    Where the recording is cut is decided on the sound as it was recorded, which `silencedetect` measured. If the sound
    cannot be evened out, the engine hears it as it was recorded. Without a duration it goes on to the end.
    """
    if not raise_quiet:
        return decode_wav_chunk(audio_path, output_wav, ffmpeg_path=ffmpeg_path, start_sec=start_sec,
                                duration_sec=duration_sec, cancel_check=cancel_check)
    # Frames of an eighth of a second count from the start of the recording, 5.5 s are enough on each side.
    first = max(0, math.floor((start_sec - 5.5) * 8)) / 8
    wider = None if duration_sec is None else start_sec + duration_sec + 5.5 - first
    count = None if duration_sec is None else round(duration_sec * SAMPLE_RATE)
    target = decode_wav_chunk(audio_path, output_wav, ffmpeg_path=ffmpeg_path, start_sec=first,
                              duration_sec=wider, cancel_check=cancel_check)
    try:
        _keep_evened_part(target, round((start_sec - first) * SAMPLE_RATE), count)
        return target
    except Exception as exc:
        _LOGGER.warning("Quiet speech is not raised in %s: %s", target.name, type(exc).__name__)
    return decode_wav_chunk(audio_path, output_wav, ffmpeg_path=ffmpeg_path, start_sec=start_sec,
                            duration_sec=duration_sec, cancel_check=cancel_check)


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
        raise_quiet: bool = False,
    ) -> None:
        self.source_path = source_path
        self.ffmpeg_path = ffmpeg_path
        self.windows = windows
        self.temp_dir = temp_dir
        self.temp_root = temp_root
        self.duration_sec = duration_sec
        self.single_full_file = single_full_file
        # Whether the engine hears quiet speech raised. The cuts never depend on it.
        self.raise_quiet = raise_quiet

    def cleanup(self) -> bool:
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

    Asks ``cancel_check`` between the steps and while FFmpeg runs. Cleans up the jailed temp dir on any error.
    """
    if cancel_check is not None:
        cancel_check()

    source = Path(audio_path)
    if not source.is_file():
        raise Qwen3AsrChunkingError(f"Audio file not found: {source}")

    ffmpeg = resolve_ffmpeg_path(ffmpeg_path)
    if cancel_check is not None:
        cancel_check()

    duration_sec = probe_audio_duration(source, ffmpeg_path=ffmpeg, cancel_check=cancel_check)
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
            cancel_check=cancel_check,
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
    *,
    cancel_check: Optional[Callable[[], None]] = None,
) -> AudioChunk:
    """Decode one planned chunk window into ``plan.temp_dir``."""
    chunk_dur = round(max(0.0, end_sec - start_sec), 6)
    wav_path = plan.temp_dir / f"chunk_{index:04d}.wav"
    decode_heard_chunk(
        plan.source_path,
        wav_path,
        ffmpeg_path=plan.ffmpeg_path,
        raise_quiet=plan.raise_quiet,
        start_sec=start_sec,
        # A short recording is decoded to its end: its stated duration can be a little too short.
        duration_sec=None if plan.single_full_file and index == 0 else chunk_dur,
        cancel_check=cancel_check,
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
        chunk = decode_single_chunk(plan, idx, start_sec, end_sec, cancel_check=cancel_check)
        try:
            yield chunk
        finally:
            try:
                Path(chunk.path).unlink(missing_ok=True)
            except OSError:
                pass
