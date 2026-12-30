"""The sound that the engines and the speaker program hear keeps its times, whatever cannot be read in the file."""

from __future__ import annotations

import shutil
import subprocess
import sys
import time
import wave
from array import array
from pathlib import Path

import pytest

from diarization.audio_prep import prepare_diarization_audio
from transcription.evened_sound import evened
from transcription.parakeet_transcriber import ParakeetTranscriber
from transcription import evened_sound, qwen3_asr_chunking as chunking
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


MINUTES = 3 * 60


def _rising(path: Path, *codec) -> Path:
    """A tone that rises by 8 Hz a second, so each second of sound says where it belongs."""
    _ffmpeg("-f", "lavfi", "-i", f"aevalsrc=0.5*sin(2*PI*(200*t+4*t*t)):s=48000:d={MINUTES}", *codec, str(path))
    return path


def _places(samples, start: float = 0) -> dict[int, int]:
    """For each second of the recording that has sound here, the second that its tone belongs to."""
    np = pytest.importorskip("numpy")
    found = {}
    for second in range(len(samples) // RATE):
        part = np.array(samples[second * RATE:(second + 1) * RATE], float)
        if np.abs(part).mean() > 4000:
            pitch = int(np.abs(np.fft.rfft(part * np.hanning(RATE))).argmax())
            found[round(start) + second] = round((pitch - 200) / 8 - 0.5 - (start - round(start)))
    return found


def _hear_all(source: Path, folder: Path) -> tuple[float, dict[int, int]]:
    """The length that Qwen3-ASR plans with, and what it hears in all its parts together."""
    found = {}
    with chunking.plan_audio_chunks(source, ffmpeg_path=FFMPEG, temp_root=folder / "parts") as plan:
        for chunk in chunking.iter_audio_chunks(plan):
            found.update(_places(_read(chunk.path), chunk.start_sec))
        return plan.duration_sec, found


def _hear_whole(source: Path, folder: Path) -> tuple[float, dict[int, int]]:
    """The same of the whole file, decoded in one go."""
    samples = _read(chunking.decode_wav_chunk(source, folder / "whole.wav", ffmpeg_path=FFMPEG))
    return len(samples) / RATE, _places(samples)


def test_a_hole_as_long_as_a_part_does_not_end_the_job(tmp_path):
    source = _rising(tmp_path / "talk.m4a")
    _damage(source, 0.3, 0.6)
    with pytest.raises(chunking.Qwen3AsrChunkingError):
        chunking._decode_wav(tmp_path / "x.wav", FFMPEG, ["-ss", "84", "-i", str(source)], 20, 60, None)
    _, whole = _hear_whole(source, tmp_path)
    length, heard = _hear_all(source, tmp_path)
    assert length == pytest.approx(MINUTES, abs=0.1)
    assert all(abs(second - place) <= 1 for second, place in heard.items()), heard
    # The seconds at the edge of a hole or a part can differ.
    assert len(set(whole) ^ set(heard)) <= 6
    assert {10, 50, 110, 125, 170} <= set(heard) and not set(range(56, 106)) & set(heard)


@pytest.mark.parametrize(("report", "reads"), [("Invalid data found when processing input", 2), ("Error writing trailer: No space left on device", 1)])
def test_only_sound_that_cannot_be_read_is_worth_a_second_read(tmp_path, monkeypatch, report, reads):
    commands = []

    def fail(command, **_):
        commands.append(command)
        return subprocess.CompletedProcess(command, 69, "", report)

    monkeypatch.setattr(chunking, "run_program", fail)
    with pytest.raises(chunking.Qwen3AsrChunkingError, match=report):
        chunking.decode_wav_chunk("talk.m4a", tmp_path / "x.wav", ffmpeg_path="ffmpeg", start_sec=84, duration_sec=20)
    assert [command.index("-ss") < command.index("-i") for command in commands] == [True, False][:reads]


class _Cancelled(RuntimeError):
    pass


@pytest.mark.parametrize("error", [_Cancelled(), subprocess.TimeoutExpired("ffmpeg", 1), OSError("not started")])
def test_a_cancel_a_timeout_and_a_program_that_does_not_start_end_it_at_once(tmp_path, monkeypatch, error):
    calls = []

    def stop(*_, **__):
        calls.append(1)
        raise error

    monkeypatch.setattr(chunking, "run_program", stop)
    with pytest.raises(_Cancelled if isinstance(error, _Cancelled) else chunking.Qwen3AsrChunkingError):
        chunking.decode_wav_chunk("talk.m4a", tmp_path / "x.wav", ffmpeg_path="ffmpeg", start_sec=84, duration_sec=20)
    assert len(calls) == 1


@pytest.mark.skipif(not Path("/dev/full").exists(), reason="needs a device that is always full")
def test_the_real_ffmpeg_says_when_the_disk_is_full(tmp_path, monkeypatch):
    source = _rising(tmp_path / "talk.m4a")
    (tmp_path / "full.wav").symlink_to("/dev/full")
    reads = []
    run = chunking.run_program
    monkeypatch.setattr(chunking, "run_program", lambda command, **more: reads.append(1) or run(command, **more))
    with pytest.raises(chunking.Qwen3AsrChunkingError, match="No space left"):
        chunking.decode_wav_chunk(source, tmp_path / "full.wav", ffmpeg_path=FFMPEG, start_sec=84, duration_sec=20)
    assert len(reads) == 1


# Opus is the app's own format. A WebM file that was written while it was sent never states a length.
NO_LENGTH = {
    "the end of an Opus file": ("talk.opus", ["-c:a", "libopus"], (0.9, 1)),
    "a third of an Opus file": ("talk.opus", ["-c:a", "libopus"], (0.7, 1)),
    "a hole in a live WebM file": ("talk.webm", ["-c:a", "libopus", "-live", "1"], (0.3, 0.6)),
    "a whole live WebM file": ("talk.webm", ["-c:a", "libopus", "-live", "1"], (0, 0)),
}


@pytest.mark.parametrize(("name", "codec", "damage"), NO_LENGTH.values(), ids=NO_LENGTH)
def test_a_file_that_states_no_length_is_counted_and_keeps_its_times(tmp_path, name, codec, damage):
    source = _rising(tmp_path / name, *codec)
    _damage(source, *damage)
    stated = subprocess.run([FFMPEG, "-i", str(source)], capture_output=True, encoding="utf-8", errors="replace").stderr
    assert "Duration: N/A" in stated
    seconds, whole = _hear_whole(source, tmp_path)
    length, heard = _hear_all(source, tmp_path)
    assert length == pytest.approx(seconds, abs=0.01)
    assert len(heard) > 60 and all(abs(second - place) <= 1 for second, place in heard.items()), heard
    # The seconds at the edge of a hole or a part can differ.
    assert len(set(whole) ^ set(heard)) <= 6


def test_a_file_without_any_sound_still_has_no_length(tmp_path):
    (tmp_path / "talk.opus").write_bytes(b"OggS" + bytes(5000))
    with pytest.raises(chunking.Qwen3AsrChunkingError, match="Unable to determine audio duration"):
        chunking.probe_audio_duration(tmp_path / "talk.opus", ffmpeg_path=FFMPEG)


@pytest.mark.parametrize("end", ["cancel", "timeout"])
def test_counting_ends_at_once(tmp_path, monkeypatch, end):
    """With a program that never ends, as FFmpeg on a network drive that hangs."""
    program = tmp_path / "hang.py"
    program.write_text("import time\ntime.sleep(60)\n", encoding="utf-8")
    popen, children = subprocess.Popen, []

    def hang(_command, **more):
        children.append(popen([sys.executable, str(program)], **more))
        return children[-1]

    monkeypatch.setattr("transcription.readable_audio.subprocess.Popen", hang)
    started = time.monotonic()

    def cancel():
        if end == "cancel" and time.monotonic() > started + 0.5:
            raise _Cancelled()

    if end == "timeout":
        monkeypatch.setattr(chunking, "COUNT_TIMEOUT_SEC", 0.5)
    with pytest.raises(_Cancelled if end == "cancel" else chunking.Qwen3AsrChunkingError):
        chunking._count_duration("talk.opus", ffmpeg_path=FFMPEG, cancel_check=cancel)
    assert time.monotonic() - started < 10 and children[0].poll() is not None


@pytest.mark.parametrize(("name", "codec", "damage"), NO_LENGTH.values(), ids=NO_LENGTH)
def test_parakeet_counts_a_file_that_states_no_length(tmp_path, name, codec, damage):
    source = _rising(tmp_path / name, *codec)
    _damage(source, *damage)
    transcriber = ParakeetTranscriber(model_dir="unused", adapter_id="parakeet-onnx-cpu-v1", ffmpeg=FFMPEG,
                                      ffprobe="missing-ffprobe", decode_temp_dir=str(tmp_path))
    seconds, _whole = _hear_whole(source, tmp_path)
    assert transcriber._duration(str(source)) == pytest.approx(seconds, abs=0.01)
