"""Diarization audio preparation helpers (ffmpeg 16 kHz mono WAV)."""

from __future__ import annotations

import subprocess
from pathlib import Path


def build_audio_conversion_command(ffmpeg_path: str, source_path: Path, target_path: Path) -> list[str]:
    return [
        ffmpeg_path,
        "-y",
        "-i",
        str(source_path),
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

    target_path = Path(work_dir) / f"{source_path.stem}.diarization.16k.wav"
    command = build_audio_conversion_command(ffmpeg_path, source_path, target_path)
    result = subprocess.run(command, capture_output=True, text=True, check=False)

    if result.returncode != 0:
        raise RuntimeError(f"Could not prepare audio for diarization with ffmpeg (exit code {result.returncode}).")
    if not target_path.exists():
        raise RuntimeError("ffmpeg did not create the diarization WAV file.")

    return target_path


def get_audio_duration_seconds(audio_path: Path) -> float:
    import wave

    try:
        with wave.open(str(audio_path), "rb") as handle:
            frame_rate = handle.getframerate()
            if frame_rate <= 0:
                return 0.0
            return float(handle.getnframes()) / float(frame_rate)
    except (wave.Error, OSError):
        return 0.0
