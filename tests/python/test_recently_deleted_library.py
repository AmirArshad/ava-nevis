"""Recently Deleted as the app uses it: through the manager, its scan, the search index and the command line."""

from __future__ import annotations

import errno
import json
import os
import subprocess
import sys
from datetime import datetime
from pathlib import Path

import pytest

from backend.meeting_manager import MeetingManager
from meetings import recently_deleted as rd
from no_waits import skip_waits
from search.history_index import rebuild_history_index, search_history_index

ID = "20260101_100000"
OTHER = "20260102_100000"
AUDIO = f"meeting_{ID}.opus"
TRANSCRIPT = f"meeting_{ID}.md"
BACKEND = Path(__file__).resolve().parents[2] / "backend"


class PowerCut(BaseException):
    """Ends the work like a killed process: no ``except Exception`` may tidy up after it."""


@pytest.fixture
def folder(tmp_path, monkeypatch):
    skip_waits(monkeypatch)
    recordings = tmp_path / "recordings"
    recordings.mkdir()
    write_list(recordings, row(recordings, ID), row(recordings, OTHER))
    return recordings


def row(folder: Path, meeting_id: str, **fields):
    audio, transcript = folder / f"meeting_{meeting_id}.opus", folder / f"meeting_{meeting_id}.md"
    audio.write_bytes(f"audio {meeting_id}".encode())
    transcript.write_text(f"words of {meeting_id}", encoding="utf-8")
    return {
        "id": meeting_id, "title": f"Title {meeting_id}", "date": "2026-01-01T10:00:00", "duration": 5,
        "audioPath": str(audio), "transcriptPath": str(transcript), "transcriptionStatus": "completed", **fields,
    }


def write_list(folder: Path, *rows):
    (folder / "meetings.json").write_text(json.dumps(rows), encoding="utf-8")


def manager_of(folder: Path) -> MeetingManager:
    return MeetingManager(str(folder))


def scan(folder: Path):
    manager = manager_of(folder)
    manager.scan_and_sync_recordings()
    return sorted(item["id"] for item in manager.list_meetings())


def kept(folder: Path):
    return [entry["recordingId"] for entry in rd.list_recently_deleted(folder.parent / "recently-deleted")["entries"]]


def media(folder: Path):
    return {path.name: path.read_bytes() for path in folder.glob("meeting_*")}


def refuse_rename(monkeypatch, refused, error=PermissionError("in use")):
    """``refused(source, target)`` says which renames fail."""
    real = os.rename

    def rename(source, target, *args, **kwargs):
        if refused(Path(source), Path(target)):
            raise error
        return real(source, target, *args, **kwargs)

    monkeypatch.setattr(os, "rename", rename)


def cut_off(monkeypatch, manager, work, *, save_first=False):
    """Ends ``work`` at the save of the list."""
    save = manager._save_meetings_unlocked

    def cut(rows):
        if save_first:
            save(rows)
        raise PowerCut

    with monkeypatch.context() as patch:
        patch.setattr(manager, "_save_meetings_unlocked", cut)
        with pytest.raises(PowerCut):
            work()


def link_folder(link: Path, target: Path):
    try:
        link.symlink_to(target, target_is_directory=True)
    except OSError:
        if sys.platform != "win32":
            pytest.skip("this account may not make links")
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], check=True, capture_output=True)


# --- No file is lost when one cannot be moved -------------------------------------------------------


def test_a_file_that_cannot_go_back_is_kept_and_the_next_scan_puts_it_back(folder, monkeypatch):
    before = media(folder)
    with monkeypatch.context() as patch:
        # The audio is moved, the transcript is in use, and then the audio cannot go back either.
        refuse_rename(patch, lambda source, target: source.name == TRANSCRIPT or target.name == AUDIO)
        with pytest.raises(PermissionError):
            manager_of(folder).delete_recording(ID)
    assert not (folder / AUDIO).exists()
    assert scan(folder) == [ID, OTHER]
    assert media(folder) == before
    assert kept(folder) == []


