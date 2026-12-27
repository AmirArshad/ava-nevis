"""The recordings folder can be a link to another disk. What the list stores goes through the link, so that it
still holds when the folder behind it gets another place."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from backend.meeting_manager import MeetingManager
from backend.transcription.captions import hash_transcript_text
from test_meeting_manager import _write_captions_sidecar
from test_recently_deleted_library import link_folder

STEM = "recording_2026-01-02T03-04-05"
ATTEMPT = "11111111-1111-4111-8111-111111111111"


@pytest.fixture
def linked(tmp_path):
    first, second, link = tmp_path / "disk one" / "recs", tmp_path / "disk two" / "recs", tmp_path / "profile" / "recordings"
    first.mkdir(parents=True)
    second.parent.mkdir()
    link.parent.mkdir()
    link_folder(link, first)

    def move():
        os.rename(first, second)
        link.unlink() if link.is_symlink() else link.rmdir()
        link_folder(link, second)

    return link, move


def only_row(folder: Path):
    rows = json.loads((folder / "meetings.json").read_text(encoding="utf-8"))
    assert len(rows) == 1
    return rows[0]


def stored_paths(value):
    if isinstance(value, dict):
        for key, item in value.items():
            if key.endswith("Path") and isinstance(item, str):
                yield key, item
            else:
                yield from stored_paths(item)


def scan(folder: Path):
    manager = MeetingManager(str(folder))
    manager.scan_and_sync_recordings()
    return only_row(folder)


def assert_all_through(link: Path, expected_keys):
    paths = dict(stored_paths(only_row(link)))
    assert set(paths) == set(expected_keys)
    for path in paths.values():
        assert Path(path).parent == link.absolute()
        assert Path(path).is_file()


def test_a_scanned_recording_is_whole_after_the_folder_behind_the_link_moved(linked):
    folder, move = linked
    (folder / f"{STEM}.wav").write_bytes(b"R" * 1000)
    (folder / f"{STEM}.md").write_text("hello", encoding="utf-8")
    _write_captions_sidecar(folder / f"{STEM}.captions.json", "hello")
    row = scan(folder)
    move()
    assert_all_through(folder, ["audioPath", "transcriptPath", "captionsPath"])
    assert MeetingManager(str(folder)).get_meeting(row["id"])["transcript"] == "hello"


def test_a_new_transcript_and_a_summary_are_whole_after_the_folder_behind_the_link_moved(linked):
    folder, move = linked
    (folder / f"{STEM}.wav").write_bytes(b"R" * 1000)
    row = scan(folder)
    manager = MeetingManager(str(folder))
    request = {"schemaVersion": 1, "attemptId": ATTEMPT, "engine": "whisper", "language": "en", "modelSize": "small"}
    manager.stage_transcription_request(row["id"], request)
    # Main hands the real paths over.
    real = folder.resolve()
    candidate = real / f"{STEM}.transcript-{ATTEMPT}.md"
    candidate.write_text("# New", encoding="utf-8")
    _write_captions_sidecar(real / f"{STEM}.captions-{ATTEMPT}.json", "# New")
    manager.commit_transcription_attempt(
        row["id"], attempt_id=ATTEMPT, candidate_path=str(candidate),
        captions_candidate_path=str(real / f"{STEM}.captions-{ATTEMPT}.json"),
        result={**request, "device": "cpu", "computeType": "int8", "transcriptHash": hash_transcript_text("# New")},
        cancel_generation=0, delete_generation=0,
        replacement_stamp=manager.get_meeting(row["id"], with_replacement=True)["transcriptReplacement"]["stamp"])
    for name, text in (("a.summary.json", "{}"), ("a.summary.md", "# Sum"), ("a.speakers.json", "{}")):
        (real / name).write_text(text, encoding="utf-8")
    manager.update_meeting_ai(
        row["id"], summary={"status": "completed", "jsonPath": str(real / "a.summary.json"), "markdownPath": str(real / "a.summary.md")},
        diarization={"status": "completed", "segmentsPath": str(real / "a.speakers.json")})
    assert not (folder / f"{STEM}.md").exists(), "the note that waited is replaced"

    move()
    assert_all_through(folder, ["audioPath", "transcriptPath", "captionsPath", "jsonPath", "markdownPath", "segmentsPath"])
    read = MeetingManager(str(folder)).get_meeting(row["id"])
    assert (read["transcript"], read["summary"], read["captionsStatus"]) == ("# New", "# Sum", "ready")


def test_a_path_that_leaves_the_linked_folder_is_still_refused(linked, tmp_path):
    folder, _move = linked
    (folder / f"{STEM}.wav").write_bytes(b"R" * 1000)
    row = scan(folder)
    outside = tmp_path / "outside.summary.json"
    outside.write_text("{}", encoding="utf-8")
    with pytest.raises(ValueError):
        MeetingManager(str(folder)).update_meeting_ai(row["id"], summary={"jsonPath": str(outside)})
