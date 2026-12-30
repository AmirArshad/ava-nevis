"""A cancel of a Qwen3-ASR job: at every step, and with real child programs."""

from __future__ import annotations

import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import threading
import wave
from pathlib import Path

import pytest

from backend.transcription import qwen3_asr_bootstrap as bootstrap
from backend.transcription import qwen3_asr_chunking as chunking
from backend.transcription import qwen3_asr_transcriber as transcriber_mod
from backend.transcription.qwen3_asr_transcriber import Qwen3AsrCancelledError, Qwen3AsrTranscriber

BACKEND = Path(__file__).resolve().parents[2] / "backend"
# A hang is a failure. Nothing here waits this long when the code is right.
LIMIT = 30

# Stands in for FFmpeg and CrispASR: does its work, or reports to the test and stays until it is stopped.
TOOL = """
import json, os, socket, sys, wave
name, args = sys.argv[1], sys.argv[2:]
stage = name if name == "crispasr" else ("silence" if "null" in args else "decode" if "wav" in args else "probe")
if stage == "decode":
    with wave.open(args[-1], "wb") as out:
        out.setparams((1, 2, 16000, 0, "NONE", ""))
        out.writeframes(bytes(3200))
if stage == os.environ["HANG_IN"]:
    held = open(args[-1], "ab") if stage == "decode" else None
    with socket.create_connection(("127.0.0.1", int(os.environ["TEST_PORT"]))) as link:
        link.sendall(stage.encode())
        link.recv(1)
if stage == "crispasr":
    with open(args[args.index("-of") + 1] + ".json", "w") as out:
        json.dump({"text": "hello"}, out)
if stage == "probe":
    print("Duration: 00:01:00.00", file=sys.stderr)
"""

# Runs the real command line with the stand-ins. A byte from the test raises the signal the app sends on macOS and Linux.
DRIVER = """
import os, signal, socket, subprocess, sys, threading
sys.path.insert(0, os.environ["BACKEND_DIR"])
real = subprocess.Popen
class Popen(real):
    def __init__(self, cmd, **kwargs):
        name = os.path.basename(cmd[0])
        if name in ("ffmpeg", "crispasr"):
            cmd = [sys.executable, os.environ["TOOL"], name, *cmd[1:]]
        super().__init__(cmd, **kwargs)
subprocess.Popen = Popen
link = socket.create_connection(("127.0.0.1", int(os.environ["TEST_PORT"])))
def cancel():
    if link.recv(1):
        signal.raise_signal(signal.SIGTERM)
threading.Thread(target=cancel, daemon=True).start()
import runpy
sys.argv = ["qwen3_asr_bootstrap", *sys.argv[1:]]
runpy.run_module("transcription.qwen3_asr_bootstrap", run_name="__main__")
"""


def _write_wav(path: Path, seconds: float) -> Path:
    with wave.open(str(path), "wb") as out:
        out.setparams((1, 2, 16000, 0, "NONE", ""))
        out.writeframes(bytes(int(seconds * 32000)))
    return path


def _files(tmp_path: Path) -> dict:
    for name, content in (("ffmpeg", b"x"), ("crispasr", b"x"), ("model.gguf", b"GGUF")):
        (tmp_path / name).write_bytes(content)
    return {
        "runtime_bin": str(tmp_path / "crispasr"),
        "model_path": str(tmp_path / "model.gguf"),
        "ffmpeg_path": str(tmp_path / "ffmpeg"),
        "temp_root": str(tmp_path / "temp"),
    }


def _start_and_hang(tmp_path: Path, stage: str):
    """Start a job and return it once its child program is at work in ``stage``."""
    files = _files(tmp_path)
    # Only a file that is no WAV needs FFmpeg to find its length.
    audio = tmp_path / "audio.wav"
    if stage == "probe":
        audio.write_bytes(b"not a wav file")
    else:
        _write_wav(audio, 40)
    (tmp_path / "tool.py").write_text(TOOL, encoding="utf-8")
    (tmp_path / "driver.py").write_text(DRIVER, encoding="utf-8")
    with socket.create_server(("127.0.0.1", 0)) as server:
        server.settimeout(LIMIT)
        job = subprocess.Popen(
            [
                sys.executable, str(tmp_path / "driver.py"),
                "--runtime-bin", files["runtime_bin"], "--model-path", files["model_path"],
                "--ffmpeg-path", files["ffmpeg_path"], "--temp-root", files["temp_root"],
                "--audio-path", str(audio), "--output-markdown", str(tmp_path / "out.md"),
            ],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            env={
                **os.environ, "BACKEND_DIR": str(BACKEND), "TOOL": str(tmp_path / "tool.py"),
                "HANG_IN": stage, "TEST_PORT": str(server.getsockname()[1]),
            },
        )
        try:
            control, _address = server.accept()
            tool, _address = server.accept()
        except BaseException:
            job.kill()
            print(job.communicate()[1])
            raise
    tool.settimeout(LIMIT)
    assert tool.recv(64).decode() == stage
    return job, tool, control


