"""Diarization audio preparation helpers (ffmpeg 16 kHz mono WAV)."""

from __future__ import annotations

import struct
import subprocess
import wave
from pathlib import Path

from common.audio_decode import KEEP_TIMES
from common.wav_extent import verify_riff_wav_data_extent

# ``wave`` raises RuntimeError when a chunk of a damaged file runs past the end.
UNREADABLE_WAV_ERRORS = (wave.Error, OSError, EOFError, RuntimeError)


def _wav_format_number(audio_path: Path) -> int | None:
    """The number of the audio format in the header. ``wave`` does not tell it."""
    with audio_path.open("rb") as handle:
        handle.seek(12)
        while len(chunk := handle.read(8)) == 8:
            chunk_id, size = struct.unpack("<4sI", chunk)
            if chunk_id == b"fmt ":
                return int.from_bytes(handle.read(2), "little")
            handle.seek(size + (size & 1), 1)
    return None


def is_pcm16_mono_16k_wav(audio_path: Path) -> bool:
    """Return True if ``audio_path`` is already a valid 16 kHz mono PCM S16LE RIFF WAV."""
    try:
        st = audio_path.stat()
    except OSError:
        return False
    if not audio_path.is_file() or st.st_size < 44:
        return False
    try:
        with audio_path.open("rb") as header:
            riff = header.read(12)
            if len(riff) < 12 or riff[:4] != b"RIFF" or riff[8:12] != b"WAVE":
                return False
        with wave.open(str(audio_path), "rb") as handle:
            if (
                handle.getcomptype() != "NONE"
                or handle.getnchannels() != 1
                or handle.getsampwidth() != 2
                or handle.getframerate() != 16000
            ):
                return False
            nframes = handle.getnframes()
            if nframes <= 0 or not verify_riff_wav_data_extent(audio_path, nframes * 2, st.st_size):
                return False
        # The speaker program takes no other format, also not the "extensible" one that holds the same samples.
        return _wav_format_number(audio_path) == 1
    except UNREADABLE_WAV_ERRORS:
        return False


def build_audio_conversion_command(ffmpeg_path: str, source_path: Path, target_path: Path) -> list[str]:
    return [
        ffmpeg_path,
        "-y",
        "-i",
        str(source_path),
        *KEEP_TIMES,
        "-ac",
        "1",
        "-ar",
        "16000",
        str(target_path),
    ]


def prepare_diarization_audio(audio_path: str, work_dir: str, *, ffmpeg_path: str = "ffmpeg") -> Path:
    source_path = Path(audio_path)
    if not source_path.exists():
        raise FileNotFoundError(f"Audio file not found: {source_path}")

    # Skip redundant ffmpeg transcoding when the recording is already a valid
    # 16 kHz mono PCM16 WAV; callers only clean up work_dir, never source_path.
    if is_pcm16_mono_16k_wav(source_path):
        return source_path

    target_path = Path(work_dir) / f"{source_path.stem}.diarization.16k.wav"
    command = build_audio_conversion_command(ffmpeg_path, source_path, target_path)
    result = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, check=False)

    if result.returncode != 0:
        raise RuntimeError(f"Could not prepare audio for diarization with ffmpeg (exit code {result.returncode}).")
    if not target_path.exists():
        raise RuntimeError("ffmpeg did not create the diarization WAV file.")

    return target_path


def get_audio_duration_seconds(audio_path: Path) -> float:
    try:
        with wave.open(str(audio_path), "rb") as handle:
            frame_rate = handle.getframerate()
            if frame_rate <= 0:
                return 0.0
            return float(handle.getnframes()) / float(frame_rate)
    except UNREADABLE_WAV_ERRORS:
        return 0.0
