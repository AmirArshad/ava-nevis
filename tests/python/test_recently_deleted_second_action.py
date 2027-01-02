"""Recently Deleted when something comes on top of an action that was cut off: a second action, a visit to an
earlier version, a wrong clock, or a file that the app did not write."""

from __future__ import annotations

import json
import os
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from meetings import recently_deleted as rd
from meetings import store as meeting_store
from test_recently_deleted_library import (  # noqa: F401 - ``folder`` is a fixture
    AUDIO, ID, OTHER, TRANSCRIPT, cut_off, folder, kept, manager_of, media, refuse_rename, row, scan, write_list,
)

DAY = timedelta(days=1)


def rows_of(folder: Path):
    return {item["id"]: item for item in json.loads((folder / "meetings.json").read_text(encoding="utf-8"))}


def trash_of(folder: Path) -> Path:
    return folder.parent / "recently-deleted"


def listed(folder: Path, **options):
    return rd.list_recently_deleted(trash_of(folder), folder, **options)


def cut_off_restore(monkeypatch, folder: Path, meeting_id=ID, *, save_first=False) -> str:
    """Deletes a recording and ends its restore at the save. The files are back in ``recordings/``."""
    token = manager_of(folder).delete_recording(meeting_id)["token"]
    manager = manager_of(folder)
    cut_off(monkeypatch, manager, lambda: manager.restore_recently_deleted(token), save_first=save_first)
    return token


def check(folder: Path, when: datetime):
    return rd.purge_due_entries(manager_of(folder), trash_of(folder), clock=lambda: when)["purged"]


def check_for_days(folder: Path, days: int):
    """A look each day from now on, as the app makes them."""
    start = datetime.now(timezone.utc)
    return [token for day in range(days) for token in check(folder, start + day * DAY)]


# --- What a listed recording uses is never taken away -----------------------------------------------


def test_a_recording_that_an_earlier_version_listed_again_keeps_its_files(folder, monkeypatch):
    before = media(folder)
    token = cut_off_restore(monkeypatch, folder)
    # The earlier version finds the audio and lists it with the time in whole seconds.
    found = dict(row(folder, ID), date="2026-01-01T10:00:01", title="Named there")
    write_list(folder, found, rows_of(folder)[OTHER])

    assert scan(folder) == [ID, OTHER]
    assert media(folder) == before
    entry = next(item for item in listed(folder)["entries"] if item["token"] == token)
    assert entry["fileCount"] == 2, "the deleted recording is whole too"
    assert check_for_days(folder, 33) == [token]
    assert media(folder) == before


def test_a_transcript_that_another_restored_recording_uses_is_not_taken_back(folder, monkeypatch):
    shared = folder / TRANSCRIPT
    write_list(folder, row(folder, ID), row(folder, OTHER, transcriptPath=str(shared)))
    tokens = [manager_of(folder).delete_recording(name)["token"] for name in (ID, OTHER)]
    # A third recording, so that the list decides.
    write_list(folder, row(folder, "20260103_100000"))
    shared.unlink(missing_ok=True)
    manager = manager_of(folder)
    cut_off(monkeypatch, manager, lambda: manager.restore_recently_deleted(tokens[0]))
    assert manager_of(folder).restore_recently_deleted(tokens[1])["success"] is True

    scan(folder)
    assert Path(rows_of(folder)[OTHER]["transcriptPath"]).read_text(encoding="utf-8") == f"words of {ID}"
    assert manager_of(folder).restore_recently_deleted(tokens[0])["success"] is True
    assert Path(rows_of(folder)[ID]["transcriptPath"]).read_text(encoding="utf-8") == f"words of {ID}"


