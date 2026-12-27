"""What a marker of an unfinished import lets a scan delete: only files that no listed recording uses."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from backend.meeting_manager import MeetingManager
from meetings.leftovers import DOUBT_FILE

ID = "20260101_101010"
AUDIO, TRANSCRIPT = f"meeting_{ID}.opus", f"meeting_{ID}.md"


@pytest.fixture
def library(tmp_path):
    """A folder with the two files of an import and its marker. ``rows`` are the recordings in the list."""
    def make(*rows):
        folder = tmp_path / "recordings"
        folder.mkdir()
        (folder / AUDIO).write_bytes(b"import")
        (folder / TRANSCRIPT).write_text("words", encoding="utf-8")
        (folder / f".meeting-import-{ID}").mkdir()
        (folder / DOUBT_FILE).write_text("[]", encoding="utf-8")
        (folder / "meetings.json").write_text(json.dumps(rows), encoding="utf-8")
        return folder
    return make


def row(folder: str, **fields):
    return {"id": ID, "title": "Import", "date": "2026-01-01T10:10:10", "audioPath": f"{folder}{AUDIO}",
            "transcriptPath": f"{folder}{TRANSCRIPT}", "transcriptionStatus": "completed", **fields}


def scan(folder: Path):
    manager = MeetingManager(str(folder))
    manager.scan_and_sync_recordings()
    return [item["id"] for item in manager.list_meetings()]


@pytest.mark.parametrize("old_folder", ["/home/old/recordings/", "C:\\Users\\old\\recordings\\"])
def test_a_saved_import_of_a_library_that_was_moved_keeps_its_files(library, old_folder):
    folder = library(row(old_folder))
    assert ID in scan(folder)
    assert (folder / AUDIO).read_bytes() == b"import"
    assert (folder / TRANSCRIPT).read_text(encoding="utf-8") == "words"
    assert not (folder / f".meeting-import-{ID}").exists(), "the import is settled"


def test_a_transcript_that_a_recording_uses_is_no_leftover_of_an_import(library):
    folder = library(row("/elsewhere/", id="20260102_101010", audioPath="/elsewhere/other.opus"))
    scan(folder)
    assert (folder / TRANSCRIPT).read_text(encoding="utf-8") == "words"
    assert (folder / AUDIO).read_bytes() == b"import"


def test_an_import_that_was_never_saved_goes(library):
    folder = library(row("/elsewhere/", id="20260102_101010", audioPath="/elsewhere/a.opus", transcriptPath="/elsewhere/a.md"))
    assert scan(folder) == ["20260102_101010"]
    assert not (folder / AUDIO).exists() and not (folder / TRANSCRIPT).exists()


def test_an_unreadable_record_of_doubt_keeps_the_files_of_an_import(library):
    folder = library(row("/elsewhere/", id="20260102_101010", audioPath="/elsewhere/a.opus", transcriptPath="/elsewhere/a.md"))
    (folder / DOUBT_FILE).write_bytes(b"\xff{broken")
    scan(folder)
    scan(folder)
    assert (folder / AUDIO).read_bytes() == b"import"
    assert (folder / TRANSCRIPT).read_text(encoding="utf-8") == "words"
