"""An entry of Recently Deleted goes only when all it holds lies in the recordings folder, and a delete or a
restore never takes the files of another recording."""

from __future__ import annotations

import ctypes
import json
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from meetings import recently_deleted as rd
from meetings import recently_deleted_settle as settle
from meetings.recently_deleted_clock import CLOCK_FILENAME
from test_recently_deleted_library import (  # noqa: F401 - ``folder`` is a fixture
    AUDIO, ID, OTHER, TRANSCRIPT, PowerCut, folder, manager_of, media, refuse_rename, row, scan, write_list,
)
from test_recently_deleted_second_action import (
    check, cut_off_restore, failed_delete, listed, rows_of, trash_of,
)

WORDS = f"words of {ID}"
PENDING = "Transcription pending."


def delete(folder: Path, meeting_id=ID) -> str:
    return manager_of(folder).delete_recording(meeting_id)["token"]


def stop_at(step: str, work, *args):
    def cut(name):
        if name == step:
            raise PowerCut
    with pytest.raises(PowerCut):
        work(*args, on_step=cut)


def test_deleting_for_good_does_not_follow_a_link_in_the_entry(folder, tmp_path):
    token = delete(folder)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "unrelated.opus").write_bytes(b"not deleted")
    link = trash_of(folder) / token / "link"
    if sys.platform == "win32":  # A junction. ``os.walk`` goes into one, and not into a symbolic link.
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(outside)], check=True, capture_output=True)
    else:
        link.symlink_to(outside, target_is_directory=True)
    (trash_of(folder) / token / "folder").mkdir()
    (trash_of(folder) / token / "folder" / "note.txt").write_text("inside", encoding="utf-8")
    assert manager_of(folder).delete_recently_deleted([token])["deleted"] == [token]
    assert (outside / "unrelated.opus").read_bytes() == b"not deleted"
    assert [path.name for path in trash_of(folder).iterdir()] == [CLOCK_FILENAME]


@pytest.mark.parametrize("key, name", [("audioPath", AUDIO), ("transcriptPath", TRANSCRIPT)])
def test_an_older_list_put_back_gets_the_last_copy_of_a_shared_file(folder, key, name):
    write_list(folder, row(folder, ID), row(folder, OTHER, **{key: str(folder / name)}))
    before = (folder / "meetings.json").read_bytes()
    content = (folder / name).read_bytes()
    delete(folder)
    manager_of(folder).delete_recently_deleted([delete(folder, OTHER)])
    assert not (folder / name).exists()
    (folder / "meetings.json").write_bytes(before)
    scan(folder)
    assert (folder / name).read_bytes() == content


def test_an_entry_stays_whole_while_another_file_is_in_the_way(folder):
    before = (folder / "meetings.json").read_bytes()
    token = delete(folder)
    (folder / "meetings.json").write_bytes(before)
    (folder / TRANSCRIPT).write_text("other words", encoding="utf-8")
    scan(folder)
    assert (folder / AUDIO).read_bytes() == f"audio {ID}".encode(), "History gets what it lacks"
    assert [(item["token"], item["fileCount"]) for item in listed(folder)["entries"]] == [(token, 2)]


def listed_again_by_an_earlier_version(folder, monkeypatch, *, shared: bool) -> str:
    """The restore ends after the audio. That version lists it, and writes a transcript that says "pending"."""
    other = row(folder, OTHER, **({"transcriptPath": str(folder / TRANSCRIPT)} if shared else {}))
    write_list(folder, row(folder, ID), other)
    token = delete(folder)
    if shared:
        manager_of(folder).delete_recently_deleted([delete(folder, OTHER)])
    stop_at("file_restored", rd.restore_recently_deleted, manager_of(folder), trash_of(folder), token)
    (folder / TRANSCRIPT).write_text(PENDING, encoding="utf-8")
    found = {
        "id": ID, "title": "Found", "date": "2026-01-01T10:00:00", "audioPath": str(folder / AUDIO),
        "transcriptPath": str(folder / TRANSCRIPT), "transcriptionStatus": "pending",
    }
    write_list(folder, found, *(item for item in rows_of(folder).values()))
    return token


