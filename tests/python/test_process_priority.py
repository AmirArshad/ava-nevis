"""Tests for batch AI child process priority lowering."""

from __future__ import annotations

import os
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

import pytest

from common.process_priority import lower_process_priority


class ProcessPriorityTests(unittest.TestCase):
    def test_lower_process_priority_posix_calls_nice(self):
        if sys.platform == "win32":
            self.skipTest("POSIX nice path")
        with mock.patch("common.process_priority.os.nice") as nice:
            nice.return_value = 5
            self.assertTrue(lower_process_priority())
            nice.assert_called_once_with(5)

    def test_lower_process_priority_windows_sets_below_normal(self):
        if sys.platform != "win32":
            self.skipTest("Windows SetPriorityClass path")
        with mock.patch("ctypes.windll.kernel32.GetCurrentProcess", return_value=1):
            with mock.patch("ctypes.windll.kernel32.SetPriorityClass", return_value=1) as set_priority:
                self.assertTrue(lower_process_priority())
                set_priority.assert_called_once()
                self.assertEqual(set_priority.call_args[0][1], 0x00004000)

    def test_lower_process_priority_swallows_errors(self):
        with mock.patch("common.process_priority.sys.platform", "linux"):
            with mock.patch(
                "common.process_priority.os.nice",
                side_effect=PermissionError("denied"),
                create=True,
            ):
                self.assertFalse(lower_process_priority())


BACKEND = Path(__file__).resolve().parents[2] / "backend"

OWN_PRIORITY = """
import os, sys
if sys.platform == "win32":
    import ctypes
    api = ctypes.WinDLL("kernel32")
    api.GetCurrentProcess.restype = ctypes.c_void_p
    api.GetPriorityClass.argtypes = [ctypes.c_void_p]
    print(api.GetPriorityClass(api.GetCurrentProcess()))
else:
    print(os.getpriority(os.PRIO_PROCESS, 0))
"""


def _lowered() -> int:
    """What a process has after it lowered the priority it got from this one."""
    return 0x00004000 if sys.platform == "win32" else min(19, os.getpriority(os.PRIO_PROCESS, 0) + 5)


def test_a_program_that_a_lowered_process_starts_is_lowered_too():
    code = (
        "import subprocess, sys; from common.process_priority import lower_process_priority; "
        "assert lower_process_priority(); "
        "print(subprocess.run([sys.executable, '-c', sys.argv[1]], capture_output=True, text=True, check=True).stdout)"
    )
    done = subprocess.run([sys.executable, "-c", code, OWN_PRIORITY], cwd=BACKEND, capture_output=True, text=True, check=True)
    assert int(done.stdout) == _lowered()


@pytest.mark.skipif(sys.platform == "win32", reason="the stand-in is a script with a first line")
@pytest.mark.parametrize("engine", ["parakeet", "tinyasr", "qwen3-asr", "language check"])
def test_every_engine_runs_its_programs_with_lower_priority(tmp_path, engine):
    # Stands in for FFmpeg, CrispASR and the TinyASR program: notes its priority and fails.
    tool = tmp_path / "tool"
    seen = tmp_path / "seen"
    tool.write_text(
        f"#!{sys.executable}\nimport os, sys\n"
        f"open({str(seen)!r}, 'a').write(str(os.getpriority(os.PRIO_PROCESS, 0)) + '\\n')\nsys.exit(3)\n",
        encoding="utf-8",
    )
    tool.chmod(0o755)
    audio, model = tmp_path / "audio.opus", tmp_path / "model.gguf"
    audio.write_bytes(b"x")
    model.write_bytes(b"GGUF")
    command = {
        "parakeet": [
            "transcription.parakeet_bootstrap", "--runtime", str(tmp_path), "--backend", str(BACKEND),
            "--run-module", "transcription.parakeet_transcriber", "--module-args",
            "--file", audio, "--output", tmp_path / "out.md", "--model-dir", tmp_path, "--adapter-id", "onnx-linux-cpu",
            "--artifact-revision", "r", "--runtime-lock-id", "l", "--ffmpeg", tool, "--ffprobe", tool,
        ],
        "tinyasr": [
            "transcription.tinyasr_transcriber", "--mode", "validate", "--program", tool, "--model-path", model,
            "--model-id", "tinyasr-fa", "--detector-path", model, "--language-code", "fa", "--language-name", "Persian",
            "--temp-root", tmp_path / "temp", "--ffmpeg-path", tool,
        ],
        "qwen3-asr": [
            "transcription.qwen3_asr_bootstrap", "--mode", "validate", "--runtime-bin", tool, "--model-path", model,
            "--ffmpeg-path", tool, "--temp-root", tmp_path / "temp",
        ],
        "language check": [
            "transcription.language_check", "--audio-path", audio, "--ffmpeg-path", tool, "--program", tool,
            "--language-path", model, "--speech-path", model, "--temp-root", tmp_path / "temp",
        ],
    }[engine]
    (tmp_path / "temp").mkdir()
    done = subprocess.run([sys.executable, "-m", *map(str, command)], cwd=BACKEND, capture_output=True, text=True, timeout=60)
    assert seen.exists(), done.stderr
    assert {int(line) for line in seen.read_text().split()} == {_lowered()}
    assert done.stdout == ""


if __name__ == "__main__":
    unittest.main()