def test_a_shared_transcript_that_the_list_names_is_not_taken_back(folder, monkeypatch):
    write_list(folder, row(folder, ID), row(folder, OTHER, transcriptPath=str(folder / TRANSCRIPT)))
    token = manager_of(folder).delete_recording(ID)["token"]
    (folder / TRANSCRIPT).unlink()
    manager = manager_of(folder)
    cut_off(monkeypatch, manager, lambda: manager.restore_recently_deleted(token))
    scan(folder)
    assert (folder / TRANSCRIPT).read_text(encoding="utf-8") == f"words of {ID}", "the other recording uses it"
    assert (trash_of(folder) / token / "2.md").exists()


def test_the_check_by_age_keeps_an_entry_when_the_listed_recording_misses_its_audio(folder):
    token = manager_of(folder).delete_recording(ID)["token"]
    again = dict(row(folder, ID), date="2026-01-01T10:00:01")
    (folder / AUDIO).unlink()
    write_list(folder, again, rows_of(folder)[OTHER])
    assert check_for_days(folder, 40) == []
    assert (trash_of(folder) / token / "1.opus").exists()


# --- A second action before the scan ----------------------------------------------------------------


def failed_delete(folder, monkeypatch):
    """The audio is moved, the transcript is in use, and then the audio cannot go back either."""
    with monkeypatch.context() as patch:
        refuse_rename(patch, lambda source, target: source.name == TRANSCRIPT or target.name == AUDIO)
        with pytest.raises(PermissionError):
            manager_of(folder).delete_recording(ID)
    return next(path.name for path in trash_of(folder).iterdir() if path.is_dir())


def test_a_delete_after_a_failed_one_keeps_the_recording_in_one_entry(folder, monkeypatch):
    before = media(folder)
    failed_delete(folder, monkeypatch)
    token = manager_of(folder).delete_recording(ID)["token"]
    entries = listed(folder)["entries"]
    assert [(item["token"], item["fileCount"]) for item in entries] == [(token, 2)]
    assert manager_of(folder).restore_recently_deleted(token)["success"] is True
    assert media(folder) == before


def test_a_second_delete_is_refused_while_the_first_cannot_be_undone(folder, monkeypatch):
    before = media(folder)
    failed_delete(folder, monkeypatch)
    with monkeypatch.context() as patch:
        refuse_rename(patch, lambda source, target: target.name == AUDIO)
        with pytest.raises(PermissionError):
            manager_of(folder).delete_recording(ID)
    assert sum(path.is_dir() for path in trash_of(folder).iterdir()) == 1
    assert scan(folder) == [ID, OTHER]
    assert media(folder) == before


def test_what_goes_back_to_history_is_not_listed_and_not_restored_twice(folder, monkeypatch):
    before = media(folder)
    token = failed_delete(folder, monkeypatch)
    assert listed(folder)["entries"] == [], "History still has the recording"
    with monkeypatch.context() as patch:
        refuse_rename(patch, lambda source, target: target.name == AUDIO)
        assert manager_of(folder).restore_recently_deleted(token)["code"] == "FILE_IN_USE"
    assert manager_of(folder).restore_recently_deleted(token)["code"] == "ENTRY_NOT_FOUND"
    assert sorted(rows_of(folder)) == [ID, OTHER]
    assert media(folder) == before


def test_what_cannot_go_back_because_of_another_file_is_listed(folder, monkeypatch):
    token = failed_delete(folder, monkeypatch)
    another = bytes(reversed(f"audio {ID}".encode()))  # Only the content tells the two apart.
    (folder / AUDIO).write_bytes(another)
    assert [item["token"] for item in listed(folder)["entries"]] == [token]
    scan(folder)
    assert (folder / AUDIO).read_bytes() == another
    assert [item["token"] for item in listed(folder)["entries"]] == [token]


def test_an_entry_without_any_file_goes(folder, monkeypatch):
    first = manager_of(folder).delete_recording(ID)["token"]
    with monkeypatch.context() as patch:
        # The recording is back, and its entry is held open.
        refuse_rename(patch, lambda source, target: source.name == first)
        assert manager_of(folder).restore_recently_deleted(first)["success"] is True
        second = manager_of(folder).delete_recording(ID)["token"]
    scan(folder)
    assert [(item["token"], item["fileCount"]) for item in listed(folder)["entries"]] == [(second, 2)]
    assert not (trash_of(folder) / first).exists()


