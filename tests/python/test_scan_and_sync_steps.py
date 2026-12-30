"""How the scan of the recordings folder runs: which lock covers which step, and every reason to skip.

The first pass looks at the files without the History lock. The second pass takes the lock and
checks each file again, because anything can change in between.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

import pytest

from backend import meeting_manager as manager_module
from backend.meeting_manager import MeetingManager
from backend.meetings import cli
from backend.meetings.normalization import expected_attempt_captions_name, expected_attempt_transcript_name
from backend.transcription import captions

NAME = "meeting_20260713_120000"
ID = "20260713_120000"
TRANSCRIPT = "# Transcript\n\n**Duration:** 01:05\n\n**[00:01 - 00:04]** Hello.\n"


class _Scan:
    """A manager that notes the order of the locks and steps, with a hook between the two passes."""

    def __init__(self, tmp_path, monkeypatch):
        self.folder = tmp_path / "recordings"
        self.manager = MeetingManager(recordings_dir=str(self.folder))
        self.events = []
        self.between = lambda: None
        scan = manager_module.meeting_scan

        def guard(name):
            real = getattr(self.manager, name)

            @contextmanager
            def noted():
                with real():
                    self.events.append(f"{name} in")
                    try:
                        yield
                    finally:
                        self.events.append(f"{name} out")

            monkeypatch.setattr(self.manager, name, noted)

        guard("_metadata_guard")
        guard("_scan_recovery_guard")
        reconcile = self.manager._reconcile_import_transactions_unlocked

        def reconciled():
            self.events.append("reconcile")
            if self.events.count("reconcile") == 2:
                self.between()
            return reconcile()

        monkeypatch.setattr(self.manager, "_reconcile_import_transactions_unlocked", reconciled)

        def note(target, name):
            real = getattr(target, name)

            def noted(*args, **kwargs):
                self.events.append(name)
                return real(*args, **kwargs)

            monkeypatch.setattr(target, name, noted)

        note(scan, "recover_or_cleanup_recorder_temps")
        note(self.manager, "_select_scannable_audio_files")
        note(self.manager, "_save_meetings_unlocked")
        note(scan, "cleanup_settled_audio_only_handoffs")

    def audio(self, name=NAME, suffix=".opus"):
        path = self.folder / f"{name}{suffix}"
        path.write_bytes(b"audio")
        return path

    def transcript(self, name=NAME, text=TRANSCRIPT):
        path = self.folder / f"{name}.md"
        path.write_text(text, encoding="utf-8", newline="\n")
        return path

    def run(self):
        self.events.clear()
        result = self.manager.scan_and_sync_recordings()
        return result["scanned"], result["added"], result["skipped"]

    def records(self):
        return json.loads((self.folder / "meetings.json").read_text(encoding="utf-8"))

    def ids(self):
        return [record["id"] for record in self.records()]


@pytest.fixture
def scan(tmp_path, monkeypatch):
    return _Scan(tmp_path, monkeypatch)


def _link(link, target):
    try:
        link.symlink_to(target)
    except (OSError, NotImplementedError) as error:
        pytest.skip(f"This system refuses to create a link: {error}")


def _lines(capsys):
    captured = capsys.readouterr()
    assert captured.out == ""
    return captured.err.splitlines()


# --- order and locks --------------------------------------------------------------------------------


def test_the_slow_steps_run_outside_the_history_lock(scan, capsys):
    scan.audio()
    assert scan.run() == (1, 1, 0)
    assert scan.events == [
        "_scan_recovery_guard in",
        "_metadata_guard in", "reconcile", "_metadata_guard out",
        "recover_or_cleanup_recorder_temps", "_select_scannable_audio_files",
        "_metadata_guard in", "reconcile", "_save_meetings_unlocked", "_metadata_guard out",
        "cleanup_settled_audio_only_handoffs",
        "_scan_recovery_guard out",
    ]
    assert _lines(capsys) == [
        f"Created pending transcript placeholder for {NAME}.opus",
        f"Added meeting from filesystem: {NAME}.opus (ID: {ID})",
    ]


def test_nothing_new_does_not_take_the_history_lock_again(scan):
    scan.audio()
    scan.run()
    assert scan.run() == (1, 0, 1)
    assert scan.events == [
        "_scan_recovery_guard in",
        "_metadata_guard in", "reconcile", "_metadata_guard out",
        "recover_or_cleanup_recorder_temps", "_select_scannable_audio_files",
        "cleanup_settled_audio_only_handoffs",
        "_scan_recovery_guard out",
    ]


def test_nothing_added_does_not_write_the_history(scan):
    audio = scan.audio()
    scan.between = audio.unlink
    assert scan.run() == (1, 0, 1)
    assert "_save_meetings_unlocked" not in scan.events
    assert scan.events[-2:] == ["cleanup_settled_audio_only_handoffs", "_scan_recovery_guard out"]


def test_every_new_recording_is_saved_in_one_write_newest_name_first(scan, capsys):
    names = [f"meeting_2026071{day}_120000" for day in (1, 2, 3)]
    for name in names:
        scan.audio(name)
    assert scan.run() == (3, 3, 0)
    assert scan.events.count("_save_meetings_unlocked") == 1
    assert scan.ids() == [name.removeprefix("meeting_") for name in reversed(names)]
    assert [line for line in _lines(capsys) if line.startswith("Added")] == [
        f"Added meeting from filesystem: {name}.opus (ID: {name.removeprefix('meeting_')})" for name in names
    ]


@pytest.mark.parametrize("second_pass", [False, True])
def test_the_clean_up_gets_the_names_that_history_holds(scan, monkeypatch, second_pass):
    scan.audio()
    scan.run()
    if second_pass:
        scan.audio("meeting_20260714_120000")
    given = []
    monkeypatch.setattr(
        manager_module.meeting_scan, "cleanup_settled_audio_only_handoffs",
        lambda folder, names: given.append((Path(folder), set(names))),
    )
    scan.run()
    names = {f"{NAME}.opus"} | ({"meeting_20260714_120000.opus"} if second_pass else set())
    assert given == [(scan.folder, names)]


# --- recorder temp files ----------------------------------------------------------------------------


@pytest.mark.parametrize(("counts", "line"), [
    ({"recovered": 2}, "Recorder temp recovery: recovered=2 cleaned=0 skipped=0"),
    ({"cleaned": 3, "skipped": 1}, "Recorder temp recovery: recovered=0 cleaned=3 skipped=1"),
    ({"recovered": 0, "cleaned": 0, "skipped": 4, "dropped": 5}, None),
    ({}, None),
])
def test_the_recovery_of_temp_files_is_reported_when_it_did_something(scan, monkeypatch, capsys, counts, line):
    monkeypatch.setattr(manager_module.meeting_scan, "recover_or_cleanup_recorder_temps", lambda _folder: counts)
    assert scan.run() == (0, 0, 0)
    assert _lines(capsys) == ([line] if line else [])


def test_a_failed_recovery_of_temp_files_does_not_stop_the_scan(scan, monkeypatch, capsys):
    def fail(_folder):
        raise RuntimeError("folder is busy")

    monkeypatch.setattr(manager_module.meeting_scan, "recover_or_cleanup_recorder_temps", fail)
    scan.audio()
    assert scan.run() == (1, 1, 0)
    assert _lines(capsys)[0] == "Warning: Recorder temp recovery failed: folder is busy"


# --- first pass: reasons to skip --------------------------------------------------------------------


def _second_pass_ran(scan):
    return scan.events.count("reconcile") == 2


def test_a_linked_audio_file_is_skipped(scan, tmp_path, capsys):
    target = tmp_path / "elsewhere.opus"
    target.write_bytes(b"audio")
    _link(scan.folder / f"{NAME}.opus", target)
    assert scan.run() == (1, 0, 1)
    assert not _second_pass_ran(scan)
    assert _lines(capsys) == [f"Warning: Skipping symlink audio file during scan: {NAME}.opus"]


def test_a_linked_transcript_is_skipped(scan, tmp_path, capsys):
    target = tmp_path / "elsewhere.md"
    target.write_text(TRANSCRIPT, encoding="utf-8")
    scan.audio()
    _link(scan.folder / f"{NAME}.md", target)
    assert scan.run() == (1, 0, 1)
    assert not _second_pass_ran(scan)
    assert _lines(capsys) == [f"Warning: Skipping symlink transcript during scan: {NAME}.md"]


@pytest.mark.parametrize("outside", [".opus", ".md"])
@pytest.mark.parametrize("second_pass", [False, True])
def test_a_path_that_leads_outside_the_folder_is_skipped(scan, monkeypatch, capsys, outside, second_pass):
    scan.audio()
    real = scan.manager._is_recordings_path
    monkeypatch.setattr(
        scan.manager, "_is_recordings_path",
        lambda path: real(path) and not (Path(path).suffix == outside and _second_pass_ran(scan) == second_pass),
    )
    assert scan.run() == (1, 0, 1)
    assert _second_pass_ran(scan) == second_pass
    assert _lines(capsys) == [f"Warning: Skipping {NAME}.opus: resolved path escapes recordings directory"]
    assert not (scan.folder / f"{NAME}.md").exists()


def test_another_recording_with_a_known_id_gets_its_own(scan):
    scan.audio()
    scan.run()
    scan.audio("recording_2026-07-13T12-00-00")
    assert scan.run() == (2, 1, 1)
    assert sorted(scan.ids()) == [ID, f"{ID}_1"]
    assert scan.run() == (2, 0, 2)


def test_another_file_of_a_listed_recording_is_not_a_second_recording(scan, capsys):
    scan.audio()
    scan.transcript()
    scan.run()
    capsys.readouterr()
    scan.audio(suffix=".wav")
    assert scan.run() == (1, 0, 1)
    assert not _second_pass_ran(scan)
    assert _lines(capsys) == [f"Skipping {NAME}.wav: its recording is in History already"]


def test_a_known_audio_name_is_skipped_without_a_message(scan, capsys):
    scan.audio()
    scan.run()
    capsys.readouterr()
    assert scan.run() == (1, 0, 1)
    assert _lines(capsys) == []


@pytest.mark.parametrize("at", [1, 5, 9, 12])
def test_a_file_that_cannot_be_looked_at_is_skipped(scan, monkeypatch, capsys, at):
    """Both passes look at four files; the first pass does so twice."""
    scan.audio()
    calls = []
    real = manager_module.meeting_scan.file_identity

    def identity(path):
        calls.append(Path(path).name)
        if len(calls) == at:
            raise PermissionError("denied")
        return real(path)

    monkeypatch.setattr(manager_module.meeting_scan, "file_identity", identity)
    assert scan.run() == (1, 0, 1)
    assert _second_pass_ran(scan) == (at > 8)
    four = [f"{NAME}.opus", f"{NAME}.md", f"{NAME}.captions.json", f"{NAME}.recovery-request.json"]
    assert calls == (four * 3)[:at]
    assert _lines(capsys) == []


@pytest.mark.parametrize("name", [
    f"{NAME}.opus", f"{NAME}.md", f"{NAME}.captions.json", f"{NAME}.recovery-request.json",
])
@pytest.mark.parametrize("second_pass", [False, True])
def test_a_file_that_changes_during_the_scan_is_skipped(scan, monkeypatch, name, second_pass):
    scan.audio()

    def change():
        (scan.folder / name).write_text("changed while scanning", encoding="utf-8")

    if second_pass:
        scan.between = change
    else:
        monkeypatch.setattr(
            manager_module.meeting_scan, "probe_audio_duration_from_file", lambda _path: change() or 1.0,
        )
    assert scan.run() == (1, 0, 1)
    assert _second_pass_ran(scan) == second_pass
    assert scan.records() == []


# --- second pass: reasons to skip -------------------------------------------------------------------


def _add_record(scan, **fields):
    path = scan.folder / "meetings.json"
    record = {"id": "other", "audioPath": "", "date": "2026-07-01T00:00:00", "title": "Other", **fields}
    path.write_text(json.dumps([record]), encoding="utf-8")


def _start_capture(scan):
    folder = scan.folder / f"{NAME}.capture"
    folder.mkdir()
    (folder / "manifest.json").write_text('{"state": "recording"}', encoding="utf-8")


def _swap_for_folder(scan):
    (scan.folder / f"{NAME}.opus").unlink()
    (scan.folder / f"{NAME}.opus").mkdir()


@pytest.mark.parametrize(("change", "lines"), [
    (lambda scan: (scan.folder / f"{NAME}.opus").unlink(), []),
    (_swap_for_folder, []),
    (_start_capture, []),
    (lambda scan: _add_record(scan, audioPath=str(scan.folder / f"{NAME}.opus")), []),
    (lambda scan: _add_record(scan, audioPath=str(scan.folder / f"{NAME}.wav")),
     [f"Skipping {NAME}.opus: its recording is in History already"]),
    (lambda scan: _add_record(scan, transcriptPath=str(scan.folder / f"{NAME}.md")),
     [f"Skipping {NAME}.opus: its recording is in History already"]),
], ids=["audio gone", "audio is a folder", "capture appeared", "name taken", "other audio of it", "transcript taken"])
def test_the_second_pass_checks_again(scan, monkeypatch, capsys, change, lines):
    scan.audio()
    scan.between = lambda: change(scan)
    looked = []
    real = manager_module.meeting_scan.file_identity
    monkeypatch.setattr(manager_module.meeting_scan, "file_identity", lambda path: looked.append(path) or real(path))
    assert scan.run() == (1, 0, 1)
    assert len(looked) == 8  # only the first pass compared the files
    assert _second_pass_ran(scan)
    assert _lines(capsys) == lines
    assert not (scan.folder / f"{NAME}.md").exists()


@pytest.mark.parametrize(("suffix", "lines"), [
    (".opus", []), (".md", [f"Warning: Skipping symlink transcript during scan: {NAME}.md"]),
])
def test_a_file_that_becomes_a_link_is_skipped(scan, tmp_path, capsys, suffix, lines):
    scan.audio()
    target = tmp_path / f"elsewhere{suffix}"
    target.write_bytes(b"audio")
    _link(tmp_path / "probe", target)

    def change():
        path = scan.folder / f"{NAME}{suffix}"
        path.unlink(missing_ok=True)
        path.symlink_to(target)

    scan.between = change
    assert scan.run() == (1, 0, 1)
    assert _second_pass_ran(scan)
    assert _lines(capsys) == lines


def test_an_id_that_is_taken_between_the_passes_gets_a_number(scan):
    scan.audio()
    scan.between = lambda: _add_record(scan, id=ID)
    assert scan.run() == (1, 1, 0)
    assert sorted(scan.ids()) == [ID, f"{ID}_1"]


def test_new_files_with_one_id_are_all_added_with_their_own_files(scan):
    names = [NAME, f"{NAME}_1", "recording_2026-07-13T12-00-00"]
    for name in names:
        scan.audio(name)
        scan.transcript(name, TRANSCRIPT.replace("Hello", name))
    assert scan.run() == (3, 3, 0)
    records = {record["id"]: record for record in scan.records()}
    # A file name that holds an ID keeps it.
    assert {key: Path(record["audioPath"]).stem for key, record in records.items()} == {
        ID: names[0], f"{ID}_1": names[1], f"{ID}_2": names[2],
    }
    for record in records.values():
        stem = Path(record["audioPath"]).stem
        assert Path(record["transcriptPath"]).name == f"{stem}.md"
        assert stem in Path(record["transcriptPath"]).read_text(encoding="utf-8")
    assert scan.run() == (3, 0, 3)
    assert scan.manager.delete_meeting(f"{ID}_2")
    assert (scan.folder / f"{NAME}.opus").exists() and (scan.folder / f"{NAME}_1.opus").exists()


def test_recordings_of_one_second_with_old_and_new_names_are_recordings_of_their_own(scan):
    names = ["recording_2026-07-13T12-00-00", "recording_2026-07-13T12-00-00-120Z", "recording_2026-07-13T12-00-00-890Z"]
    for name in names:
        scan.audio(name)
        scan.transcript(name, TRANSCRIPT.replace("Hello", name))
    assert scan.run() == (3, 3, 0)
    records = scan.records()
    assert sorted(record["id"] for record in records) == [ID, f"{ID}_1", f"{ID}_2"]
    assert sorted(Path(record["audioPath"]).stem for record in records) == names
    assert len({(record["date"], record["title"]) for record in records}) == 1
    for record in records:
        assert Path(record["transcriptPath"]).stem == Path(record["audioPath"]).stem
    assert scan.run() == (3, 0, 3)

    # The old name is how the new ones begin. A delete and a restore still move only their own files.
    by_name = {Path(record["audioPath"]).stem: record["id"] for record in records}
    for name in names:
        deleted = scan.manager.delete_recording(by_name[name])
        assert sorted(path.stem for path in scan.folder.glob("recording_*.opus")) == [other for other in names if other != name]
        assert sorted(path.stem for path in scan.folder.glob("recording_*.md")) == [other for other in names if other != name]
        scan.manager.restore_recently_deleted(deleted["token"])
        assert sorted(path.stem for path in scan.folder.glob("recording_*.opus")) == names
    assert scan.run() == (3, 0, 3)


def test_files_without_a_date_scanned_in_one_second_are_all_added(scan, monkeypatch):
    fixed = datetime(2026, 7, 13, 12, 0, 0)

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return fixed

    monkeypatch.setattr(manager_module.meeting_scan, "datetime", Clock)
    for name in ("alpha", "beta", "gamma"):
        scan.audio(name)
    assert scan.run() == (3, 3, 0)
    assert sorted((record["title"], record["id"]) for record in scan.records()) == [
        ("Recording alpha", ID), ("Recording beta", f"{ID}_1"), ("Recording gamma", f"{ID}_2"),
    ]
    assert scan.run() == (3, 0, 3)


@pytest.mark.parametrize(("zone", "date", "shown"), [
    ("IST-5:30", "2026-07-14T01:00:00", "2026-07-14 01:00:00"),
    ("PST8", "2026-07-13T11:30:00", "2026-07-13 11:30:00"),
    ("UTC0", "2026-07-13T19:30:00", "2026-07-13 19:30:00"),
])
def test_the_date_and_title_of_a_recorder_file_are_local_time(tmp_path, zone, date, shown):
    """The recorder writes UTC into its file names. Another process, because the time zone is read at its start."""
    (tmp_path / "recording_2026-07-13T19-30-00.opus").write_bytes(b"audio")
    (tmp_path / "meeting_20260713_120000.opus").write_bytes(b"audio")
    code = (
        "import json, sys\nfrom meeting_manager import MeetingManager\n"
        "manager = MeetingManager(recordings_dir=sys.argv[1])\nmanager.scan_and_sync_recordings()\n"
        "print(json.dumps([[m['id'], m['date'], m['title']] for m in manager.list_meetings()]))"
    )
    done = subprocess.run(
        [sys.executable, "-c", code, str(tmp_path)], env={**os.environ, "TZ": zone},
        cwd=Path(__file__).parents[2] / "backend", capture_output=True, text=True, check=True, timeout=60,
    )
    assert sorted(json.loads(done.stdout)) == [
        [ID, "2026-07-13T12:00:00", "Recording 2026-07-13 12:00"],
        ["20260713_193000", date, f"Recording {shown}"],
    ]


def test_a_transcript_path_that_is_a_folder_is_skipped(scan, capsys):
    scan.audio()
    (scan.folder / f"{NAME}.md").mkdir()
    assert scan.run() == (1, 0, 1)
    assert _second_pass_ran(scan)
    assert _lines(capsys) == []
    assert scan.records() == []


# --- records and placeholders -----------------------------------------------------------------------


def test_a_finished_transcript_makes_a_finished_record(scan, capsys):
    audio, transcript = scan.audio(), scan.transcript()
    assert scan.run() == (1, 1, 0)
    record = scan.records()[0]
    assert {key: record.get(key) for key in (
        "id", "title", "duration", "language", "model", "transcriptionStatus", "transcriptionResult",
        "transcriptionError", "captionsPath",
    )} == {
        "id": ID, "title": "Recording 2026-07-13 12:00", "duration": "1:05", "language": "en", "model": "unknown",
        "transcriptionStatus": "completed",
        "transcriptionResult": {"schemaVersion": 1, "engine": "unknown", "artifactRevision": None},
        "transcriptionError": None, "captionsPath": None,
    }
    assert record["audioPath"] == str(audio.resolve())
    assert record["transcriptPath"] == str(transcript.resolve())
    assert transcript.read_text(encoding="utf-8") == TRANSCRIPT
    assert _lines(capsys) == [f"Added meeting from filesystem: {NAME}.opus (ID: {ID})"]


@pytest.mark.parametrize("text", ["found", ""])
def test_captions_are_looked_up_through_the_manager(scan, monkeypatch, text):
    scan.audio()
    scan.transcript()
    asked = []
    monkeypatch.setattr(scan.manager, "_read_transcript_text", lambda path: asked.append(Path(path).name) or text)
    monkeypatch.setattr(
        scan.manager, "_find_valid_sibling_captions",
        lambda audio, found: asked.append((Path(audio).name, found)) or {"path": scan.folder / "c.json", "hash": "h"},
    )
    assert scan.run() == (1, 1, 0)
    record = scan.records()[0]
    if text:
        assert asked == [f"{NAME}.md", (f"{NAME}.opus", "found")]
        assert (record["captionsPath"], record["captionsSourceTranscriptHash"]) == (str(scan.folder.absolute() / "c.json"), "h")
    else:
        assert asked == [f"{NAME}.md"]
        assert "captionsPath" not in record


@pytest.mark.parametrize(("probed", "stored"), [(12.5, "0:12"), (None, "0:00")])
def test_audio_alone_makes_a_waiting_record(scan, monkeypatch, probed, stored):
    monkeypatch.setattr(manager_module.meeting_scan, "probe_audio_duration_from_file", lambda _path: probed)
    scan.audio()
    assert scan.run() == (1, 1, 0)
    record = scan.records()[0]
    assert (record["duration"], record["transcriptionStatus"], record.get("transcriptionResult")) == (
        stored, "pending", None,
    )
    text = (scan.folder / f"{NAME}.md").read_text(encoding="utf-8")
    assert _without_date(text) == _without_date(scan.manager._build_pending_transcript_placeholder(f"{NAME}.opus"))


def _without_date(text):
    return re.sub(r"(?m)^\*\*Date:\*\* .*$", "**Date:**", text)


@pytest.mark.parametrize("written_before", [False, True])
def test_a_recording_kept_without_a_transcript_makes_a_failed_record(scan, written_before):
    audio = scan.audio()
    handoff = scan.folder / f"{NAME}.recovery-request.json"
    handoff.write_text(json.dumps({
        "audioPath": str(audio), "audioOnly": True, "duration": 31.5,
        "transcriptionSelection": {"language": "de", "modelId": "small"},
    }), encoding="utf-8")
    placeholder = manager_module.meeting_norm.build_audio_only_transcript_placeholder(f"{NAME}.opus")
    if written_before:
        scan.transcript(text=placeholder)
    assert scan.run() == (1, 1, 0)
    record = scan.records()[0]
    assert {key: record.get(key) for key in (
        "duration", "language", "model", "transcriptionStatus", "transcriptionError", "transcriptionResult",
    )} == {
        "duration": "0:31", "language": "de", "model": "small", "transcriptionStatus": "failed",
        "transcriptionError": manager_module.meeting_norm.AUDIO_ONLY_TRANSCRIPTION_ERROR,
        "transcriptionResult": None,
    }
    text = (scan.folder / f"{NAME}.md").read_text(encoding="utf-8")
    # The scan can write it a second later than this test built its own.
    assert _without_date(text) == _without_date(placeholder)
    assert not handoff.exists()


def test_a_placeholder_that_cannot_be_written_skips_only_that_recording(scan, monkeypatch, capsys):
    scan.audio()
    scan.audio("meeting_20260714_120000")
    real_open = Path.open

    def refuse(self, mode="r", *args, **kwargs):
        if mode == "x" and self.name == f"{NAME}.md":
            raise OSError("disk is full")
        return real_open(self, mode, *args, **kwargs)

    monkeypatch.setattr(Path, "open", refuse)
    assert scan.run() == (2, 1, 1)
    assert scan.ids() == ["20260714_120000"]
    assert _lines(capsys)[0] == f"Warning: Could not create placeholder transcript for {NAME}.opus: disk is full"


def _fail_to_save(scan, monkeypatch):
    def fail(_meetings):
        raise RuntimeError("history is read-only")

    monkeypatch.setattr(scan.manager, "_save_meetings_unlocked", fail)


def test_a_failed_save_removes_only_the_placeholders_it_made(scan, monkeypatch, capsys):
    other = "meeting_20260714_120000"
    scan.audio()
    scan.audio(other)
    kept = scan.transcript(other)
    _fail_to_save(scan, monkeypatch)
    with pytest.raises(RuntimeError, match="history is read-only"):
        scan.run()
    assert not (scan.folder / f"{NAME}.md").exists()
    assert kept.read_text(encoding="utf-8") == TRANSCRIPT
    assert "cleanup_settled_audio_only_handoffs" not in scan.events
    assert scan.events[-2:] == ["_metadata_guard out", "_scan_recovery_guard out"]
    assert not [line for line in _lines(capsys) if line.startswith("Added")]


def test_a_placeholder_that_cannot_be_removed_does_not_hide_the_failure(scan, monkeypatch):
    other = "meeting_20260714_120000"
    scan.audio()
    scan.audio(other)
    _fail_to_save(scan, monkeypatch)
    real_unlink = Path.unlink

    def unlink(self, *args, **kwargs):
        if self.name == f"{NAME}.md":
            raise PermissionError("in use")
        return real_unlink(self, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", unlink)
    with pytest.raises(RuntimeError, match="history is read-only"):
        scan.run()
    assert (scan.folder / f"{NAME}.md").exists()
    assert not (scan.folder / f"{other}.md").exists()


def test_a_failure_on_a_later_recording_removes_the_earlier_placeholder(scan, monkeypatch):
    scan.audio()
    scan.audio("meeting_20260714_120000")
    real = scan.manager._build_direct_meeting_record

    def build(**kwargs):
        if kwargs["meeting_id"] == "20260714_120000":
            raise RuntimeError("no record")
        return real(**kwargs)

    monkeypatch.setattr(scan.manager, "_build_direct_meeting_record", build)
    with pytest.raises(RuntimeError, match="no record"):
        scan.run()
    assert sorted(path.name for path in scan.folder.glob("*.md")) == []
    assert scan.records() == []


# --- empty files and names that differ only in case ---------------------------------------------------


def _reply(scan, capsys):
    """What the scan command prints for the app."""
    capsys.readouterr()
    cli._run_scan(None, scan.manager)
    return json.loads(capsys.readouterr().out)


@pytest.mark.parametrize("suffix", [".opus", ".wav"])
def test_an_empty_file_is_no_recording(scan, capsys, suffix):
    empty = scan.audio(suffix=suffix)
    empty.write_bytes(b"")
    scan.audio("meeting_20260714_120000")
    assert _reply(scan, capsys) == {
        "scanned": 2, "added": 1, "skipped": 1, "leftOut": [{"name": empty.name, "reason": "empty"}],
    }
    assert scan.ids() == ["20260714_120000"]
    assert empty.exists()
    assert not (scan.folder / f"{NAME}.md").exists()
    empty.write_bytes(b"audio")
    assert _reply(scan, capsys) == {"scanned": 2, "added": 1, "skipped": 1, "leftOut": []}
    assert ID in scan.ids()


def test_an_empty_file_does_not_hide_the_good_one_beside_it(scan):
    good = scan.audio(suffix=".opus")
    scan.audio(suffix=".wav").write_bytes(b"")
    assert scan.run() == (1, 1, 0)
    assert scan.records()[0]["audioPath"] == str(good.resolve())


def test_an_empty_file_with_a_finished_transcript_keeps_its_transcript_in_history(scan):
    scan.audio().write_bytes(b"")
    scan.transcript()
    assert scan.run() == (1, 1, 0)
    assert scan.records()[0]["transcriptionStatus"] == "completed"


def test_an_empty_file_with_the_note_of_a_missing_transcript_is_no_recording(scan):
    scan.audio().write_bytes(b"")
    scan.transcript(text=scan.manager._build_pending_transcript_placeholder(f"{NAME}.opus"))
    assert scan.run() == (1, 0, 1)
    assert scan.records() == []


def _odd_name(folder):
    """An audio file whose name is not UTF-8, as an old ZIP leaves it. Not every disk takes one."""
    try:
        file = folder / os.fsdecode(b"caf\xe9.wav")
        file.write_bytes(b"audio")
    except (OSError, UnicodeError):
        pytest.skip("this disk refuses such names")
    return file


def test_a_name_that_is_not_utf8_stops_no_scan(scan, capsys):
    odd = _odd_name(scan.folder)
    scan.audio()
    left_out = [{"name": odd.name, "reason": "unreadable-name"}]
    assert _reply(scan, capsys) == {"scanned": 2, "added": 1, "skipped": 1, "leftOut": left_out}
    scan.audio("meeting_20260714_120000")
    assert _reply(scan, capsys)["added"] == 1
    assert _reply(scan, capsys)["leftOut"] == left_out
    assert scan.ids() == ["20260714_120000", ID]
    assert odd.exists() and not odd.with_suffix(".md").exists()


def test_a_note_that_is_cut_off_does_not_stay(scan, monkeypatch):
    audio = scan.audio()
    monkeypatch.setattr(scan.manager, "_build_pending_transcript_placeholder", lambda _name: "half \ud83d")
    assert scan.run() == (1, 0, 1)
    assert audio.exists() and not audio.with_suffix(".md").exists()


def _long(letters):
    return ("\u0633" * 200)[: letters // 2] + "a" * (letters % 2) if os.name != "nt" else "s" * letters


@pytest.mark.parametrize("length, finished, added", [
    (174, False, 1), (175, False, 0), (233, True, 1), (234, True, 0), (234, False, 0), (251, False, 0)])
def test_a_name_that_is_too_long_for_its_other_files_is_reported(scan, capsys, length, finished, added):
    try:
        audio = scan.audio(_long(length), suffix=".wav")
    except OSError:
        pytest.skip("this system takes no path of that length")
    if finished:
        scan.transcript(_long(length))
    before = sorted(path.name for path in scan.folder.iterdir())
    reply = _reply(scan, capsys)
    assert reply["added"] == added
    assert reply["leftOut"] == ([] if added else [{"name": audio.name, "reason": "long-name"}])
    if not added:
        assert sorted(path.name for path in scan.folder.iterdir() if path.name in before) == before
        assert not audio.with_suffix(".md").exists() or finished


@pytest.mark.parametrize("suffix", [".WAV", ".Opus"])
def test_audio_with_a_capital_ending_is_listed_on_every_system(scan, suffix):
    audio = scan.audio(suffix=suffix)
    assert scan.run() == (1, 1, 0)
    assert scan.records()[0]["audioPath"] == str(audio.resolve())
    assert scan.run() == (1, 0, 1)


def test_two_endings_that_differ_only_in_case_are_one_recording(scan):
    if not _disk_tells_case_apart(scan.folder):
        pytest.skip("this disk takes the two for one file")
    scan.audio(suffix=".WAV")
    plain = scan.audio(suffix=".wav")
    assert scan.run() == (1, 1, 0)
    assert scan.records()[0]["audioPath"] == str(plain.resolve())
    assert scan.run() == (1, 0, 1)


def _disk_tells_case_apart(folder):
    (folder / "Case.probe").write_bytes(b"")
    try:
        return not (folder / "case.probe").exists()
    finally:
        (folder / "Case.probe").unlink()


def _names(folder):
    return sorted(path.name for path in folder.iterdir() if path.suffix in (".opus", ".wav", ".md"))


@pytest.mark.parametrize("both_new", [False, True])
def test_two_recordings_never_share_a_transcript_through_the_case_of_a_name(scan, capsys, both_new):
    """On a disk that does not tell case apart, ``foo.md`` and ``Foo.md`` are one file."""
    scan.audio("Foo")
    scan.transcript("Foo")
    if not both_new:  # Otherwise only the second pass sees the first of them in History.
        scan.run()
    scan.audio("foo", ".wav")
    before = _names(scan.folder)
    listed = scan.records()
    capsys.readouterr()
    cli._run_scan(None, scan.manager)
    out, err = capsys.readouterr()
    left_out = json.loads(out)["leftOut"]
    records = scan.records()
    if _disk_tells_case_apart(scan.folder):
        assert sorted(Path(record["audioPath"]).name for record in records) == ["Foo.opus", "foo.wav"]
        assert sorted(Path(record["transcriptPath"]).name for record in records) == ["Foo.md", "foo.md"]
        assert left_out == []
        return
    assert [Path(record["audioPath"]).name for record in records] == ["Foo.opus"]
    assert left_out == [{"name": "foo.wav", "reason": "same-name", "listedName": "Foo"}]
    assert "Skipping foo.wav: this disk takes its name for that of Foo, which is in History already" in err
    assert _names(scan.folder) == before
    assert both_new or records == listed


def test_names_that_the_disk_tells_apart_are_two_recordings(scan, capsys, monkeypatch):
    monkeypatch.setattr(manager_module.meeting_scan, "disk_takes_for_one_name", lambda _file, _stem: False)
    scan.audio("Foo")
    scan.run()
    scan.audio("foo", ".wav")
    assert _reply(scan, capsys) == {"scanned": 2, "added": 1, "skipped": 1, "leftOut": []}


def test_two_real_files_whose_names_differ_only_in_case_are_two_recordings(scan, capsys):
    if not _disk_tells_case_apart(scan.folder):
        pytest.skip("This disk holds only one of the two files")
    scan.audio("Foo")
    os.link(scan.folder / "Foo.opus", scan.folder / "foo.opus")  # One content, and still two names.
    assert _reply(scan, capsys) == {"scanned": 2, "added": 2, "skipped": 0, "leftOut": []}
    assert _names(scan.folder) == ["Foo.md", "Foo.opus", "foo.md", "foo.opus"]


def test_a_listed_file_whose_name_changed_only_in_case_is_not_a_second_recording(scan, capsys):
    audio = scan.audio("Foo")
    scan.run()
    audio.rename(scan.folder / "between.opus")
    (scan.folder / "between.opus").rename(scan.folder / "foo.opus")
    added = 1 if _disk_tells_case_apart(scan.folder) else 0
    assert _reply(scan, capsys) == {"scanned": 1, "added": added, "skipped": 1 - added, "leftOut": []}


@pytest.mark.parametrize("full, empty", [(".WAV", ".wav"), (".Opus", ".opus"), (".WAV", ".opus"), (".Opus", ".wav")])
@pytest.mark.parametrize("empty_first", [True, False])
def test_an_empty_file_hides_no_recording_with_the_same_name(scan, full, empty, empty_first):
    if not _disk_tells_case_apart(scan.folder):
        pytest.skip("this disk takes the two for one file")
    for suffix in (empty, full) if empty_first else (full, empty):
        audio = scan.audio(suffix=suffix)
        if suffix == empty:
            audio.write_bytes(b"")
    scan.run()
    assert [Path(row["audioPath"]).suffix for row in scan.records()] == [full]


@pytest.mark.skipif(os.name == "nt", reason="the whole path has its own limit there")
def test_the_longest_name_that_a_scan_takes_can_be_transcribed_with_captions(scan):
    attempt = "11111111-1111-4111-8111-111111111111"
    stem = "a" * 174
    audio = scan.audio(stem, suffix=".wav")
    scan.run()
    row = scan.records()[0]
    text = "# Meeting Transcription\n\nHello.\n"
    candidate = audio.with_name(expected_attempt_transcript_name(row["audioPath"], attempt))
    side_file = audio.with_name(expected_attempt_captions_name(row["audioPath"], attempt))
    captions.write_text_atomic(candidate, text)
    captions.write_captions_sidecar_atomic(side_file, {"cues": []})
    captions.replace_with_retry(side_file, candidate.with_suffix(".captions.json"))
    assert candidate.is_file() and candidate.with_suffix(".captions.json").is_file()