@pytest.mark.parametrize("shared", [False, True])
def test_a_transcript_of_an_earlier_version_does_not_replace_the_kept_one(folder, monkeypatch, shared):
    token = listed_again_by_an_earlier_version(folder, monkeypatch, shared=shared)
    for _ in range(2):
        scan(folder)
        entry = next(item for item in listed(folder)["entries"] if item["token"] == token)
        assert (entry["fileCount"], entry["hasTranscript"]) == (2, True), "it can be seen, and it is whole"
    assert (folder / AUDIO).read_bytes() == f"audio {ID}".encode()
    reply = manager_of(folder).restore_recently_deleted(token)
    restored = rows_of(folder)[reply["meetingId"]]
    assert Path(restored["audioPath"]).read_bytes() == f"audio {ID}".encode()
    assert Path(restored["transcriptPath"]).read_text(encoding="utf-8") == WORDS
    assert (folder / TRANSCRIPT).read_text(encoding="utf-8") == PENDING


def test_deleting_what_an_earlier_version_listed_again_keeps_both_whole(folder, monkeypatch):
    listed_again_by_an_earlier_version(folder, monkeypatch, shared=False)
    delete(folder)
    scan(folder)
    assert [item["fileCount"] for item in listed(folder)["entries"]] == [2, 2]


def short_name_of(path: Path) -> Path:
    if sys.platform != "win32":
        pytest.skip("only Windows gives a file a second, short name")
    text = ctypes.create_unicode_buffer(2048)
    ctypes.windll.kernel32.GetShortPathNameW(str(path), text, len(text))
    if Path(text.value).name.casefold() == path.name.casefold():
        pytest.skip("this disk gives no short names")
    return path.with_name(Path(text.value).name)


def test_a_short_file_name_counts_as_the_file_it_names(folder):
    audio = folder / "a long name of a recording.wav"
    audio.write_bytes(b"long")
    write_list(folder, row(folder, ID, audioPath=str(audio)), row(folder, OTHER, audioPath=str(short_name_of(audio))))
    manager_of(folder).delete_recently_deleted([delete(folder)])
    assert audio.read_bytes() == b"long", "the other recording plays it"


def test_undoing_a_restore_leaves_the_files_of_a_library_that_was_moved(folder, monkeypatch):
    before = media(folder)
    token = cut_off_restore(monkeypatch, folder)
    elsewhere = folder.parent / "old place"
    found = dict(rows_of(folder)[OTHER], id=ID, date="2026-01-01T10:00:01",
                 audioPath=str(elsewhere / AUDIO), transcriptPath=str(elsewhere / TRANSCRIPT))
    write_list(folder, found, rows_of(folder)[OTHER])
    scan(folder)
    assert media(folder) == before
    assert next(item["fileCount"] for item in listed(folder)["entries"] if item["token"] == token) == 2


@pytest.mark.parametrize("change", ["left out", "twice"])
def test_a_restore_file_that_does_not_name_every_file_once_is_damaged(folder, monkeypatch, change):
    token = cut_off_restore(monkeypatch, folder, save_first=True)
    path = trash_of(folder) / token / "restore.json"
    marker = json.loads(path.read_text(encoding="utf-8"))
    marker["fileMap"] = marker["fileMap"][:1] * (2 if change == "twice" else 1)
    path.write_text(json.dumps(marker), encoding="utf-8")
    (folder / TRANSCRIPT).replace(trash_of(folder) / token / "2.md")
    scan(folder)
    assert (trash_of(folder) / token / "2.md").read_text(encoding="utf-8") == WORDS
    assert [item["token"] for item in listed(folder)["unreadable"]] == [token]


# --- A delete that must wait ------------------------------------------------------------------------


@pytest.mark.parametrize("held", ["entry.json", "restore.json"])
def test_a_delete_waits_for_an_entry_that_is_in_use(folder, monkeypatch, held):
    before = media(folder)
    if held == "entry.json":
        first = failed_delete(folder, monkeypatch)
    else:
        first = cut_off_restore(monkeypatch, folder, save_first=True)
        (folder / TRANSCRIPT).replace(trash_of(folder) / first / "2.md")
    real = Path.read_bytes

    def read_bytes(path):
        if path.name == held:
            raise PermissionError("in use")
        return real(path)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "read_bytes", read_bytes)
        with pytest.raises(PermissionError):
            manager_of(folder).delete_recording(ID)
        assert manager_of(folder).delete_recording(OTHER)["deleted"] is True, "a whole recording need not wait"
    token = delete(folder)
    assert {item["token"]: item["fileCount"] for item in listed(folder)["entries"]}[token] == 2
    assert manager_of(folder).restore_recently_deleted(token)["success"] is True
    assert {name: content for name, content in media(folder).items()} == {
        name: content for name, content in before.items() if ID in name}