def test_the_list_names_a_transcript_only_when_its_file_is_there(folder):
    token = manager_of(folder).delete_recording(ID)["token"]
    assert listed(folder)["entries"][0]["hasTranscript"] is True
    (trash_of(folder) / token / "2.md").unlink()
    assert listed(folder)["entries"][0]["hasTranscript"] is False


def test_a_cut_off_restore_beside_an_empty_list_can_be_deleted_for_good(folder, monkeypatch):
    write_list(folder, row(folder, ID))
    (folder / f"meeting_{OTHER}.opus").unlink()
    (folder / f"meeting_{OTHER}.md").unlink()
    token = cut_off_restore(monkeypatch, folder)
    assert scan(folder) == []
    assert sorted(media(folder)) == [TRANSCRIPT, AUDIO], "an empty list decides nothing"
    entry = listed(folder)["entries"][0]
    assert (entry["fileCount"], entry["hasTranscript"]) == (2, True), "its files lie in recordings/ for now"
    reply = manager_of(folder).delete_recently_deleted([token])
    assert reply["deleted"] == [token]
    assert media(folder) == {} and kept(folder) == []


def test_a_restore_that_was_saved_is_finished_and_not_deleted(folder, monkeypatch):
    before = media(folder)
    token = cut_off_restore(monkeypatch, folder, save_first=True)
    reply = manager_of(folder).delete_recently_deleted([token])
    assert (reply["deleted"], reply["missing"]) == ([], [token])
    assert media(folder) == before and sorted(rows_of(folder)) == [ID, OTHER]


@pytest.mark.parametrize("list_text", ["[{", '[{"id": "20260102_100000"}, 5]'])
def test_a_damaged_list_neither_undoes_nor_deletes_a_cut_off_restore(folder, monkeypatch, list_text):
    token = cut_off_restore(monkeypatch, folder)
    before = media(folder)
    (folder / "meetings.json").write_text(list_text, encoding="utf-8")
    rd.settle_recently_deleted(manager_of(folder), trash_of(folder))
    reply = manager_of(folder).delete_recently_deleted([token])
    assert reply["deleted"] == [] and len(reply["failed"]) == 1
    assert media(folder) == before


def test_the_check_by_age_leaves_a_cut_off_restore(folder, monkeypatch):
    token = cut_off_restore(monkeypatch, folder)
    assert check_for_days(folder, 40) == []
    assert scan(folder) == [OTHER]
    assert manager_of(folder).restore_recently_deleted(token)["success"] is True
    assert (folder / AUDIO).exists() and (folder / TRANSCRIPT).exists()


def test_undoing_a_restore_leaves_another_file_of_that_name(folder, monkeypatch):
    write_list(folder, row(folder, ID), row(folder, OTHER, transcriptPath=str(folder / TRANSCRIPT)))
    token = manager_of(folder).delete_recording(ID)["token"]
    (folder / TRANSCRIPT).unlink()
    manager = manager_of(folder)
    cut_off(monkeypatch, manager, lambda: manager.restore_recently_deleted(token))
    (folder / TRANSCRIPT).write_text("other words", encoding="utf-8")
    write_list(folder, row(folder, "20260103_100000"))  # Nothing in the list names that transcript.
    scan(folder)
    assert (folder / TRANSCRIPT).read_text(encoding="utf-8") == "other words"
    assert (trash_of(folder) / token / "2.md").read_text(encoding="utf-8") == f"words of {ID}"


