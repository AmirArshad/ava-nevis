"""The TinyASR job with a stand-in for tinyasr-cli and FFmpeg: words, speakers, files, failures and cancel."""

from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

from backend.transcription import tinyasr_transcriber as tinyasr
from backend.transcription.captions import hash_transcript_text, validate_captions_payload

BACKEND = Path(__file__).resolve().parents[2] / "backend"

# Stands in for both programs. It notes that it runs, waits when it is told to, and answers with the file beside it.
TOOL = """#!{python}
import json, os, sys, time, wave
from pathlib import Path
here = Path(__file__).parent
name = Path(__file__).name
(here / (name + ".pid")).write_text(str(os.getpid()))
if name == "ffmpeg":
    with wave.open(sys.argv[-1], "wb") as out:
        out.setparams((1, 2, 16000, 0, "NONE", ""))
        out.writeframes(bytes(32000))
else:
    (here / "asked.json").write_text(json.dumps(sys.argv[1:]))
if (here / (name + ".hang")).exists():
    time.sleep(60)
if name == "tinyasr-cli":
    sys.stdout.write((here / "answer").read_text(encoding="utf-8"))
    sys.exit(int((here / "exit").read_text()))
"""

needs_scripts = pytest.mark.skipif(sys.platform == "win32", reason="the stand-ins are scripts with a first line")


def word(text, start, end, **extra):
    return {"text": text, "start": start, "end": end, **extra}


class Job:
    def __init__(self, folder: Path):
        self.folder = folder
        for name in ("ffmpeg", "tinyasr-cli"):
            tool = folder / name
            tool.write_text(TOOL.replace("{python}", sys.executable), encoding="utf-8")
            tool.chmod(0o755)
        (folder / "temp").mkdir()
        (folder / "audio.opus").write_bytes(b"x")
        self.markdown = folder / "out.md"
        self.captions = folder / "out.captions.json"
        self.answer(words=[word("سلام.", 0.2, 0.6)], language="fa", duration=1.0)

    def answer(self, code=0, **answer):
        answer = {"success": code == 0, "duration": 10.0, "words": [], "language": "fa", **answer}
        self.raw(json.dumps(answer, ensure_ascii=False), code)

    def raw(self, text, code=0):
        (self.folder / "answer").write_text(text, encoding="utf-8")
        (self.folder / "exit").write_text(str(code))

    def command(self, *extra, mode="transcribe", language="fa"):
        turns = self.folder / "turns.json"
        return ["--mode", mode, "--program", str(self.folder / "tinyasr-cli"), "--model-path", "model.tzf", "--model-id", "tinyasr-fa",
                "--detector-path", "vad.onnx", "--language-code", language, "--language-name", "Persian", "--temp-root", str(self.folder / "temp"),
                "--audio-path", str(self.folder / "audio.opus"), "--ffmpeg-path", str(self.folder / "ffmpeg"),
                "--output-markdown", str(self.markdown), "--output-captions", str(self.captions),
                *(["--speaker-turns-json", str(turns)] if turns.exists() else []), *extra]

    def turns(self, *segments, brief=()):
        rows = [[{"speaker": speaker, "start": start, "end": end} for speaker, start, end in part] for part in (segments, brief)]
        (self.folder / "turns.json").write_text(json.dumps({"speakerSegments": rows[0], "briefSpeakerSegments": rows[1], "modelRef": "m", "device": "cuda"}))


@pytest.fixture
def job(tmp_path, monkeypatch):
    if sys.platform == "win32":
        pytest.skip("the stand-ins are scripts with a first line")
    monkeypatch.setattr(tinyasr.signal, "signal", lambda *_args: None)
    return Job(tmp_path)


def run(job, capsys, **options):
    code = tinyasr.main(job.command(**options))
    out, err = capsys.readouterr()
    return (json.loads(out) if code == 0 else None), err


