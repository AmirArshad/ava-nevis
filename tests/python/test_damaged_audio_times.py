"""The sound that Parakeet, TinyASR and the speaker program hear keeps its times, whatever cannot be read in the file."""

from __future__ import annotations

import shutil
import subprocess
import wave
from array import array
from pathlib import Path

import pytest

from diarization.audio_prep import prepare_diarization_audio
from transcription import evened_sound
from transcription.parakeet_transcriber import ParakeetTranscriber
from transcription.tinyasr_transcriber import prepare_sound

FFMPEG = shutil.which("ffmpeg")
pytestmark = pytest.mark.skipif(FFMPEG is None, reason="needs ffmpeg")
RATE = 16000
SECONDS = 30


def _ffmpeg(*args):
    return subprocess.run([FFMPEG, "-nostdin", "-v", "error", "-y", *args], check=True, capture_output=True).stdout


def _make(path: Path, *codec, late: float = 0) -> Path:
    """Two different channels, with one loud second near the end that must be found where it was."""
    sound = f"aevalsrc=exprs=0.05*sin(2*PI*220*t)+0.6*sin(2*PI*700*t)*between(t\\,25\\,26)|0.04*sin(2*PI*330*t):s=48000:d={SECONDS}"
    _ffmpeg(*(["-itsoffset", str(late)] if late else []), "-f", "lavfi", "-i", sound, *codec, str(path))
    return path


def _damage(path: Path, start: float, end: float) -> None:
    data = bytearray(path.read_bytes())
    first, last = int(len(data) * start), int(len(data) * end)
    data[first:last] = bytes(last - first)
    path.write_bytes(data)


def _read(path) -> array:
    with wave.open(str(path), "rb") as handle:
        assert (handle.getnchannels(), handle.getsampwidth(), handle.getframerate()) == (1, 2, RATE)
        return array("h", handle.readframes(handle.getnframes()))


def _parakeet(source: Path, folder: Path) -> array:
    transcriber = ParakeetTranscriber(model_dir=str(folder), adapter_id="a", ffmpeg=FFMPEG, decode_temp_dir=str(folder))
    try:
        return _read(transcriber._ensure_pcm_source(str(source)).wav_path)
    finally:
        transcriber.close()


def _tinyasr(source: Path, folder: Path) -> array:
    # Raising quiet speech comes after the decoding and has its own tests.
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(evened_sound, "even_out_wav", lambda *_: None)
        return _read(prepare_sound(str(source), str(folder), ffmpeg_path=FFMPEG, cancel_check=lambda: None))


DECODERS = {
    "TinyASR": _tinyasr,
    "Parakeet": _parakeet,
    "speaker program": lambda source, folder: _read(prepare_diarization_audio(str(source), str(folder), ffmpeg_path=FFMPEG)),
}


@pytest.mark.parametrize("decode", DECODERS.values(), ids=DECODERS)
@pytest.mark.parametrize("name", ["talk.flac", "talk.m4a"])
def test_what_follows_a_piece_that_cannot_be_read_stays_in_its_place(tmp_path, decode, name):
    source = _make(tmp_path / name)
    _damage(source, 0.3, 0.6)
    samples = decode(source, tmp_path)
    assert abs(len(samples) / RATE - SECONDS) < 0.1
    # By tenths of a second, because the edge of the damage can click.
    tenth = RATE // 10
    loud = [index for index in range(len(samples) // tenth) if sum(map(abs, samples[index * tenth:(index + 1) * tenth])) > 4000 * tenth]
    assert loud[0] in (249, 250) and loud[-1] in (259, 260) and len(loud) in (10, 11)


@pytest.mark.parametrize("decode", DECODERS.values(), ids=DECODERS)
@pytest.mark.parametrize(("name", "late"), [("talk.wav", 0), ("talk.flac", 0), ("talk.m4a", 0), ("late.m4a", 1.5), ("late.mka", 1.5)])
def test_a_whole_sound_file_gives_the_same_samples_as_ever(tmp_path, decode, name, late):
    source = _make(tmp_path / name, *(["-c:a", "flac"] if name.endswith(".mka") else []), late=late)
    plain = array("h", _ffmpeg("-i", str(source), "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"))
    assert decode(source, tmp_path) == plain