def test_finishing_a_restore_keeps_what_another_file_blocks(folder, monkeypatch):
    token = cut_off_restore(monkeypatch, folder, save_first=True)
    entry = trash_of(folder) / token
    shutil.move(folder / AUDIO, entry / "1.opus")
    (folder / AUDIO).write_bytes(b"another file")
    scan(folder)
    assert (entry / "1.opus").read_bytes() == f"audio {ID}".encode()
    assert (folder / AUDIO).read_bytes() == b"another file"


# --- An ID that was used again ----------------------------------------------------------------------


@pytest.mark.parametrize("change", ["date", "audio name", "audio size"])
def test_a_new_recording_under_the_id_of_a_deleted_one_changes_nothing(folder, change):
    token = manager_of(folder).delete_recording(ID)["token"]
    new = row(folder, ID)
    if change == "date":
        new["date"] = "2026-02-02T10:00:00"
    elif change == "audio name":
        new["audioPath"] = str(folder / "other name.opus")
        (folder / AUDIO).rename(folder / "other name.opus")
    else:
        (folder / AUDIO).write_bytes(b"a much longer other sound")
    write_list(folder, new, rows_of(folder)[OTHER])
    before = {path.name: path.read_bytes() for path in folder.iterdir() if path.suffix in (".opus", ".md")}
    scan(folder)
    assert {path.name: path.read_bytes() for path in folder.iterdir() if path.suffix in (".opus", ".md")} == before
    assert [(item["token"], item["fileCount"]) for item in listed(folder)["entries"]] == [(token, 2)]
    assert manager_of(folder).delete_recently_deleted([token])["deleted"] == [token]


def test_a_restore_does_not_take_the_id_that_another_entry_holds(folder):
    first = manager_of(folder).delete_recording(ID)["token"]
    follower = f"{ID}_1"
    again = row(folder, ID, date="2026-02-02T10:00:00")
    write_list(folder, again, row(folder, follower), rows_of(folder)[OTHER])
    manager_of(folder).delete_recording(follower)
    reply = manager_of(folder).restore_recently_deleted(first)
    assert reply["meetingId"] == f"{ID}_2"


# --- Files of the same name in two folders ----------------------------------------------------------


def test_a_restore_keeps_two_files_of_the_same_name_apart(folder):
    (folder / "sub").mkdir()
    mine, others = folder / "sub" / "talk.opus", folder / "talk.opus"
    mine.write_bytes(b"mine")
    others.write_bytes(b"others")
    first, second = row(folder, ID, audioPath=str(mine)), row(folder, OTHER, audioPath=str(others))
    write_list(folder, first, second)
    for name in (ID, OTHER):
        (folder / f"meeting_{name}.opus").unlink()
    token = manager_of(folder).delete_recording(ID)["token"]
    assert manager_of(folder).restore_recently_deleted(token)["success"] is True
    assert Path(rows_of(folder)[ID]["audioPath"]).read_bytes() == b"mine"
    assert Path(rows_of(folder)[OTHER]["audioPath"]).read_bytes() == b"others"


def test_a_restore_does_not_point_at_a_file_of_that_name_in_another_folder(folder):
    others = folder / "talk.opus"
    others.write_bytes(b"others")
    mine = row(folder, ID, audioPath=str(folder / "sub" / "talk.opus"))  # Its audio is gone already.
    write_list(folder, mine, row(folder, OTHER, audioPath=str(others)))
    for name in (ID, OTHER):
        (folder / f"meeting_{name}.opus").unlink()
    token = manager_of(folder).delete_recording(ID)["token"]
    assert manager_of(folder).restore_recently_deleted(token)["success"] is True
    restored = next(item for item in rows_of(folder).values() if item["title"] == mine["title"])
    assert Path(restored["audioPath"]) != others


# --- A ``restore.json`` that the app did not write --------------------------------------------------


