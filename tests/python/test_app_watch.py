"""A model job ends with the app. The app itself and a killed app are in tests/js/model-jobs.test.js."""

from __future__ import annotations

import os
import subprocess
import sys
import uuid
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[2] / "backend"
LIMIT = 30

# Every program that the app marks as a model job.
MODEL_PROGRAMS = [
    "transcription.parakeet_bootstrap",
    "transcription.qwen3_asr_bootstrap",
    "diarization.diarization_pipeline",
    "diarization.guided_transcription",
    "summaries.summary_runner",
    "history_qa.qa_runner",
    "history_qa.search_words",
]


def _python(*args: str, app_pid: int | None = None, **kwargs):
    mark = [] if app_pid is None else ["-X", f"avanevis_job={uuid.uuid4()}:{app_pid}"]
    return subprocess.run(
        [sys.executable, *mark, *args], cwd=BACKEND, env={**os.environ, "PYTHONPATH": str(BACKEND)},
        capture_output=True, text=True, timeout=LIMIT, check=False, start_new_session=os.name != "nt", **kwargs)


def _ended_pid() -> int:
    proc = subprocess.Popen([sys.executable, "-c", ""])
    proc.wait()
    return proc.pid


@pytest.mark.parametrize("program", MODEL_PROGRAMS)
def test_every_model_program_starts_with_the_watch(program):
    code = (
        "import runpy, sys, common.app_watch as watch\n"
        "def called(): print('watched'); raise SystemExit(0)\n"
        "watch.end_with_app = called\n"
        f"sys.argv = ['x']; runpy.run_module({program!r}, run_name='__main__')"
    )
    assert _python("-c", code).stdout.strip() == "watched"


STAY = "from common.app_watch import end_with_app; end_with_app(); print('on', flush=True); import time; time.sleep({})"


def test_a_job_whose_app_is_already_gone_ends():
    result = _python("-c", STAY.format(LIMIT * 2), app_pid=_ended_pid())
    assert result.returncode != 0


@pytest.mark.parametrize("app_pid", [None, os.getpid()], ids=["started by hand", "app still there"])
def test_a_job_goes_on_while_its_app_is_there(app_pid):
    # Longer than one look at the app.
    result = _python("-c", STAY.format(1.5) + "; print('done')", app_pid=app_pid)
    assert (result.returncode, result.stdout.split()) == (0, ["on", "done"])


def test_a_job_started_through_another_program_watches_the_app_too():
    inner = STAY.format(1.5) + "; print('done')"
    outer = (
        "import subprocess, sys; raise SystemExit(subprocess.call("
        f"[sys.executable, '-X', 'avanevis_job=x:{os.getpid()}', '-c', {inner!r}]))"
    )
    assert _python("-c", outer).stdout.split() == ["on", "done"]
