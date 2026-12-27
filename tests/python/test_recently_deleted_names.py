"""Recently Deleted and file names that one system takes and another does not."""

from __future__ import annotations

import errno
import json
import os
import sys
from pathlib import Path

import pytest

from meetings import recently_deleted as rd
from meetings import recently_deleted_io as files
from meetings.leftovers import is_used, references_by_name
from test_recently_deleted_library import (  # noqa: F401 - ``folder`` is a fixture
    ID, OTHER, folder, manager_of, row, scan, write_list,
)

not_on_windows = pytest.mark.skipif(sys.platform == "win32", reason="Windows takes no such file name")


def sound_files(folder: Path):
    return {path.relative_to(folder).as_posix(): path.read_bytes()
            for path in folder.rglob("*") if path.suffix in (".wav", ".md")}


def the_row(folder: Path):
    rows = json.loads((folder / "meetings.json").read_text(encoding="utf-8"))
    assert len(rows) == 1
    return rows[0]


@pytest.fixture
def named(folder):
    """A library with one recording of the user's own name, that a scan listed and that has a speaker name."""
    def make(stem: str):
        for path in folder.glob("meeting_*"):
            path.unlink()
        write_list(folder)
        (folder / f"{stem}.wav").write_bytes(b"R" * 1000)
        (folder / f"{stem}.md").write_text("**Duration:** 1:00\nhello", encoding="utf-8")
        scan(folder)
        manager_of(folder).update_meeting(the_row(folder)["id"], speaker_names={"Speaker 1": "Ann"})
        return the_row(folder)
    return make


@not_on_windows
@pytest.mark.parametrize("stem", ["Meeting 10:30", "back\\slash", "C:\\x", "both:\\"])
def test_a_recording_with_a_colon_or_a_backslash_in_its_name_is_deleted_and_comes_back_whole(folder, named, stem):
    before_row = named(stem)
    before = sound_files(folder)
    token = manager_of(folder).delete_recording(before_row["id"])["token"]

    assert sound_files(folder) == {}
    assert scan(folder) == [], "nothing is left that a scan lists again"
    reply = manager_of(folder).restore_recently_deleted(token)
    assert reply["success"] is True and reply["filesRenamed"] is False
    assert sound_files(folder) == before
    assert the_row(folder) == before_row


@not_on_windows
def test_such_a_recording_in_a_folder_of_its_own_moves_too(folder):
    inner = folder / "June 1:2"
    inner.mkdir()
    (inner / "a.wav").write_bytes(b"sound")
    (inner / "a.md").write_text("words", encoding="utf-8")
    listed = dict(row(folder, ID), audioPath=str(inner / "a.wav"), transcriptPath=str(inner / "a.md"))
    for path in folder.glob("meeting_*"):
        path.unlink()
    write_list(folder, listed)
    token = manager_of(folder).delete_recording(ID)["token"]
    assert list(inner.iterdir()) == []
    assert manager_of(folder).restore_recently_deleted(token)["success"] is True
    assert (inner / "a.wav").read_bytes() == b"sound" and (inner / "a.md").read_text(encoding="utf-8") == "words"


@not_on_windows
def test_a_restore_beside_another_file_of_such_a_name_changes_the_name(folder, named):
    meeting_id = named("back\\slash")["id"]
    token = manager_of(folder).delete_recording(meeting_id)["token"]
    (folder / "back\\slash.wav").write_bytes(b"another")
    assert manager_of(folder).restore_recently_deleted(token)["success"] is True
    assert (folder / "back\\slash.wav").read_bytes() == b"another"
    back = the_row(folder)
    assert Path(back["audioPath"]).read_bytes() == b"R" * 1000
    assert "hello" in Path(back["transcriptPath"]).read_text(encoding="utf-8")


@not_on_windows
def test_a_file_with_a_backslash_that_another_recording_uses_is_copied(folder, named):
    first = named("back\\slash")
    (folder / "other.wav").write_bytes(b"other")
    write_list(folder, first, dict(first, id=ID, audioPath=str(folder / "other.wav")))
    manager_of(folder).delete_recording(first["id"])
    assert (folder / "back\\slash.md").exists(), "the other recording still names this transcript"
    assert is_used(references_by_name([first]), folder, folder / "back\\slash.md")


def test_an_entry_from_another_system_restores_nothing_on_windows(folder, monkeypatch):
    """A synced library: Windows would take ``a:b.wav`` for a hidden part of the file ``a``."""
    token = manager_of(folder).delete_recording(ID)["token"]
    entry = folder.parent / "recently-deleted" / token
    data = json.loads((entry / "entry.json").read_text(encoding="utf-8"))
    for item, name in zip(data["files"], ("Meeting 10:30.wav", "sub\\x.md")):
        item.update(realName=name, relativePath=name)
    data["row"].update(audioPath="/home/x/recordings/Meeting 10:30.wav", transcriptPath="/home/x/recordings/sub\\x.md")
    (entry / "entry.json").write_text(json.dumps(data), encoding="utf-8")
    stored = {path.name: path.read_bytes() for path in entry.iterdir()}
    monkeypatch.setattr(files, "REFUSED_IN_NAMES", files.REFUSED_IN_WINDOWS_NAMES)

    reply = manager_of(folder).restore_recently_deleted(token)
    assert reply["success"] is False
    assert {path.name: path.read_bytes() for path in entry.iterdir()} == stored, "the entry stays whole"
    assert ID not in scan(folder)
    assert sorted(path.name for path in folder.iterdir() if path.suffix in (".wav", ".opus", ".md") or path.is_dir()) \
        == [f"meeting_{OTHER}.md", f"meeting_{OTHER}.opus"]