def _wait_until_gone(tool: socket.socket) -> None:
    """The connection of a program ends when the program does."""
    try:
        assert tool.recv(1) == b""
    except ConnectionResetError:
        pass
    finally:
        tool.close()


@pytest.mark.parametrize("stage", ["probe", "silence", "decode", "crispasr"])
def test_cancel_stops_the_real_child_and_leaves_nothing(tmp_path, stage):
    job, tool, control = _start_and_hang(tmp_path, stage)
    try:
        control.send(b"x")
        stdout, stderr = job.communicate(timeout=LIMIT)
        _wait_until_gone(tool)
    finally:
        tool.close()
        control.close()
        job.kill()
    assert (job.returncode, stdout) == (128 + signal.SIGTERM, ""), stderr
    assert "ERROR: Transcription cancelled." in stderr
    assert not (tmp_path / "out.md").exists()
    temp_root = tmp_path / "temp"
    assert not temp_root.exists() or list(temp_root.iterdir()) == []


@pytest.mark.skipif(sys.platform != "win32", reason="POSIX stops the whole process group")
def test_forced_end_of_the_job_takes_its_child_along_on_windows(tmp_path):
    # taskkill /T lists the tree first, so it can miss a child that starts at that moment.
    job, tool, control = _start_and_hang(tmp_path, "crispasr")
    try:
        job.kill()
        job.communicate(timeout=LIMIT)
        _wait_until_gone(tool)
    finally:
        tool.close()
        control.close()


class _FakeProgram:
    """FFmpeg and CrispASR in one: ends at once, unless it is stopped first."""

    running: list = []

    def __init__(self, cmd, **_kwargs):
        self.cmd = self.args = cmd
        self.returncode = None
        self.running.append(self)

    def poll(self):
        return self.returncode

    def _end(self, code):
        if self.returncode is None:
            self.returncode = code
            self.running.remove(self)

    def terminate(self):
        self._end(-15)

    kill = terminate

    def wait(self, timeout=None):
        return self.returncode

    def communicate(self, input=None, timeout=None):
        if self.returncode is None:
            if "-of" in self.cmd:
                Path(self.cmd[self.cmd.index("-of") + 1] + ".json").write_text(json.dumps({"text": "hello"}))
            elif "null" not in self.cmd:
                _write_wav(Path(self.cmd[-1]), 0.1)
            self._end(0)
        return "", ""

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        self.communicate()


def _run_with_cancel_at(step: int, files: dict, audio: Path, out: Path):
    """Run a job and cancel it, as a signal does, before the given line of its own code."""
    outcome: dict = {}
    watched = {transcriber_mod.__file__, chunking.__file__}
    skipped = {"cancel", "unload_model", "_check_cancelled"}

    def run() -> None:
        job = Qwen3AsrTranscriber(**files)
        seen = 0

        def trace(frame, event, _arg):
            nonlocal seen
            code = frame.f_code
            if code.co_filename not in watched or code.co_name in skipped:
                return None
            if event == "line":
                seen += 1
                if seen == step:
                    outcome["at"] = f"{code.co_name}:{frame.f_lineno}"
                    job.cancel()
            return trace

        sys.settrace(trace)
        try:
            outcome["result"] = job.transcribe_file(
                str(audio), output_path=str(out), captions_output_path=str(out.with_suffix(".json")),
                progress_callback=lambda *_args: None,
            )
        except BaseException as error:  # noqa: BLE001 - the test looks at it
            outcome["error"] = error
        finally:
            sys.settrace(None)

    worker = threading.Thread(target=run, daemon=True)
    worker.start()
    worker.join(LIMIT)
    assert not worker.is_alive(), f"hangs after a cancel at {outcome.get('at')}"
    return outcome