def test_a_delete_beside_a_damaged_row_joins_a_recording_that_was_split(folder, monkeypatch):
    failed_delete(folder, monkeypatch)
    write_list(folder, *rows_of(folder).values(), None)
    token = delete(folder)
    assert [(item["token"], item["fileCount"]) for item in listed(folder)["entries"]] == [(token, 2)]


def test_a_delete_waits_while_an_earlier_entry_still_holds_a_file(folder, monkeypatch):
    write_list(folder, row(folder, ID), row(folder, OTHER, transcriptPath=str(folder / TRANSCRIPT)))
    first = delete(folder)
    with monkeypatch.context() as patch:
        refuse_rename(patch, lambda source, target: source.name == first)
        assert manager_of(folder).restore_recently_deleted(first)["success"] is True
        with pytest.raises(PermissionError):
            manager_of(folder).delete_recording(ID)
    token = delete(folder)
    assert [(item["token"], item["fileCount"]) for item in listed(folder)["entries"]] == [(token, 2)]


# --- A file that was missing at the delete ----------------------------------------------------------


@pytest.mark.parametrize("place", ["here", "a moved library"])
def test_a_recording_without_audio_does_not_get_that_of_another(folder, place):
    audio = (folder if place == "here" else folder.parent / "old place") / "interview.opus"
    write_list(folder, row(folder, ID, audioPath=str(audio)), rows_of(folder)[OTHER])
    (folder / AUDIO).unlink()
    token = delete(folder)
    (folder / "interview.opus").write_bytes(b"another")
    reply = manager_of(folder).restore_recently_deleted(token)
    assert (reply["success"], reply["filesRenamed"]) == (True, True)
    restored = rows_of(folder)[ID]
    assert not Path(restored["audioPath"]).exists()
    assert Path(restored["transcriptPath"]).read_text(encoding="utf-8") == WORDS


def test_a_missing_file_does_not_get_the_new_name_of_another(folder):
    (folder / "sub").mkdir()
    missing = row(folder, ID, audioPath=str(folder / "sub" / "talk.opus"))
    other = row(folder, OTHER, audioPath=str(folder / "talk.opus"))
    (folder / "talk.opus").write_bytes(b"another")
    write_list(folder, missing, other)
    token = delete(folder)
    write_list(folder, row(folder, ID, date="2026-02-03T10:00:00"), other)
    reply = manager_of(folder).restore_recently_deleted(token)
    assert reply["idChanged"] is True
    assert not Path(rows_of(folder)[reply["meetingId"]]["audioPath"]).exists()


def test_an_empty_path_in_the_row_renames_nothing(folder):
    write_list(folder, row(folder, ID, transcriptPath="", captionsPath=""), rows_of(folder)[OTHER])
    assert manager_of(folder).restore_recently_deleted(delete(folder))["filesRenamed"] is False


# --- The clock --------------------------------------------------------------------------------------


@pytest.mark.parametrize("cause", ["entry in use", "restore cut off", "start lost"])
def test_a_wrong_clock_takes_no_time_from_an_entry_that_a_look_could_not_judge(folder, monkeypatch, cause):
    now = datetime.now(timezone.utc)
    ahead = now + timedelta(days=365)
    if cause == "restore cut off":
        token = cut_off_restore(monkeypatch, folder)
        check(folder, ahead)
        scan(folder)
    else:
        token = delete(folder)
        with monkeypatch.context() as patch:
            real = rd.read_entry_file
            patch.setattr(rd, "read_entry_file", lambda path, name: (
                (None, "no-access") if path.name == token else real(path, name)))
            check(folder, ahead)
    if cause == "start lost":
        path = trash_of(folder) / CLOCK_FILENAME
        path.write_text(json.dumps(dict(json.loads(path.read_text(encoding="utf-8")), clockStart={})), encoding="utf-8")
    for day in range(363, 380):
        assert check(folder, now + timedelta(days=day)) == []


def test_the_settling_reads_no_bytes_of_a_recording_that_is_only_deleted(folder, monkeypatch):
    delete(folder)
    monkeypatch.setattr(settle, "same_bytes", lambda *_paths: pytest.fail("each scan would read all the audio"))
    assert scan(folder) == [OTHER]
    assert len(listed(folder)["entries"]) == 1