@pytest.mark.parametrize("why", ["name", "outside", "link", "not a file"])
def test_a_delete_that_cannot_take_a_file_is_refused_and_changes_nothing(folder, monkeypatch, why):
    before = {path.name: path.read_bytes() for path in folder.iterdir() if path.is_file()}
    manager = manager_of(folder)
    audio = folder / f"meeting_{ID}.opus"
    taken = audio
    if why == "name":
        real = rd.safe_child_path
        monkeypatch.setattr(rd, "safe_child_path", lambda root, name: None if name == audio.name else real(root, name))
    elif why == "outside":
        taken = folder.parent / "outside.opus"
        taken.write_bytes(b"not of the library")
    elif why == "link":
        taken = folder / "link.opus"
        try:
            taken.symlink_to(audio)
        except OSError:
            pytest.skip("this account may not make links")
    else:
        taken = folder / "folder.opus"
        taken.mkdir()
    monkeypatch.setattr(rd, "owned_files", lambda *_args: ([("audio", taken)], []))

    with pytest.raises(OSError):
        manager.delete_recording(ID)
    assert {path.name: path.read_bytes() for path in folder.iterdir()
            if path.is_file() and not path.is_symlink() and "lock" not in path.name} \
        == {name: data for name, data in before.items() if "lock" not in name}
    trash = folder.parent / "recently-deleted"
    assert not trash.exists() or [path.name for path in trash.iterdir() if path.is_dir()] == []


def test_a_file_that_is_gone_does_not_stop_a_delete(folder, monkeypatch):
    real = rd.owned_files

    def owned(*args):
        own, shared = real(*args)
        return [*own, ("captions", folder / "gone.json")], shared

    monkeypatch.setattr(rd, "owned_files", owned)
    assert manager_of(folder).delete_recording(ID)["deleted"] is True
    assert not os.path.lexists(folder / f"meeting_{ID}.opus")


ATTEMPT = "00000000-0000-4000-8000-000000000000"


def long_recording(folder: Path, stem: str, *more_audio: str):
    """A recording whose longest file, the captions of an attempt, has 62 bytes behind the stem."""
    transcript, captions = f"{stem}.transcript-{ATTEMPT}.md", f"{stem}.transcript-{ATTEMPT}.captions.json"
    try:
        for name, content in ((f"{stem}.wav", b"R" * 9), (transcript, b"words"), (captions, b"{}")):
            (folder / name).write_bytes(content)
    except OSError:
        pytest.skip("this system takes no path of that length")
    listed = dict(row(folder, ID), audioPath=str(folder / f"{stem}.wav"),
                  transcriptPath=str(folder / transcript), captionsPath=str(folder / captions))
    for path in folder.glob("meeting_*"):
        path.unlink()
    write_list(folder, listed)


@pytest.mark.parametrize("stem", ["\u0633" * 96, "x" * 193, "x" + "\U0001f600" * 48, "x" * 180],
                         ids=["Persian", "Latin", "emoji", "shorter"])
def test_a_long_name_that_is_taken_gets_a_shorter_one_that_fits(folder, stem):
    long_recording(folder, stem)
    token = manager_of(folder).delete_recording(ID)["token"]
    taken = [f"{stem}.wav", f"{stem[:-1]}_1.wav", f"{stem[:-2]}_1.wav"]
    for name in taken:
        (folder / name).write_bytes(b"another")
    reply = manager_of(folder).restore_recently_deleted(token)
    assert reply["success"] is True and reply["filesRenamed"] is True, reply
    restored = the_row(folder)
    places = [Path(restored[key]) for key in ("audioPath", "transcriptPath", "captionsPath")]
    assert [place.read_bytes() for place in places] == [b"R" * 9, b"words", b"{}"]
    new_stem = places[0].stem
    assert all(place.name.startswith(f"{new_stem}.") for place in places), "they belong together by name too"
    base, _, number = new_stem.rpartition("_")
    assert stem.startswith(base) and number.isdigit(), "no letter is cut in half"
    if len(stem) == 180:
        assert base == stem, "a name that fits stays whole"
    assert all((folder / name).read_bytes() == b"another" for name in taken)
    assert not (folder.parent / "recently-deleted" / token).exists()


