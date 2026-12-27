"""The length in the header of a WAV may be wrong; then FFmpeg finds the real one."""

from __future__ import annotations

import shutil
import struct
import wave

import pytest

from backend.transcription import parakeet_transcriber, qwen3_asr_chunking

FFMPEG = shutil.which("ffmpeg")
SECONDS = 2


def _wav(path, header_bytes=None, seconds=SECONDS):
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(16000)
        handle.writeframes(b"\x01\x00" * 16000 * seconds)
    if header_bytes is not None:
        content = bytearray(path.read_bytes())
        content[40:44] = struct.pack("<I", header_bytes)
        path.write_bytes(content)
    return str(path)


WRONG_LENGTHS = {"zero": 0, "from a pipe": 0xFFFFFFFF, "more than the file": 3600 * 32000}


@pytest.mark.parametrize("header_bytes", WRONG_LENGTHS.values(), ids=WRONG_LENGTHS.keys())
def test_neither_engine_believes_a_wrong_wav_length(tmp_path, header_bytes):
    source = _wav(tmp_path / "recording.wav", header_bytes)
    assert qwen3_asr_chunking.probe_wav_duration(source) is None
    assert parakeet_transcriber._probe_wav_info(source) is None


@pytest.mark.skipif(FFMPEG is None, reason="FFmpeg is not installed")
@pytest.mark.parametrize("header_bytes", WRONG_LENGTHS.values(), ids=WRONG_LENGTHS.keys())
def test_ffmpeg_finds_the_real_length(tmp_path, header_bytes):
    source = _wav(tmp_path / "recording.wav", header_bytes)
    assert qwen3_asr_chunking.probe_audio_duration(source, ffmpeg_path=FFMPEG) == pytest.approx(SECONDS)
    engine = object.__new__(parakeet_transcriber.ParakeetTranscriber)
    engine.ffmpeg, engine.ffprobe = FFMPEG, "no-such-ffprobe"
    assert engine._duration(source) == pytest.approx(SECONDS)


def test_a_right_length_and_a_really_empty_wav_need_no_ffmpeg(tmp_path):
    for seconds in (SECONDS, 0):
        source = _wav(tmp_path / f"{seconds}.wav", seconds=seconds)
        assert qwen3_asr_chunking.probe_wav_duration(source) == seconds
        assert parakeet_transcriber._probe_wav_info(source)["duration"] == seconds