def test_a_restore_that_cannot_be_undone_is_undone_by_the_next_scan(folder, monkeypatch):
    before = media(folder)
    token = manager_of(folder).delete_recording(ID)["token"]
    entry = folder.parent / "recently-deleted" / token
    with monkeypatch.context() as patch:
        # The audio is back, the transcript is refused, and then the audio cannot return to the entry.
        refuse_rename(patch, lambda source, target: target.name == TRANSCRIPT or source.name == AUDIO)
        assert manager_of(folder).restore_recently_deleted(token)["success"] is False
    assert (folder / AUDIO).exists() and (entry / "restore.json").exists()
    assert scan(folder) == [OTHER], "the audio alone is no new recording"
    assert not (folder / AUDIO).exists()
    assert manager_of(folder).restore_recently_deleted(token)["success"] is True
    assert media(folder) == before


def test_a_restored_recording_is_not_listed_while_its_entry_cannot_be_removed(folder, monkeypatch):
    token = manager_of(folder).delete_recording(ID)["token"]
    trash = folder.parent / "recently-deleted"
    with monkeypatch.context() as patch:
        refuse_rename(patch, lambda _source, target: target.name.endswith(".removing"))
        assert manager_of(folder).restore_recently_deleted(token)["success"] is True
    assert (trash / token / "entry.json").is_file()
    assert rd.list_recently_deleted(trash, folder)["entries"] == []
    assert scan(folder) == [ID, OTHER]
    assert not (trash / token).exists()


def test_one_entry_that_cannot_be_settled_stops_neither_the_others_nor_the_scan(folder, monkeypatch):
    before = media(folder)
    manager = manager_of(folder)
    cut_off(monkeypatch, manager, lambda: manager.delete_recording(ID))
    with monkeypatch.context() as patch:
        refuse_rename(patch, lambda _source, target: target.name == AUDIO)  # The second delete settles the first.
        cut_off(monkeypatch, manager, lambda: manager.delete_recording(OTHER))
    with monkeypatch.context() as patch:
        refuse_rename(patch, lambda _source, target: target.name == AUDIO)
        scan(folder)
        assert sorted(media(folder)) == [f"meeting_{OTHER}.md", f"meeting_{OTHER}.opus"]
    assert scan(folder) == [ID, OTHER]
    assert media(folder) == before


def test_another_file_in_the_place_of_a_kept_one_stays_and_so_does_the_kept_one(folder, monkeypatch):
    manager = manager_of(folder)
    cut_off(monkeypatch, manager, lambda: manager.delete_recording(ID))
    (folder / TRANSCRIPT).write_text("newer", encoding="utf-8")
    scan(folder)
    assert (folder / TRANSCRIPT).read_text(encoding="utf-8") == "newer"
    stored = [path.read_bytes() for path in (folder.parent / "recently-deleted").rglob("*.md")]
    assert stored == [f"words of {ID}".encode()]


def test_a_delete_that_was_cut_off_before_its_entry_was_written_leaves_nothing(folder, monkeypatch):
    before = media(folder)

    def cut(*_args):
        raise PowerCut

    with monkeypatch.context() as patch:
        patch.setattr(rd, "atomic_write_json", cut)
        with pytest.raises(PowerCut):
            manager_of(folder).delete_recording(ID)
    trash = folder.parent / "recently-deleted"
    (entry,) = trash.iterdir()
    (entry / ".rd.abc.tmp").write_text("{", encoding="utf-8")
    assert scan(folder) == [ID, OTHER]
    assert list(trash.iterdir()) == []
    assert media(folder) == before


# --- Folders on other disks -------------------------------------------------------------------------


def test_a_library_whose_recordings_folder_is_a_link(folder, tmp_path):
    before = media(folder)
    home = tmp_path / "profile"
    home.mkdir()
    link_folder(home / "recordings", folder)
    linked = home / "recordings"
    token = manager_of(linked).delete_recording(ID)["token"]
    assert (home / "recently-deleted" / token / "entry.json").is_file()
    assert scan(linked) == [OTHER]
    assert manager_of(linked).restore_recently_deleted(token)["success"] is True
    assert media(folder) == before


