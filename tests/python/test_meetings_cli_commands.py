"""Every command of the meeting command line: what it asks the manager, what it prints, how it exits.

The app reads stdout as JSON and stderr as an error code, so both are compared as whole texts.
"""

from __future__ import annotations

import errno
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from backend.meetings import cli

ROOT = Path(__file__).resolve().parents[2]
UNSET = object()
RECORD = {"id": "m1", "title": "Besprechung über Öl", "tags": ["a"]}
RECORD_TEXT = json.dumps(RECORD, indent=2) + "\n"
NOT_FOUND = "Meeting not found: m1\n"


class _Manager:
    """Notes each call and answers with whatever the test asked for."""

    calls: list = []
    answer = RECORD

    def __init__(self, recordings_dir):
        self.calls.append(("created", recordings_dir))

    def __getattr__(self, name):
        def call(*args, **kwargs):
            self.calls.append((name, args, kwargs))
            if isinstance(self.answer, BaseException):
                raise self.answer
            return self.answer

        return call


@pytest.fixture
def run(monkeypatch, capsys):
    def command(*argv, answer=RECORD):
        manager = type("Manager", (_Manager,), {"calls": [], "answer": answer})
        monkeypatch.setattr(sys, "argv", ["meeting_manager", *argv])
        try:
            cli.main(manager, UNSET)
            code = 0
        except SystemExit as stop:
            code = stop.code
        captured = capsys.readouterr()
        return code, captured.out, captured.err, manager.calls

    return command


STAGE = ("stage-transcription-request", "m1", "--request-json", '{"engine": "x"}')
FAIL = ("fail-transcription-attempt", "m1", "--attempt-id", "a1", "--error", "E")
COMMIT = (
    "commit-transcription-attempt", "m1", "--attempt-id", "a1", "--candidate", "c.md", "--result-json", '{"r": 1}',
    "--cancel-generation", "2", "--delete-generation", "3",
)
ADD = ("add", "--audio", "a.opus", "--transcript", "a.md", "--duration", "1.5")
UPDATE_DEFAULTS = {
    "title": None, "tag": UNSET, "speaker_names": UNSET, "expected_source_transcript_hash": None,
    "expected_transcription_attempt_id": None, "language_doubt": UNSET,
}
TRANSCRIPTION_DEFAULTS = {
    "status": None, "error": None, "clear_error": False, "language": None, "model": None, "duration": None,
    "device": None, "compute_type": None,
}
ADD_DEFAULTS = {
    "audio_path": "a.opus", "transcript_path": "a.md", "duration": 1.5, "language": "en", "model": "base",
    "title": None, "tag": None, "transcription_status": "completed", "transcription_error": None,
    "transcription_device": None, "transcription_compute_type": None, "transcription_request": None,
    "duration_measured": False,
}