def bad_marker(folder, token, items, restored=None):
    """``items``, and a sound one for each file of the entry that they do not name."""
    named = {item.get("storedName") for item in items if isinstance(item, dict)}
    sound = [{"storedName": name, "targetRelativePath": f"back-{name}", "shared": False}
             for name in ("1.opus", "2.md") if name not in named]
    data = {"schemaVersion": 1, "restoredRow": restored or {"id": "x"}, "fileMap": [*items, *sound]}
    (trash_of(folder) / token / "restore.json").write_text(json.dumps(data), encoding="utf-8")


@pytest.mark.parametrize("item", [
    "x",
    {"storedName": "1.opus"},
    {"storedName": "", "targetRelativePath": "got.opus", "shared": False},
    {"storedName": "../../outside/private.txt", "targetRelativePath": "got.txt", "shared": False},
    {"storedName": "entry.json", "targetRelativePath": "got.txt", "shared": False},
    {"storedName": "9.opus", "targetRelativePath": "got.opus", "shared": False},
    {"storedName": "1.opus", "targetRelativePath": "", "shared": False},
    {"storedName": "1.opus", "targetRelativePath": "meetings.json", "shared": False},
    {"storedName": "1.opus", "targetRelativePath": 5, "shared": False},
])
@pytest.mark.parametrize("listed_row", [True, False])
def test_a_wrong_restore_file_moves_nothing_and_stops_no_scan(folder, item, listed_row):
    outside = folder.parent / "outside"
    outside.mkdir()
    (outside / "private.txt").write_text("private", encoding="utf-8")
    token = manager_of(folder).delete_recording(ID)["token"]
    bad_marker(folder, token, [item], rows_of(folder)[OTHER] if listed_row else None)
    before = media(folder)

    assert scan(folder) == [OTHER]
    assert media(folder) == before and (outside / "private.txt").exists()
    assert {path.name for path in (trash_of(folder) / token).iterdir()} == {"1.opus", "2.md", "entry.json", "restore.json"}
    reply = listed(folder)
    assert reply["entries"] == []
    assert [(item["token"], item["reason"]) for item in reply["unreadable"]] == [(token, "damaged")]
    assert manager_of(folder).restore_recently_deleted(token)["code"] == "ENTRY_UNREADABLE"


def test_an_entry_whose_row_sits_in_a_damaged_list_stays_visible_and_counted(folder, monkeypatch):
    token = failed_delete(folder, monkeypatch)
    # Damage meetings.json while keeping the matching sound row intact.
    sound_rows = json.loads((folder / "meetings.json").read_text(encoding="utf-8"))
    (folder / "meetings.json").write_text(json.dumps([*sound_rows, "not-a-recording"]), encoding="utf-8")

    reply = listed(folder)
    assert [item["token"] for item in reply["entries"]] == [token]
    assert reply["totalBytes"] == reply["entries"][0]["sizeBytes"]


def test_a_missing_list_still_counts_files_of_a_cut_off_restore(folder, monkeypatch):
    token = cut_off_restore(monkeypatch, folder)
    (folder / "meetings.json").unlink()

    reply = listed(folder)
    assert len(reply["entries"]) == 1
    assert reply["entries"][0]["token"] == token
    assert reply["entries"][0]["fileCount"] == 2
    assert reply["entries"][0]["hasTranscript"] is True


@pytest.mark.parametrize("version, valid", [(True, False), (1.0, False), (1, True)])
def test_read_restore_marker_requires_integer_schema_version(folder, version, valid):
    from meetings.recently_deleted_settle import read_restore_marker

    token = manager_of(folder).delete_recording(ID)["token"]
    entry_dir = trash_of(folder) / token
    data = {
        "schemaVersion": version,
        "restoredRow": {"id": ID},
        "fileMap": [
            {"storedName": "1.opus", "targetRelativePath": AUDIO, "shared": False},
            {"storedName": "2.md", "targetRelativePath": TRANSCRIPT, "shared": False},
        ],
    }
    (entry_dir / "restore.json").write_text(json.dumps(data), encoding="utf-8")

    marker, exists = read_restore_marker(entry_dir)
    assert exists is True
    assert (marker is not None) is valid


