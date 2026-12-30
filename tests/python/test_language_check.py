"""The check of the spoken language: what it gives the program, and what it answers."""

from __future__ import annotations

import json
import subprocess
import wave

import pytest

from transcription import language_check


@pytest.fixture
def run(tmp_path, monkeypatch, capsys):
    """Run the module with a stand-in for tinyasr-cli and the real FFmpeg."""
    recording = tmp_path / "talk.wav"
    with wave.open(str(recording), "wb") as out:
        out.setparams((2, 2, 48000, 0, "NONE", ""))
        out.writeframes(b"\x40\x00\x40\x00" * 48000)
    temp = tmp_path / "job"
    temp.mkdir()
    real = language_check.run_program
    calls = []

    def run_program(cmd, **options):
        if cmd[0] != "tinyasr-cli":
            return real(cmd, **options)
        with wave.open(cmd[2], "rb") as sound:
            calls.append((cmd, sound.getparams()[:4], sound.readframes(sound.getnframes())))
        return run.answer

    monkeypatch.setattr(language_check, "run_program", run_program)

    def run(answer, code=0):
        run.answer = subprocess.CompletedProcess([], code, json.dumps(answer) if isinstance(answer, dict) else answer, "")
        ended = language_check.main([
            "--audio-path", str(recording), "--ffmpeg-path", "ffmpeg", "--program", "tinyasr-cli", "--language-path", "lid", "--speech-path", "vad",
            "--temp-root", str(temp)])
        return ended, capsys.readouterr()

    run.calls = calls
    run.temp = temp
    return run


def test_the_program_hears_the_sound_as_it_was_recorded(run):
    code, printed = run({"success": True, "duration": 1.0, "speech": 0.75, "languages": [{"language": "tl", "certainty": 0.9}, {"language": "id", "certainty": 0.1}]})
    assert code == 0
    assert json.loads(printed.out) == {"language": "tl", "certainty": 0.9, "speechSeconds": 0.75}
    (cmd, params, frames), = run.calls
    assert cmd == ["tinyasr-cli", "detect", str(run.temp / "language.wav"), "lid", "vad"]
    assert params == (1, 2, 16000, 16000)
    # Quiet sound is not raised here, unlike the sound for the engines.
    middle = memoryview(frames).cast("h")[4000:12000]
    assert max(middle) <= 0x42


def test_nothing_heard_is_an_answer_without_a_language(run):
    code, printed = run({"success": True, "duration": 1.0, "speech": 0.0, "languages": []})
    assert (code, json.loads(printed.out)) == (0, {"language": None, "certainty": None, "speechSeconds": 0.0})


@pytest.mark.parametrize(("answer", "code"), [("", 0), ("no json", 0), ({"success": False, "error": "x"}, 4), ({"success": True}, 0)])
def test_a_program_that_fails_gives_no_answer(run, answer, code):
    ended, printed = run(answer, code)
    assert (ended, printed.out) == (1, "")
    assert printed.err.startswith("ERROR: ")