def test_the_text_and_the_captions_are_written_and_belong_together(job, capsys):
    result, err = run(job, capsys)
    markdown = job.markdown.read_text(encoding="utf-8")
    assert "**Language:** Persian\n**Transcribed with:** TinyASR\n" in markdown
    assert markdown.endswith("**[00:00 - 00:00]**  \nسلام.\n")
    captions = json.loads(job.captions.read_text(encoding="utf-8"))
    assert validate_captions_payload(captions, expected_transcript_hash=hash_transcript_text(markdown), require_non_empty=True) == (True, None)
    assert (captions["engine"], captions["timingPrecision"]) == ("tinyasr", "word")
    assert (result["engine"], result["modelId"], result["device"], result["text"]) == ("tinyasr", "tinyasr-fa", "cpu", "سلام.")
    assert "diarization" not in result
    asked = json.loads((job.folder / "asked.json").read_text())
    assert asked == [str(job.folder / "temp" / "sound.wav"), "model.tzf", "vad.onnx", "fa"]
    assert '"phase": "transcribing"' in err


def test_silence_is_a_result_without_captions(job, capsys):
    job.answer(words=[])
    result, _err = run(job, capsys)
    assert result["segments"] == [] and result["captionCues"] == []
    assert job.markdown.read_text(encoding="utf-8").endswith("## Transcript\n\nNo speech transcribed.\n")
    assert not job.captions.exists()


def test_a_joined_word_has_no_space_in_text_segments_and_captions(job, capsys):
    job.answer(words=[word("東京は", 0, 1.5), word("晴れ", 1.5, 2, join=True), word("です。", 2, 2.5, join=True), word("PH", 2.6, 3, join=True), word("test", 3, 3.4)])
    result, _err = run(job, capsys)
    assert [segment["text"] for segment in result["segments"]] == ["東京は晴れです。", "PH test"]
    assert "".join(cue["text"] for cue in result["captionCues"]) == "東京は晴れです。PH test"
    assert "東京は晴れです。\n" in job.markdown.read_text(encoding="utf-8")


def test_a_phrase_keeps_its_own_times_and_goes_to_who_speaks_most_of_it(job, capsys):
    job.answer(words=[word("ยาวมาก", 0.5, 12.5), word("ใช่", 13, 13.4)], duration=14.0)
    # B breaks in twice, longer than any single turn of A, but A speaks more in all.
    job.turns(("A", 0, 3), ("B", 3, 6.5), ("A", 6.5, 9.5), ("A", 10, 12.6), ("B", 12.9, 14))
    result, _err = run(job, capsys)
    assert [(s["speaker"], s["start"], s["end"], s["text"]) for s in result["segments"]] == [("Speaker 1", 0.5, 12.5, "ยาวมาก"), ("Speaker 2", 13, 13.4, "ใช่")]
    assert [(cue["speaker"], cue["startMs"], cue["endMs"]) for cue in result["captionCues"]] == [("Speaker 1", 500, 12500), ("Speaker 2", 13000, 13400)]
    assert result["captionTimingPrecision"] == "segment"
    assert "**[00:00 - 00:12]** **Speaker 1:**\nยาวมาก" in job.markdown.read_text(encoding="utf-8")
    assert (result["diarization"]["speakerCount"], result["diarization"]["segments"]) == (2, result["segments"])


def test_no_word_is_lost_or_doubled_when_speakers_are_given():
    turns = {"speakerSegments": [{"speaker": "A", "start": 0, "end": 2}, {"speaker": "B", "start": 1.5, "end": 4}],
             "briefSpeakerSegments": [{"speaker": "A", "start": 5, "end": 5.3}, {"speaker": "C", "start": 7, "end": 7.2}]}
    words = [word("no", 0.5, 1.6), word("no", 1.5, 2.2), word("edge", 4.2, 4.3), word("yes", 5.0, 5.3), word("far", 6, 6.2), word("cough", 7, 7.1), word("zero", 1, 1)]
    given = tinyasr.assign_speakers(words, turns)
    assert [(w["text"], w.get("speaker")) for w in given] == [("no", "A"), ("no", "B"), ("edge", "B"), ("yes", "A"), ("far", None), ("cough", None), ("zero", "A")]
    assert [{k: v for k, v in w.items() if k != "speaker"} for w in given] == words