def test_a_restored_recording_plays_after_the_linked_folder_moves(folder, tmp_path):
    home = tmp_path / "profile"
    home.mkdir()
    linked = home / "recordings"
    link_folder(linked, folder)
    write_list(folder, row(linked, ID), row(linked, OTHER))
    token = manager_of(linked).delete_recording(ID)["token"]
    assert manager_of(linked).restore_recently_deleted(token)["success"] is True
    restored = next(item for item in json.loads((folder / "meetings.json").read_text(encoding="utf-8")) if item["id"] == ID)
    assert restored["audioPath"] == str(linked / AUDIO)
    assert restored["transcriptPath"] == str(linked / TRANSCRIPT)


@pytest.fixture
def two_disks(monkeypatch):
    """No rename between the recordings and Recently Deleted, as between two disks."""
    def between(source, target):
        return ("recently-deleted" in source.parts) != ("recently-deleted" in target.parts)

    refuse_rename(monkeypatch, between, OSError(errno.EXDEV, "cross-device link"))


@pytest.mark.usefixtures("two_disks")
def test_a_delete_and_a_restore_between_two_disks(folder):
    before = media(folder)
    token = manager_of(folder).delete_recording(ID)["token"]
    assert scan(folder) == [OTHER]
    assert AUDIO not in media(folder)
    assert manager_of(folder).restore_recently_deleted(token)["success"] is True
    assert media(folder) == before