CALLS = {
    "list": (("list",), "list_meetings", (), {}),
    "scan": (("scan",), "scan_and_sync_recordings", (), {}),
    "get": (("get", "m1"), "get_meeting", ("m1",), {"with_replacement": False}),
    "get with replacement": (("get", "m1", "--with-replacement"), "get_meeting", ("m1",), {"with_replacement": True}),
    "update nothing": (("update", "m1"), "update_meeting", ("m1",), UPDATE_DEFAULTS),
    "update everything": (
        ("update", "m1", "--title", "", "--tag", "", "--speaker-names-json", '{"S": null}',
         "--expected-source-transcript-hash", "h", "--expected-transcription-attempt-id", "a1"),
        "update_meeting", ("m1",),
        {"title": "", "tag": "", "speaker_names": {"S": None}, "expected_source_transcript_hash": "h",
         "expected_transcription_attempt_id": "a1", "language_doubt": UNSET},
    ),
    "a doubt about the language": (
        ("update", "m1", "--language-doubt=yes", "--expected-transcription-attempt-id=a1"), "update_meeting", ("m1",),
        {**UPDATE_DEFAULTS, "expected_transcription_attempt_id": "a1", "language_doubt": True},
    ),
    "a closed doubt": (
        ("update", "m1", "--language-doubt=no", "--expected-transcription-attempt-id=a1"), "update_meeting", ("m1",),
        {**UPDATE_DEFAULTS, "expected_transcription_attempt_id": "a1", "language_doubt": False},
    ),
    "clear wins over a tag": (
        ("update", "m1", "--tag", "interview", "--clear-tag"), "update_meeting", ("m1",),
        {**UPDATE_DEFAULTS, "tag": None},
    ),
    "exclude": (("exclude-incomplete-transcription", "m1"), "exclude_incomplete_transcription", ("m1",), {}),
    "stage": (
        STAGE, "stage_transcription_request", ("m1", {"engine": "x"}),
        {"cancel_generation": 0, "delete_generation": 0},
    ),
    "stage with generations": (
        (*STAGE, "--cancel-generation", "4", "--delete-generation", "5"), "stage_transcription_request",
        ("m1", {"engine": "x"}), {"cancel_generation": 4, "delete_generation": 5},
    ),
    "fail": (FAIL, "fail_transcription_attempt", ("m1", "a1", "E"), {}),
    "commit": (
        COMMIT, "commit_transcription_attempt", ("m1",),
        {"attempt_id": "a1", "candidate_path": "c.md", "result": {"r": 1}, "cancel_generation": 2,
         "delete_generation": 3, "captions_candidate_path": None, "replacement_stamp": None},
    ),
    "commit with captions": (
        (*COMMIT, "--captions-candidate", "c.json", "--replacement-stamp", "s"), "commit_transcription_attempt", ("m1",),
        {"attempt_id": "a1", "candidate_path": "c.md", "result": {"r": 1}, "cancel_generation": 2,
         "delete_generation": 3, "captions_candidate_path": "c.json", "replacement_stamp": "s"},
    ),
    "update transcription nothing": (
        ("update-transcription", "m1"), "update_transcription", ("m1",), TRANSCRIPTION_DEFAULTS,
    ),
    "update transcription everything": (
        ("update-transcription", "m1", "--status", "failed", "--error", "E", "--clear-error", "--language", "de",
         "--model", "small", "--duration", "2", "--device", "metal", "--compute-type", "int8"),
        "update_transcription", ("m1",),
        {"status": "failed", "error": "E", "clear_error": True, "language": "de", "model": "small",
         "duration": 2.0, "device": "metal", "compute_type": "int8"},
    ),
    "update ai nothing": (
        ("update-ai", "m1"), "update_meeting_ai", ("m1",), {"diarization": UNSET, "summary": UNSET},
    ),
    "update ai both": (
        ("update-ai", "m1", "--diarization-json", '{"d": 1}', "--summary-json", '{"s": 2}'),
        "update_meeting_ai", ("m1",), {"diarization": {"d": 1}, "summary": {"s": 2}},
    ),
    "clear wins over new ai data": (
        ("update-ai", "m1", "--diarization-json", "broken", "--clear-diarization", "--clear-summary"),
        "update_meeting_ai", ("m1",), {"diarization": None, "summary": None},
    ),
    "add": (ADD, "add_meeting", (), ADD_DEFAULTS),
    "add with an empty request": ((*ADD, "--request-json", ""), "add_meeting", (), ADD_DEFAULTS),
    "add everything": (
        (*ADD, "--language", "de", "--model", "small", "--title", "T", "--tag", "interview",
         "--transcription-status", "pending", "--transcription-error", "E", "--transcription-device", "cpu",
         "--transcription-compute-type", "int8", "--request-json", '{"engine": "x"}', "--duration-measured"),
        "add_meeting", (),
        {**ADD_DEFAULTS, "language": "de", "model": "small", "title": "T", "tag": "interview",
         "transcription_status": "pending", "transcription_error": "E", "transcription_device": "cpu",
         "transcription_compute_type": "int8", "transcription_request": {"engine": "x"},
         "duration_measured": True},
    ),
}