@pytest.mark.parametrize(("answer", "code"), [
    ({"code": 3, "success": False, "error": "no sound"}, "TINYASR_PROCESS_FAILED"),
    (("audio", 3), "TINYASR_AUDIO_INVALID"), (("model", 4), "TINYASR_ARTIFACT_INVALID"),
    (("language", 5), "TINYASR_PROCESS_FAILED"), (("engine", 6), "TINYASR_PROCESS_FAILED"),
    ("not json", "TINYASR_PROCESS_FAILED"), ("", "TINYASR_PROCESS_FAILED"), ("[]", "TINYASR_PROCESS_FAILED"),
    ({"language": "ar"}, "TINYASR_INVALID_OUTPUT"), ({"duration": None}, "TINYASR_INVALID_OUTPUT"),
    ({"words": [word("a", 1, 99)]}, "TINYASR_INVALID_OUTPUT"), ({"words": [word("a", "x", 2)]}, "TINYASR_INVALID_OUTPUT"),
    ({"words": [{"start": 0, "end": 1}]}, "TINYASR_INVALID_OUTPUT"), ({"words": [word("a", 2, 3), word("b", 1, 2)]}, "TINYASR_INVALID_OUTPUT"),
])
def test_a_failure_has_its_code_and_writes_nothing(job, capsys, answer, code):
    if isinstance(answer, str):
        job.raw(answer)
    elif isinstance(answer, tuple):
        job.raw(json.dumps({"success": False, "code": answer[0], "error": "why"}), answer[1])
    else:
        job.answer(**answer)
    result, err = run(job, capsys)
    assert result is None
    assert re.search(rf"^ERROR: {code}: ", err, re.MULTILINE), err
    assert not job.markdown.exists() and not job.captions.exists()


def test_a_sound_that_ffmpeg_cannot_read_is_named(job, capsys):
    (job.folder / "ffmpeg").write_text(f"#!{sys.executable}\nraise SystemExit('Invalid data')\n")
    _result, err = run(job, capsys)
    assert "ERROR: TINYASR_AUDIO_INVALID: " in err
    assert not (job.folder / "asked.json").exists()


def test_the_check_loads_the_model_with_silence(job, capsys):
    job.answer()
    result, _err = run(job, capsys, mode="validate")
    assert result == {"ok": True, "engine": "tinyasr", "modelId": "tinyasr-fa"}
    assert not (job.folder / "ffmpeg.pid").exists()
    job.raw(json.dumps({"success": False, "code": "model", "error": "x"}), 4)
    assert "ERROR: TINYASR_ARTIFACT_INVALID" in run(job, capsys, mode="validate")[1]


@needs_scripts
@pytest.mark.parametrize("step", ["ffmpeg", "tinyasr-cli"])
def test_a_cancel_stops_the_program_at_once_and_leaves_no_transcript(tmp_path, step):
    job = Job(tmp_path)
    (tmp_path / f"{step}.hang").touch()
    child = subprocess.Popen([sys.executable, "-m", "transcription.tinyasr_transcriber", *job.command()], cwd=BACKEND, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    pid_file = tmp_path / f"{step}.pid"
    limit = time.monotonic() + 30
    while not (pid_file.exists() and pid_file.read_text()):
        assert time.monotonic() < limit and child.poll() is None
        time.sleep(0.01)
    asked = time.monotonic()
    child.send_signal(signal.SIGTERM)
    _out, err = child.communicate(timeout=30)
    assert time.monotonic() - asked < 5
    assert child.returncode == 128 + signal.SIGTERM, err
    with pytest.raises(ProcessLookupError):
        os.kill(int(pid_file.read_text()), 0)
    assert not job.markdown.exists() and not job.captions.exists()


def test_nothing_of_onnxruntime_is_loaded():
    code = "import sys; import transcription.tinyasr_transcriber; print([m for m in sys.modules if m.split('.')[0] in ('onnxruntime', 'numpy', 'torch')])"
    assert subprocess.run([sys.executable, "-c", code], cwd=BACKEND, capture_output=True, text=True, check=True).stdout.strip() == "[]"