@pytest.mark.usefixtures("two_disks")
@pytest.mark.parametrize("work", ["delete", "restore"])
def test_a_move_between_two_disks_that_is_cut_off_after_the_copy(folder, monkeypatch, work):
    before = media(folder)
    token = manager_of(folder).delete_recording(ID)["token"] if work == "restore" else None
    real = Path.unlink

    def cut(self, *args, **kwargs):
        if self.suffix == ".opus":
            raise PowerCut
        return real(self, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", cut)
        with pytest.raises(PowerCut):
            manager = manager_of(folder)
            manager.restore_recently_deleted(token) if token else manager.delete_recording(ID)
    assert (folder / AUDIO).exists(), "both are there for a moment"
    assert scan(folder) == ([OTHER] if token else [ID, OTHER])
    if token:
        assert AUDIO not in media(folder)
        assert manager_of(folder).restore_recently_deleted(token)["success"] is True
    assert media(folder) == before
    assert kept(folder) == []


def test_unfinished_copies_go_with_the_next_scan(folder):
    manager_of(folder).delete_recording(ID)
    left = [folder / ".rd-copy.abc.tmp", folder.parent / "recently-deleted" / ".rd.abc.tmp"]
    for path in left:
        path.write_bytes(b"half")
    scan(folder)
    assert not any(path.exists() for path in left)


# --- A list that is empty or damaged ----------------------------------------------------------------


@pytest.mark.parametrize("list_text", ["[]", "{broken"])
def test_the_files_of_a_cut_off_restore_are_no_new_recording_beside_a_lost_list(folder, monkeypatch, list_text):
    token = manager_of(folder).delete_recording(ID)["token"]
    manager = manager_of(folder)
    cut_off(monkeypatch, manager, lambda: manager.restore_recently_deleted(token))
    assert (folder / AUDIO).exists()
    (folder / "meetings.json").write_text(list_text, encoding="utf-8")
    assert scan(folder) == [OTHER], "the other one is found by its files"
    assert scan(folder) == [OTHER]
    assert kept(folder) == [ID]
    assert manager_of(folder).restore_recently_deleted(token)["success"] is True
    assert scan(folder) == [ID, OTHER]


@pytest.mark.parametrize("work", ["delete", "restore"])
def test_a_list_with_a_damaged_row_is_saved_before_anything_moves(folder, monkeypatch, work):
    before = media(folder)
    token = manager_of(folder).delete_recording(ID)["token"] if work == "restore" else None
    rows = json.loads((folder / "meetings.json").read_bytes())
    write_list(folder, None, *rows)
    damaged = (folder / "meetings.json").read_bytes()
    manager = manager_of(folder)
    saves = []
    save = manager._save_meetings_unlocked

    def cut_second(new_rows):
        if saves:
            raise PowerCut
        saves.append(new_rows)
        save(new_rows)

    with monkeypatch.context() as patch:
        patch.setattr(manager, "_save_meetings_unlocked", cut_second)
        with pytest.raises(PowerCut):
            manager.restore_recently_deleted(token) if token else manager.delete_recording(ID)
    assert damaged in [path.read_bytes() for path in folder.glob("meetings.corrupt.*.json")]
    assert scan(folder) == ([OTHER] if token else [ID, OTHER])
    if token:
        assert manager_of(folder).restore_recently_deleted(token)["success"] is True
    assert media(folder) == before


# --- IDs --------------------------------------------------------------------------------------------


def test_a_new_recording_does_not_take_the_id_of_a_deleted_one(folder, monkeypatch):
    class SameSecond(datetime):
        @classmethod
        def now(cls, tz=None):
            return cls(2026, 1, 1, 10, 0, 0, tzinfo=tz)

    monkeypatch.setattr("backend.meeting_manager.datetime", SameSecond)
    manager = manager_of(folder)
    manager.delete_recording(ID)
    audio, transcript = folder / "new.opus", folder / "new.md"
    audio.write_bytes(b"new")
    transcript.write_text("new", encoding="utf-8")
    assert manager.add_meeting(str(audio), str(transcript), 1)["id"] == f"{ID}_1"


def test_a_scanned_file_does_not_take_the_id_of_a_deleted_one(folder):
    token = manager_of(folder).delete_recording(ID)["token"]
    (folder / AUDIO).write_bytes(b"put there by hand")
    found = scan(folder)
    assert len(found) == 2 and ID not in found
    restored = manager_of(folder).restore_recently_deleted(token)
    assert restored["success"] is True
    assert (folder / AUDIO).read_bytes() == b"put there by hand"
    assert len(scan(folder)) == 3


# --- Search -----------------------------------------------------------------------------------------


def test_search_does_not_find_a_deleted_recording_and_finds_a_restored_one(folder, tmp_path):
    index = tmp_path / "index.sqlite"

    def found():
        rebuild_history_index(folder, index)
        return ID in json.dumps(search_history_index(folder, index, query="words"))

    assert found()
    token = manager_of(folder).delete_recording(ID)["token"]
    assert not found()
    manager_of(folder).restore_recently_deleted(token)
    assert found()


# --- The command line -------------------------------------------------------------------------------


def command(folder: Path, *args):
    """The one object that the app reads."""
    done = subprocess.run(
        [sys.executable, "-m", "meeting_manager", "--recordings-dir", str(folder), *args],
        cwd=BACKEND, capture_output=True, text=True, encoding="utf-8", timeout=60,
    )
    assert done.returncode == 0, done.stderr
    return json.loads(done.stdout)


def test_the_commands_in_the_order_of_the_app(folder):
    token = command(folder, "delete", ID)["token"]
    assert [entry["token"] for entry in command(folder, "list-recently-deleted")["entries"]] == [token]
    assert command(folder, "check-recently-deleted") == {"ran": True, "purged": [], "filesLeft": 0}
    restored = command(folder, "restore-recently-deleted", token)
    assert (restored["success"], restored["meetingId"], restored["idChanged"]) == (True, ID, False)
    again = command(folder, "delete", ID)["token"]
    assert command(folder, "delete-recently-deleted", again, "aaaaaaaaaaaa") == {
        "success": True, "deleted": [again], "missing": ["aaaaaaaaaaaa"], "failed": [], "filesLeft": 0}
    assert command(folder, "list-recently-deleted")["entries"] == []
    assert command(folder, "restore-recently-deleted", again)["code"] == "ENTRY_NOT_FOUND"
    assert scan(folder) == [OTHER]


def test_the_list_command_makes_nothing(tmp_path):
    folder = tmp_path / "library" / "recordings"
    assert command(folder, "list-recently-deleted")["entries"] == []
    assert list(tmp_path.iterdir()) == []


def test_an_entry_that_lost_its_record_keeps_its_audio(folder):
    token = manager_of(folder).delete_recording(ID)["token"]
    entry = folder.parent / "recently-deleted" / token
    (entry / "entry.json").unlink()
    (entry / ".rd.half.tmp").write_bytes(b"{")
    before = {path.name: path.read_bytes() for path in entry.iterdir() if path.suffix != ".tmp"}
    assert before
    for _ in range(2):
        scan(folder)
        manager_of(folder).check_recently_deleted()
    assert {path.name: path.read_bytes() for path in entry.iterdir() if path.suffix != ".tmp"} == before
