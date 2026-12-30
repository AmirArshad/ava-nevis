"""Both engines read the right part of the audio, and a word at a window border comes once.

Every sample of the audio holds its own position, and the fake model answers with the words of the part that it
got. So a wrong start, length or offset gives a wrong transcript, as with a real model.
"""

from __future__ import annotations

import json
import subprocess
import sys
import time
import wave
from array import array
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.transcription import parakeet_transcriber
from backend.transcription import qwen3_asr_chunking as chunking
from backend.transcription import qwen3_asr_transcriber as qwen
from backend.transcription.parakeet_transcriber import ParakeetTranscriber

RATE = 16000
STEP = RATE // 100  # One value for each hundredth of a second.


def _write_wav(path, samples):
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(RATE)
        handle.writeframes(samples.tobytes())
    return path


def _position_wav(path, seconds):
    return _write_wav(path, array("h", (index // STEP for index in range(int(seconds * RATE)))))


def _read_wav(path):
    with wave.open(str(path), "rb") as handle:
        return array("h", handle.readframes(handle.getnframes()))


def _part(pcm):
    """The part of the recording that these samples are, in seconds."""
    return pcm[0] / 100, (pcm[-1] + 1) / 100


def _cut(source, cmd):
    """What FFmpeg takes from the source for the start and the length in its arguments."""
    def option(name, default):
        return float(cmd[cmd.index(name) + 1]) if name in cmd else default
    samples = _read_wav(source)
    start = round(option("-ss", 0.0) * RATE)
    return samples[start:start + round(option("-t", len(samples) / RATE) * RATE)]


class _ParakeetModel:
    """Hears each word of ``script`` that is in its audio. ``late`` moves the times of one window."""

    device = "cpu"

    def __init__(self, script, late=None):
        self.script, self.late, self.parts = script, late or {}, []

    def transcribe_window(self, pcm, *, input_start, input_end):
        start, end = _part(array("h", pcm))
        late = self.late.get(len(self.parts), 0.0)
        self.parts.append((start, end))
        return [{"start": input_start + at - start + late, "end": input_start + at - start + late + .02, "text": text}
                for at, text in self.script if start <= at < end]


def _run_parakeet(source, script, late=None):
    engine = ParakeetTranscriber(model_dir="unused", adapter_id="parakeet-onnx-cpu-v1", ffmpeg="ffmpeg", ffprobe="no-ffprobe")
    engine.adapter = _ParakeetModel(script, late)
    result = engine.transcribe_file(str(source), save_markdown=False)
    return result, engine.adapter.parts


PARAKEET_PARTS = [(0.0, 18.35), (17.65, 36.35), (35.65, 40.0)]


def test_parakeet_reads_each_window_with_its_context_and_keeps_every_word_once(tmp_path):
    script = [(1.0, "first"), (15.0, "before"), (18.0, "border"), (22.0, "after"), (39.0, "last")]
    result, parts = _run_parakeet(_position_wav(tmp_path / "a.wav", 40), script)
    assert parts == PARAKEET_PARTS
    assert [(round(item["start"], 2), item["text"]) for item in result["segments"]] == script


def test_parakeet_window_by_window_decoding_starts_at_the_window(tmp_path, monkeypatch):
    source = _position_wav(tmp_path / "a.wav", 40)
    recording = tmp_path / "a.opus"
    recording.write_bytes(b"OggS")

    def ffmpeg(cmd, **_options):
        if cmd[-1] != "-":
            return SimpleNamespace(returncode=0, stdout="", stderr="Duration: 00:00:40.00,")
        return SimpleNamespace(returncode=0, stdout=_cut(source, cmd).tobytes(), stderr=b"")

    monkeypatch.setattr(parakeet_transcriber.subprocess, "run", ffmpeg)
    monkeypatch.setattr(parakeet_transcriber.shutil, "disk_usage", lambda _path: SimpleNamespace(free=0))
    script = [(1.0, "first"), (22.0, "after"), (39.0, "last")]
    result, parts = _run_parakeet(recording, script)
    assert parts == PARAKEET_PARTS
    assert [(round(item["start"], 2), item["text"]) for item in result["segments"]] == script


def test_parakeet_drops_words_that_two_windows_heard_at_slightly_other_times(tmp_path):
    source = _position_wav(tmp_path / "a.wav", 30)
    result, _parts = _run_parakeet(source, [(17.80, "good"), (17.90, "morning"), (18.30, "all")], late={1: .25})
    assert " ".join(item["text"] for item in result["segments"]) == "good morning all"


def test_parakeet_keeps_words_that_were_really_said_twice_at_a_border(tmp_path):
    source = _position_wav(tmp_path / "a.wav", 30)
    script = [(17.40, "no"), (17.50, "no"), (18.20, "no"), (18.30, "no")]
    result, _parts = _run_parakeet(source, script)
    assert " ".join(item["text"] for item in result["segments"]) == "no no no no"


@pytest.fixture
def qwen_run(tmp_path, monkeypatch):
    """Run Qwen3-ASR with a fake FFmpeg that cuts by its arguments and a fake model program."""
    source = _position_wav(tmp_path / "a.wav", 52)
    files = {name: tmp_path / name for name in ("crispasr", "model.gguf", "ffmpeg")}
    for file in files.values():
        file.write_bytes(b"GGUF\x00\x00\x00\x00")
    decodes, parts = [], []

    def ffmpeg(cmd, **_options):
        if not any("silencedetect" in str(part) for part in cmd):
            decodes.append(cmd)
            _write_wav(cmd[-1], _cut(source, cmd))
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    def run(script):
        class Model:
            returncode = 0

            def __init__(self, cmd, **_options):
                self.cmd = cmd

            def poll(self):
                return self.returncode

            def communicate(self, timeout=None):
                start, end = _part(_read_wav(self.cmd[self.cmd.index("-f") + 1]))
                parts.append((start, end))
                heard = [{"offsets": {"from": round((at - start) * 1000), "to": round((until - start) * 1000)}, "text": text}
                         for at, until, text in script if start <= at < end]
                Path(self.cmd[self.cmd.index("-of") + 1] + ".json").write_text(
                    json.dumps({"crispasr": {"language": "en"}, "transcription": heard}), encoding="utf-8")
                return "", ""

        monkeypatch.setattr(chunking, "run_program", ffmpeg)
        monkeypatch.setattr(qwen.subprocess, "Popen", Model)
        engine = qwen.Qwen3AsrTranscriber(
            runtime_bin=str(files["crispasr"]), model_path=str(files["model.gguf"]), model_id="qwen3-asr-0.6b",
            device="cpu", language="en", ffmpeg_path=str(files["ffmpeg"]), temp_root=tmp_path / "temp", threads=1)
        return engine.transcribe_file(str(source), output_path=str(tmp_path / "out.md"))["segments"], decodes, parts

    return run


def test_qwen_reads_each_chunk_and_keeps_every_word_once(qwen_run):
    segments, decodes, parts = qwen_run([
        (1.0, 3.0, "first words"), (27.6, 27.9, "border words"), (30.0, 32.0, "after"), (50.0, 51.5, "last words")])
    # Both chunks have "border words", so the 6 seconds around that border are read once more.
    assert parts == [(0.0, 28.0), (27.5, 52.0), (24.75, 30.75)]
    assert segments == [
        {"start": 1.0, "end": 3.0, "text": "first words"},
        {"start": 27.6, "end": 27.9, "text": "border words"},
        {"start": 30.0, "end": 32.0, "text": "after"},
        {"start": 50.0, "end": 51.5, "text": "last words"},
    ]
    second = decodes[1]
    # 5.5 seconds more on each side are read to raise quiet speech, and the model does not get them.
    assert second[second.index("-ss") + 1] == "22.000000" and second.index("-ss") < second.index("-i")
    assert second[second.index("-t") + 1] == "35.500000"


def test_qwen_words_do_not_end_after_their_chunk(qwen_run):
    segments, _decodes, _parts = qwen_run([(20.0, 45.0, "too long"), (50.0, 90.0, "also too long")])
    assert [(item["start"], item["end"]) for item in segments] == [(20.0, 28.0), (50.0, 52.0)]


def test_qwen_words_do_not_end_after_the_recording():
    assert qwen.offset_chunk_segments(
        [{"start": 1.0, "end": 9.0, "text": "last"}], chunk_start_sec=50.0, chunk_duration_sec=10.0, total_duration_sec=52.0,
    ) == [{"start": 51.0, "end": 52.0, "text": "last"}]


def test_a_program_that_hangs_is_ended_at_its_time_limit():
    end = time.monotonic() + 15

    def stop_the_test():
        assert time.monotonic() < end, "the time limit was ignored"

    with pytest.raises(subprocess.TimeoutExpired):
        chunking.run_program([sys.executable, "-c", "import time; time.sleep(60)"], timeout=.3, cancel_check=stop_the_test)