@pytest.mark.parametrize("name", CALLS)
def test_a_command_makes_one_call_and_prints_the_answer(run, name):
    argv, method, args, kwargs = CALLS[name]
    code, out, err, calls = run("--recordings-dir", "folder", *argv)
    assert calls == [("created", "folder"), (method, args, kwargs)]
    assert (code, out, err) == (0, RECORD_TEXT, "")


def test_delete_prints_what_is_left(run):
    outcome = {"deleted": True, "token": "a1b2c3d4e5f6"}
    code, out, err, calls = run("delete", "m1", answer=outcome)
    assert (code, json.loads(out), err) == (0, outcome, "")
    assert calls == [("created", "recordings"), ("delete_recording", ("m1",), {})]
    assert run("delete", "m1", answer=None)[:3] == (1, "", NOT_FOUND)


@pytest.mark.parametrize("name", [
    "get", "update nothing", "exclude", "stage", "fail", "commit", "update transcription nothing",
    "update ai nothing",
])
@pytest.mark.parametrize("answer", [None, {}])
def test_an_unknown_recording_is_an_error(run, name, answer):
    assert run(*CALLS[name][0], answer=answer)[:3] == (1, "", NOT_FOUND)


@pytest.mark.parametrize(("name", "answer", "out"), [
    ("list", [], "[]\n"), ("scan", {}, "{}\n"), ("add", None, "null\n"),
])
def test_an_empty_answer_is_printed_where_nothing_can_be_missing(run, name, answer, out):
    assert run(*CALLS[name][0], answer=answer)[:3] == (0, out, "")


def _coded(code):
    return cli.meeting_norm.TranscriptionMetadataError(code)


# --- errors that become one line on stderr ----------------------------------------------------------


@pytest.mark.parametrize(("argv", "answer", "line"), [
    (("update", "m1"), ValueError("INVALID_TAG"), "INVALID_TAG"),
    (STAGE, _coded("STALE"), "STALE"),
    (FAIL, _coded("STALE"), "STALE"),
    (COMMIT, _coded("STALE"), "STALE"),
    (ADD, _coded("BAD_REQUEST"), "BAD_REQUEST"),
    (ADD, ValueError("Unknown tag"), "Unknown tag"),
    (ADD, OSError(errno.ENOSPC, "full"), "MEETING_STORAGE_FULL"),
    (ADD, OSError(errno.EDQUOT, "quota"), "MEETING_STORAGE_FULL"),
], ids=["update", "stage", "fail", "commit", "add code", "add text", "disk full", "quota reached"])
def test_a_refusal_is_one_line_and_exit_code_one(run, argv, answer, line):
    code, out, err, calls = run(*argv, answer=answer)
    assert (code, out, err) == (1, "", f"{line}\n")
    assert len(calls) == 2


@pytest.mark.parametrize(("argv", "line"), [
    (("stage-transcription-request", "m1", "--request-json", "{"), "INVALID_TRANSCRIPTION_REQUEST"),
    ((*COMMIT, "--result-json", "{"), "INVALID_TRANSCRIPTION_RESULT"),
    ((*ADD, "--request-json", "{"), "INVALID_TRANSCRIPTION_REQUEST"),
    (("update", "m1", "--speaker-names-json", "{"),
     "Expecting property name enclosed in double quotes: line 1 column 2 (char 1)"),
], ids=["stage", "commit", "add", "speaker names"])
def test_broken_json_never_reaches_the_manager(run, argv, line):
    code, out, err, calls = run(*argv)
    assert (code, out, calls) == (1, "", [("created", "recordings")])
    assert err == f"{line}\n"