@not_on_windows
def test_two_long_names_of_two_folders_get_a_number_that_fits(folder):
    stem = "x" * 193
    long_recording(folder, stem)
    inner = folder / "inner"
    inner.mkdir()
    twin = inner / f"{stem}.transcript-{ATTEMPT}.captions.json"
    twin.write_bytes(b"twin")
    listed = the_row(folder)
    listed["ai"] = {"summary": {"path": "", "otherPath": str(twin)}}
    write_list(folder, listed)
    token = manager_of(folder).delete_recording(ID)["token"]
    (folder / f"{stem}.wav").write_bytes(b"another")
    assert manager_of(folder).restore_recently_deleted(token)["success"] is True
    assert (folder / f"{stem}.wav").read_bytes() == b"another"
    assert Path(the_row(folder)["captionsPath"]).read_bytes() == b"{}"


HALF = "bad \\ud83d"


def test_half_a_letter_in_the_list_stops_no_change_of_the_library(folder):
    first, second = row(folder, ID, title="Ann"), row(folder, OTHER)
    text = json.dumps([first, second]).replace("Ann", HALF)
    (folder / "meetings.json").write_text(text, encoding="utf-8")
    title = json.loads(f'"{HALF}"')
    manager = manager_of(folder)
    assert manager.update_meeting(OTHER, title="Gr\u00fc\u00dfe")["title"] == "Gr\u00fc\u00dfe"
    assert {item["id"]: item["title"] for item in manager_of(folder).list_meetings()} == {ID: title, OTHER: "Gr\u00fc\u00dfe"}
    assert manager_of(folder).delete_recording(OTHER) is not None
    before = sound_files(folder)

    token = manager_of(folder).delete_recording(ID)["token"]
    assert manager_of(folder).list_meetings() == []
    scan(folder)
    assert manager_of(folder).restore_recently_deleted(token)["success"] is True
    assert [item["title"] for item in manager_of(folder).list_meetings()] == [title]
    assert sound_files(folder) == before
    assert not list(folder.glob("meetings.corrupt.*"))


def test_a_list_of_whole_letters_is_stored_as_before(folder):
    manager_of(folder).update_meeting(ID, title="Gr\u00fc\u00dfe \U0001f600")
    assert "Gr\u00fc\u00dfe \U0001f600".encode() in (folder / "meetings.json").read_bytes()


@not_on_windows
@pytest.mark.parametrize("is_taken", [False, True])
def test_a_name_with_a_backslash_comes_back_after_the_library_was_moved(folder, named, is_taken):
    old = named("back\\slash")
    moved = folder.with_name("moved")
    folder.rename(moved)
    token = manager_of(moved).delete_recording(old["id"])["token"]
    if is_taken:
        (moved / "back\\slash.wav").write_bytes(b"another")
    assert manager_of(moved).restore_recently_deleted(token)["success"] is True
    back = the_row(moved)
    assert Path(back["audioPath"]).parent == Path(back["transcriptPath"]).parent == moved
    assert Path(back["audioPath"]).read_bytes() == b"R" * 1000
    assert "hello" in Path(back["transcriptPath"]).read_text(encoding="utf-8")


@pytest.mark.parametrize("is_taken", [False, True])
@pytest.mark.parametrize("listed_name, beside", [("Foo.wav", "Foo.WAV"), ("Foo.WAV", "Foo.wav")])
def test_a_restore_keeps_the_audio_that_the_list_named(folder, listed_name, beside, is_taken):
    for path in folder.glob("meeting_*"):
        path.unlink()
    (folder / listed_name).write_bytes(b"the listed one")
    (folder / beside).write_bytes(b"the other")
    if len(list(folder.glob("Foo.*"))) < 2:
        pytest.skip("this disk takes the names for the same file")
    listed = dict(row(folder, ID), audioPath=str(folder / listed_name))
    listed.pop("transcriptPath")
    for path in folder.glob("meeting_*"):
        path.unlink()
    write_list(folder, listed)
    token = manager_of(folder).delete_recording(ID)["token"]
    assert not list(folder.glob("Foo.*"))
    if is_taken:
        (folder / listed_name).write_bytes(b"new")
    assert manager_of(folder).restore_recently_deleted(token)["success"] is True
    assert Path(the_row(folder)["audioPath"]).read_bytes() == b"the listed one"


@pytest.mark.parametrize("error", [OSError(errno.EIO, "disk error"), PermissionError(errno.EACCES, "refused")])
def test_a_file_that_cannot_be_looked_at_refuses_the_delete(folder, monkeypatch, error):
    before = {path.name: path.read_bytes() for path in folder.iterdir() if path.is_file() and path.suffix != ".lock"}
    audio = folder / f"meeting_{ID}.opus"
    manager = manager_of(folder)
    real_owned, real_lstat = rd.owned_files, os.lstat

    def lstat(path, *args, **options):
        if isinstance(path, (str, os.PathLike)) and Path(path) == audio:
            raise error
        return real_lstat(path, *args, **options)

    with monkeypatch.context() as patch:
        def owned(*args):
            found = real_owned(*args)
            patch.setattr(os, "lstat", lstat)  # The disk fails after the files were looked up.
            return found

        patch.setattr(rd, "owned_files", owned)
        with pytest.raises(OSError):
            manager.delete_recording(ID)
    assert {path.name: path.read_bytes() for path in folder.iterdir()
            if path.is_file() and path.suffix != ".lock"} == before