@pytest.mark.parametrize("damage", ["bad-row", "invalid-json"])
def test_a_damaged_list_refuses_permanent_delete_of_a_failed_delete(folder, monkeypatch, damage):
    token = failed_delete(folder, monkeypatch)
    if damage == "bad-row":
        sound_rows = json.loads((folder / "meetings.json").read_text(encoding="utf-8"))
        (folder / "meetings.json").write_text(json.dumps([*sound_rows, "not-a-recording"]), encoding="utf-8")
    else:
        (folder / "meetings.json").write_text("[{", encoding="utf-8")

    single = rd.delete_permanently(manager_of(folder), trash_of(folder), token)
    assert single["success"] is False and single["code"] == "DELETE_FAILED"
    bulk = manager_of(folder).delete_recently_deleted([token])
    assert bulk["deleted"] == []
    assert [(item["token"], item["code"]) for item in bulk["failed"]] == [(token, "DELETE_FAILED")]
    assert (trash_of(folder) / token / "1.opus").read_bytes() == f"audio {ID}".encode()


def test_a_restore_file_with_duplicate_destinations_moves_nothing_and_is_damaged(folder):
    token = manager_of(folder).delete_recording(ID)["token"]
    bad_marker(
        folder,
        token,
        [
            {"storedName": "1.opus", "targetRelativePath": "same.opus", "shared": False},
            {"storedName": "2.md", "targetRelativePath": "same.opus", "shared": False},
        ],
        rows_of(folder)[OTHER],
    )
    before = media(folder)

    assert scan(folder) == [OTHER]
    assert media(folder) == before
    assert not (folder / "same.opus").exists()
    assert {path.name for path in (trash_of(folder) / token).iterdir()} == {"1.opus", "2.md", "entry.json", "restore.json"}
    assert [(item["token"], item["reason"]) for item in listed(folder)["unreadable"]] == [(token, "damaged")]


def test_finish_restore_keeps_entry_when_case_collision_leaves_a_file_behind(folder):
    token = manager_of(folder).delete_recording(ID)["token"]
    probe = folder / "CaseProbe.tmp"
    probe.write_bytes(b"a")
    case_insensitive = (folder / "caseprobe.tmp").exists()
    probe.unlink()
    if not case_insensitive:
        pytest.skip("filesystem is case-sensitive")

    bad_marker(
        folder,
        token,
        [
            {"storedName": "1.opus", "targetRelativePath": "same.opus", "shared": False},
            {"storedName": "2.md", "targetRelativePath": "SAME.OPUS", "shared": False},
        ],
        rows_of(folder)[OTHER],
    )
    scan(folder)
    assert (trash_of(folder) / token / "2.md").read_text(encoding="utf-8") == f"words of {ID}"


def test_a_symlinked_meetings_json_neither_hides_nor_allows_deleting_entries(folder, monkeypatch):
    token = failed_delete(folder, monkeypatch)
    target = folder.parent / "elsewhere.json"
    (folder / "meetings.json").rename(target)
    try:
        (folder / "meetings.json").symlink_to(target)
    except OSError:
        pytest.skip("this account may not make links")

    assert [item["token"] for item in listed(folder)["entries"]] == [token]
    single = rd.delete_permanently(manager_of(folder), trash_of(folder), token)
    assert single["success"] is False and single["code"] == "DELETE_FAILED"
    assert (trash_of(folder) / token / "1.opus").read_bytes() == f"audio {ID}".encode()


def test_a_restore_file_that_names_the_audio_of_another_recording_takes_nothing(folder):
    token = manager_of(folder).delete_recording(ID)["token"]
    (trash_of(folder) / token / "1.opus").unlink()
    others = f"meeting_{OTHER}.opus"
    bad_marker(folder, token, [{"storedName": "1.opus", "targetRelativePath": others, "shared": False}])
    scan(folder)
    assert (folder / others).read_bytes() == f"audio {OTHER}".encode()