def test_cancel_before_any_line_ends_as_a_cancel_or_with_the_saved_transcript(tmp_path, monkeypatch):
    files = _files(tmp_path)
    audio = _write_wav(tmp_path / "audio.wav", 32)
    monkeypatch.setattr(subprocess, "Popen", _FakeProgram)
    monkeypatch.setattr(_FakeProgram, "running", [])
    out = tmp_path / "out.md"
    temp_root = Path(files["temp_root"])
    step = cancelled = saved = 0
    while True:
        step += 1
        outcome = _run_with_cancel_at(step, files, audio, out)
        where = outcome.get("at")
        assert _FakeProgram.running == [], where
        assert not temp_root.exists() or list(temp_root.iterdir()) == [], where
        if where is None:
            break
        if "error" in outcome:
            assert isinstance(outcome["error"], Qwen3AsrCancelledError), (where, outcome["error"])
            assert not out.exists(), where
            cancelled += 1
        else:
            assert out.is_file() and out.with_suffix(".json").is_file(), where
            saved += 1
            out.unlink()
            out.with_suffix(".json").unlink()
    assert "error" not in outcome
    assert cancelled > 50 and saved > 0


def test_cancel_in_the_last_progress_message_writes_no_transcript(tmp_path, monkeypatch):
    files = _files(tmp_path)
    monkeypatch.setattr(subprocess, "Popen", _FakeProgram)
    job = Qwen3AsrTranscriber(**files)
    with pytest.raises(Qwen3AsrCancelledError):
        job.transcribe_file(
            str(_write_wav(tmp_path / "audio.wav", 5)), output_path=str(tmp_path / "out.md"),
            progress_callback=lambda done, total, _percent: done == total and job.cancel(),
        )
    assert not (tmp_path / "out.md").exists()


def test_signal_before_the_job_exists_is_not_lost(tmp_path, monkeypatch, capsys):
    files = _files(tmp_path)
    started = []
    monkeypatch.setattr(subprocess, "Popen", lambda cmd, **_kwargs: started.append(cmd))
    monkeypatch.setattr(
        bootstrap, "_load_context_terms", lambda *_args: signal.raise_signal(signal.SIGTERM) or "")
    code = bootstrap.main([
        "--runtime-bin", files["runtime_bin"], "--model-path", files["model_path"],
        "--ffmpeg-path", files["ffmpeg_path"], "--temp-root", files["temp_root"],
        "--audio-path", str(_write_wav(tmp_path / "audio.wav", 5)), "--output-markdown", str(tmp_path / "out.md"),
    ])
    assert (code, started, capsys.readouterr().out) == (128 + signal.SIGTERM, [], "")
    assert not (tmp_path / "out.md").exists()


def test_signal_after_the_transcript_is_saved_keeps_it(tmp_path, monkeypatch, capsys):
    files = _files(tmp_path)
    monkeypatch.setattr(subprocess, "Popen", _FakeProgram)
    write = transcriber_mod.write_text_atomic

    def write_then_signal(*args):
        write(*args)
        signal.raise_signal(signal.SIGTERM)

    monkeypatch.setattr(transcriber_mod, "write_text_atomic", write_then_signal)
    out = tmp_path / "out.md"
    code = bootstrap.main([
        "--runtime-bin", files["runtime_bin"], "--model-path", files["model_path"],
        "--ffmpeg-path", files["ffmpeg_path"], "--temp-root", files["temp_root"],
        "--audio-path", str(_write_wav(tmp_path / "audio.wav", 5)), "--output-markdown", str(out),
    ])
    assert code == 0
    assert json.loads(capsys.readouterr().out)["text"] == "hello"
    assert "hello" in out.read_text(encoding="utf-8")


def test_clean_up_that_failed_is_tried_again(tmp_path, monkeypatch):
    job_dir, root = chunking.create_jailed_temp_dir(temp_root=tmp_path / "temp")
    plan = chunking.AudioChunkPlan(
        source_path=tmp_path / "audio.wav", ffmpeg_path="ffmpeg", windows=[], temp_dir=job_dir,
        temp_root=root, duration_sec=0.0,
    )
    remove = shutil.rmtree
    monkeypatch.setattr(chunking.shutil, "rmtree", lambda *_args, **_kwargs: None)
    monkeypatch.setattr("time.sleep", lambda _seconds: None)
    assert plan.cleanup() is False
    # A file that a scanner holds for a moment does not keep the folder.
    calls = []
    monkeypatch.setattr(
        chunking.shutil, "rmtree",
        lambda *args, **kwargs: calls.append(1) or (len(calls) > 1 and remove(*args, **kwargs)))
    assert plan.cleanup() is True
    assert not job_dir.exists()