@pytest.mark.parametrize(("argv", "answer"), [
    (("list",), RuntimeError("x")),
    (("scan",), RuntimeError("x")),
    (("get", "m1"), ValueError("x")),
    (("delete", "m1"), ValueError("x")),
    (("update", "m1"), OSError(errno.ENOSPC, "x")),
    (("exclude-incomplete-transcription", "m1"), ValueError("x")),
    (STAGE, TypeError("x")),
    (FAIL, KeyError("x")),
    (COMMIT, OSError(errno.ENOSPC, "x")),
    (("update-transcription", "m1"), ValueError("x")),
    (("update-ai", "m1"), ValueError("x")),
    (ADD, OSError(errno.EACCES, "x")),
    (ADD, RuntimeError("x")),
])
def test_any_other_failure_goes_through_unchanged(run, capsys, argv, answer):
    with pytest.raises(type(answer)) as caught:
        run(*argv, answer=answer)
    assert caught.value is answer
    captured = capsys.readouterr()
    assert (captured.out, captured.err) == ("", "")


@pytest.mark.parametrize("label", ["diarization", "summary"])
@pytest.mark.parametrize(("text", "reason"), [
    ("{", "Expecting property name enclosed in double quotes: line 1 column 2 (char 1)"),
    ("[]", "expected object"),
])
def test_broken_ai_data_ends_with_its_own_message(run, label, text, reason):
    code, out, err, calls = run("update-ai", "m1", f"--{label}-json", text)
    # The interpreter prints a text given as the exit code and exits with 1.
    assert code == f"Invalid {label} metadata JSON: {reason}"
    assert (out, err, calls) == ("", "", [("created", "recordings")])


# --- wrong use --------------------------------------------------------------------------------------


def test_no_command_prints_the_help_after_the_manager_was_made(run):
    code, out, err, calls = run("--recordings-dir", "folder")
    assert (code, err, calls) == (1, "", [("created", "folder")])
    assert out.startswith("usage: meeting_manager ") and "Meeting Manager CLI" in out


@pytest.mark.parametrize("argv", [
    ("unknown",), ("get",), ("delete",), ("update",),
    ("update-transcription", "m1", "--status", "unknown"), ("update-transcription", "m1", "--device", "unknown"),
    (*ADD, "--transcription-status", "unknown"), (*ADD, "--transcription-device", "unknown"),
    (*ADD, "--duration", "long"), (*STAGE, "--cancel-generation", "x"),
])
def test_wrong_use_stops_before_the_manager_is_made(run, argv):
    code, out, err, calls = run(*argv)
    assert (code, out, calls) == (2, "", [])
    assert err.startswith("usage: meeting_manager ")


@pytest.mark.parametrize(("argv", "option"), [
    *[(ADD, option) for option in ADD[1::2]],
    *[(argv, option) for argv in (STAGE, FAIL, COMMIT) for option in argv[2::2]],
])
def test_every_required_option_is_required(run, argv, option):
    at = argv.index(option)
    code, _out, err, calls = run(*argv[:at], *argv[at + 2:])
    assert (code, calls) == (2, [])
    assert f"the following arguments are required: {option}" in err


def test_the_program_itself_knows_when_a_value_was_not_given(tmp_path):
    """Run as the main module, "not given" must still differ from "clear"."""
    audio, transcript = tmp_path / "a.opus", tmp_path / "a.md"
    audio.write_bytes(b"audio")
    transcript.write_text("Hello.\n", encoding="utf-8")

    def call(*argv):
        done = subprocess.run(
            [sys.executable, str(ROOT / "backend" / "meeting_manager.py"), "--recordings-dir", str(tmp_path), *argv],
            capture_output=True, text=True, encoding="utf-8",
            env={**os.environ, "PYTHONPATH": str(ROOT / "backend"), "PYTHONIOENCODING": "utf-8"},
        )
        assert done.returncode == 0, done.stderr
        return json.loads(done.stdout)

    made = call("add", "--audio", str(audio), "--transcript", str(transcript), "--duration", "1", "--tag", "interview")
    assert call("update", made["id"], "--title", "New")["tag"] == "interview"
    assert not call("update", made["id"], "--clear-tag").get("tag")