@pytest.mark.parametrize("path", [
    "../x.opus", "/x.opus", "sub/../../x.opus", "sub//x.opus", "./x.opus", "a\0b.opus",
    # Elsewhere these are plain names inside the folder, see test_recently_deleted_names.py.
    *(["a:b.opus", "C:/x.opus", "sub\\x.opus"] if os.name == "nt" else []),
])
def test_a_path_that_leaves_the_folder_is_refused(folder, path):
    from meetings.recently_deleted_io import safe_child_path

    assert safe_child_path(folder, path) is None


def test_an_entry_that_raises_anything_stops_no_scan(folder, monkeypatch):
    manager = manager_of(folder)
    cut_off(monkeypatch, manager, lambda: manager.delete_recording(OTHER))
    (trash_of(folder) / "aaaaaaaaaaaa").mkdir()
    from meetings import recently_deleted_settle as settle

    real = settle.settle_entry

    def settle_entry(entry_dir, *args, **options):
        if entry_dir.name == "aaaaaaaaaaaa":
            raise KeyError("something else")
        return real(entry_dir, *args, **options)

    monkeypatch.setattr(settle, "settle_entry", settle_entry)
    assert scan(folder) == [ID, OTHER]
    assert (folder / f"meeting_{OTHER}.opus").exists()


def test_an_entry_file_that_is_a_link_is_not_read(folder):
    entry = trash_of(folder) / manager_of(folder).delete_recording(ID)["token"]
    (entry / "entry.json").rename(folder.parent / "elsewhere.json")
    try:
        (entry / "entry.json").symlink_to(folder.parent / "elsewhere.json")
    except OSError:
        pytest.skip("this account may not make links")
    assert [item["reason"] for item in listed(folder)["unreadable"]] == ["damaged"]


@pytest.mark.parametrize("write", ["entry", "copy"])
def test_a_file_is_on_disk_before_it_gets_its_name(tmp_path, monkeypatch, write):
    from meetings import recently_deleted_io as files

    steps = []
    real_flush, real_rename, real_replace = os.fsync, os.rename, files.transcript_captions.replace_with_retry
    monkeypatch.setattr(os, "fsync", lambda number: (steps.append("flush"), real_flush(number)))
    monkeypatch.setattr(os, "rename", lambda *names: (steps.append("name"), real_rename(*names)))
    monkeypatch.setattr(files.transcript_captions, "replace_with_retry",
                        lambda *names: (steps.append("name"), real_replace(*names)))
    if write == "entry":
        files.atomic_write_json(tmp_path, tmp_path / "entry.json", {})
    else:
        (tmp_path / "from").write_bytes(b"sound")
        files.copy_file_durable(tmp_path / "from", tmp_path / "to")
    assert steps[0] == "flush" and "name" in steps


# --- What the list tells, and what a save leaves ----------------------------------------------------


def test_the_list_gives_the_length_as_the_app_stores_it(folder):
    write_list(folder, row(folder, ID, duration="1:05", durationSeconds=65.2), rows_of(folder)[OTHER])
    manager_of(folder).delete_recording(ID)
    assert listed(folder)["entries"][0]["durationSeconds"] == 65.2


def test_an_unfinished_save_of_the_list_goes_with_the_next_scan(folder):
    left = folder / "meetings.ab12cd_9.tmp"
    left.write_text("[]", encoding="utf-8")
    other = folder / "meetings.notes.tmp"
    other.write_text("mine", encoding="utf-8")
    good = (folder / "meetings.json").read_bytes()
    (folder / "meetings.json").write_text("[{", encoding="utf-8")
    assert meeting_store.parse_library(b"[{").problem
    scan(folder)
    assert left.exists(), "beside a damaged list it may be of use"
    (folder / "meetings.json").write_bytes(good)
    scan(folder)
    assert not left.exists() and other.exists()
