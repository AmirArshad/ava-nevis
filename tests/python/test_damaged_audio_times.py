"""The sound that the engines and the speaker program hear keeps its times, whatever cannot be read in the file."""

from __future__ import annotations

import shutil
import subprocess
import wave
from array import array
from pathlib import Path

import pytest

from diarization.audio_prep import prepare_diarization_audio
from transcription import evened_sound
from transcription.evened_sound import evened
from transcription.parakeet_transcriber import ParakeetTranscriber
from transcription.qwen3_asr_chunking import decode_heard_chunk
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


def _qwen(source: Path, folder: Path, *, start: float = 0, seconds: float | None = None, raising: str = "off") -> array:
    """A part of the recording as Qwen3-ASR hears it: as recorded, with quiet speech raised, or when raising fails."""
    with pytest.MonkeyPatch.context() as patch:
        if raising == "fails":
            patch.setattr(evened_sound, "evened", lambda *_: 1 / 0)
        return _read(decode_heard_chunk(str(source), folder / "chunk.wav", ffmpeg_path=FFMPEG, raise_quiet=raising != "off",
                                        start_sec=start, duration_sec=seconds))


DECODERS = {
    "Qwen3-ASR": _qwen,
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


@pytest.mark.parametrize("raising", ["off", "on", "fails"])
@pytest.mark.parametrize(("start", "seconds"), [(0, None), (5, 22), (12, 15), (20.25, 8)])
@pytest.mark.parametrize("name", ["talk.flac", "talk.m4a"])
def test_a_part_for_qwen3_asr_keeps_its_times_too(tmp_path, name, start, seconds, raising):
    source = _make(tmp_path / name)
    _damage(source, 0.3, 0.6)
    samples = _qwen(source, tmp_path, start=start, seconds=seconds, raising=raising)
    assert abs(len(samples) / RATE - (seconds or SECONDS)) < 0.1
    # Raised, the hum before the loud second is louder too, so only the tone of that second is looked for.
    np = pytest.importorskip("numpy")
    tenth = RATE // 10
    parts = np.array(samples[:len(samples) // tenth * tenth], float).reshape(-1, tenth)
    tone = np.abs(parts @ np.exp(-2j * np.pi * 700 * np.arange(tenth) / RATE))
    loud = np.flatnonzero(tone > tone.max() / 2) + start * 10
    assert abs(loud[0] - 250) <= 1 and abs(loud[-1] - 259) <= 1


@pytest.mark.parametrize("decode", DECODERS.values(), ids=DECODERS)
@pytest.mark.parametrize(("name", "late"), [("talk.wav", 0), ("talk.flac", 0), ("talk.m4a", 0), ("late.m4a", 1.5), ("late.mka", 1.5)])
def test_a_whole_sound_file_gives_the_same_samples_as_ever(tmp_path, decode, name, late):
    source = _make(tmp_path / name, *(["-c:a", "flac"] if name.endswith(".mka") else []), late=late)
    plain = array("h", _ffmpeg("-i", str(source), "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"))
    assert decode(source, tmp_path) == plain


@pytest.mark.parametrize(("start", "seconds"), [(0, None), (1.3337, 7), (14.5, 28), (20.123456, 5)])
@pytest.mark.parametrize("name", ["talk.wav", "talk.flac", "talk.m4a", "talk.mp3", "talk.opus"])
def test_a_part_of_a_whole_file_gives_the_same_samples_as_ever(tmp_path, name, start, seconds):
    np = pytest.importorskip("numpy")
    source = _make(tmp_path / name, *(["-c:a", "libopus"] if name.endswith(".opus") else []))

    def plain(first, length):
        return np.frombuffer(_ffmpeg(*(["-ss", f"{first:.6f}"] if first else []), "-i", str(source), *(["-t", f"{length:.6f}"] if length else []),
                                     "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"), "<i2")

    expected = plain(start, seconds)
    for raising in ("off", "fails"):
        assert np.array_equal(_qwen(source, tmp_path, start=start, seconds=seconds, raising=raising), expected), raising
    # The part is raised with 5.5 seconds around it, from a border of an eighth of a second on.
    first = max(0, int((start - 5.5) * 8)) / 8
    wide = plain(first, seconds and start + seconds + 5.5 - first)
    offset = round((start - first) * RATE)
    end = min(len(wide), offset + round(seconds * RATE)) if seconds else len(wide)
    raised = evened(lambda low, high: wide[low:high], len(wide), offset, end)
    assert np.array_equal(_qwen(source, tmp_path, start=start, seconds=seconds, raising="on"), raised)
