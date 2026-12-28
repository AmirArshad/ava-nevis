"""Deleting a recording moves everything that is its own to Recently Deleted, and nothing else."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest

from backend.meeting_manager import MeetingManager
from meetings import recording_file_names as file_names
from meetings.owned_files import owned_files
from meetings.recently_deleted import settle_recently_deleted

from earlier_delete import delete_like_v0_5_4
from no_waits import skip_waits

ID = "20260101_100000"
STEM = f"meeting_{ID}"
OTHER_ID = "20260102_100000"
OTHER = f"meeting_{OTHER_ID}"
ATTEMPT = "0d9f6c1e-5a43-4b57-9a10-6b1f0f2c7d11"
SUMMARY = "1766740000000-4242-1"
# Every name that the app gives to a file of a recording, with what it is.
SIDE_FILES = {
    ".wav": "audio", ".m4a": "audio", ".mp3": "audio", ".flac": "audio",
    f".transcript-{ATTEMPT}.md": "transcript",
    ".captions.json": "captions",
    f".transcript-{ATTEMPT}.captions.json": "captions",
    f".captions-{ATTEMPT}.json": "captions",
    ".speakers.json": "speaker labels",
    ".summary.json": "summary", ".summary.md": "summary",
    f".{SUMMARY}.summary.json": "summary",
    f".transcript-{ATTEMPT}.{SUMMARY}.summary.md": "summary",
    ".recovery-request.json": "recovery request", ".recovery-request.json.tmp": "recovery request",
    ".pcm.tmp": "unfinished audio", ".temp.wav": "unfinished audio", "_temp.wav": "unfinished audio",
    f".{SUMMARY}.summary.json.tmp": "unfinished summary",
}
UNFINISHED_WRITES = [
    ".speakers.json.4242.1766740000000.tmp", f".captions-{ATTEMPT}.json.4242.1766740000000.tmp",
    ".captions.json.a1b2c3_d.tmp", ".md.0a1b2c3d.tmp", f".transcript-{ATTEMPT}.md.a1b2c3_d.tmp", f".{SUMMARY}.summary.md.tmp.4242.20261226100000000000.tmp", f".{SUMMARY}.summary.md.tmp.a1b2c3_d.tmp",
    ".summary.json.bak",
]


class PowerCut(BaseException):
    """Ends the work like a killed process: no ``except Exception`` may tidy up after it."""


@pytest.fixture
def folder(tmp_path):
    recordings = tmp_path / "recordings"
    recordings.mkdir()
    return recordings


def write(path: Path, content: bytes = b"audio") -> Path:
    path.write_bytes(content)
    return path


def row(folder: Path, stem: str = STEM, meeting_id: str = ID, suffix: str = ".opus", **fields):
    """A listed recording with its audio and its transcript on disk."""
    for name in (f"{stem}{suffix}", f"{stem}.md"):
        if not (folder / name).exists():
            write(folder / name, name.encode())
    return {
        "id": meeting_id, "title": f"Title {meeting_id}", "date": "2026-01-01T10:00:00",
        "audioPath": str(folder / f"{stem}{suffix}"), "transcriptPath": str(folder / f"{stem}.md"), **fields,
    }


def library(folder: Path, *rows) -> MeetingManager:
    write(folder / "meetings.json", json.dumps(rows).encode())
    return MeetingManager(str(folder))


def listed(folder: Path):
    return json.loads((folder / "meetings.json").read_bytes())


def files(folder: Path):
    """What is there, without the list and the locks."""
    own = ("meetings.json", "meetings.json.lock", "scan_recovery.lock", ".library-leftovers-to-keep")
    return sorted(path.relative_to(folder).as_posix() for path in folder.rglob("*") if path.name not in own)


def scan(folder: Path):
    """The IDs that History holds after a scan by a new process."""
    manager = MeetingManager(str(folder))
    assert manager.scan_and_sync_recordings()["added"] == 0
    return sorted(item["id"] for item in manager.list_meetings())


@pytest.mark.parametrize("stem", [STEM, "Interview Anna"])
def test_the_same_audio_in_another_format_does_not_come_back(folder, stem):
    kept = row(folder, OTHER, OTHER_ID)
    manager = library(folder, row(folder, stem), kept)
    write(folder / f"{stem}.wav")
    assert manager.delete_meeting(ID) is True
    assert scan(folder) == [OTHER_ID]
    assert not list(folder.glob(f"{stem}*"))


@pytest.mark.parametrize("stem", [STEM, "Interview Anna"])
def test_audio_in_the_folder_does_not_come_back_when_the_list_names_it_elsewhere(folder, tmp_path, stem):
    kept = row(folder, OTHER, OTHER_ID)
    moved = row(folder, stem)
    outside = tmp_path / "old profile"
    outside.mkdir()
    moved["audioPath"] = str(write(outside / f"{stem}.opus"))
    moved["transcriptPath"] = str(write(outside / f"{stem}.md"))
    manager = library(folder, moved, kept)
    assert manager.delete_meeting(ID) is True
    assert scan(folder) == [OTHER_ID]
    assert not (folder / f"{stem}.opus").exists()
    assert not (folder / f"{stem}.md").exists()
    assert (outside / f"{stem}.md").read_bytes() == b"audio"
    assert (outside / f"{stem}.opus").read_bytes() == b"audio"


@pytest.mark.parametrize("stem", [STEM, "Interview Anna"])
def test_the_texts_of_a_moved_library_go_along_and_come_back(folder, tmp_path, stem):
    old = tmp_path / "old profile"
    names = {key: f"{stem}.transcript-{ATTEMPT}.{end}" for key, end in {
        "transcriptPath": "md", "captionsPath": "captions.json", "jsonPath": "summary.json", "markdownPath": "summary.md"}.items()}
    names["segmentsPath"] = f"{stem}.speakers.json"
    moved = row(folder, stem)
    (folder / f"{stem}.md").unlink()
    for name in names.values():
        write(folder / name, name.encode())
    moved.update({key: str(old / names[key]) for key in ("transcriptPath", "captionsPath")})
    moved["ai"] = {
        "diarization": {"status": "completed", "segmentsPath": str(old / names["segmentsPath"])},
        "summary": {"status": "completed", "jsonPath": str(old / names["jsonPath"]), "markdownPath": str(old / names["markdownPath"])},
    }
    manager = library(folder, moved, row(folder, OTHER, OTHER_ID))
    contents = lambda: {path.name: path.read_bytes() for path in folder.glob(f"{stem}*")}
    before = contents()
    deleted = manager.delete_recording(ID)
    assert not list(folder.glob(f"{stem}*"))
    assert manager.restore_recently_deleted(deleted["token"])["success"] is True
    assert contents() == before


UNFINISHED_AUDIO = [".pcm.tmp", ".temp.wav", "_temp.wav", ".recovering.opus", ".recovering.wav"]


@pytest.mark.parametrize("suffix", UNFINISHED_AUDIO)
def test_unfinished_audio_of_the_recorder_does_not_come_back(folder, suffix):
    manager = library(folder, row(folder), row(folder, OTHER, OTHER_ID))
    write(folder / f"{STEM}{suffix}", b"x" * 100)
    assert manager.delete_meeting(ID) is True
    assert scan(folder) == [OTHER_ID]
    assert not list(folder.glob(f"{STEM}*"))


@pytest.mark.parametrize("suffix, is_listed", [*((suffix, False) for suffix in UNFINISHED_AUDIO), ("_temp.wav", True)])
def test_a_file_that_a_person_named_like_unfinished_audio_goes_only_when_the_record_lists_it(folder, suffix, is_listed):
    """``interview_temp.wav`` beside ``interview.wav`` can be a recording of its own."""
    other = write(folder / f"interview{suffix}", b"another conversation")
    mine = row(folder, "interview", suffix=".wav")
    if is_listed:
        mine["audioPath"] = str(other)
    manager = library(folder, mine, row(folder, OTHER, OTHER_ID))
    token = manager.delete_recording(ID)["token"]
    assert other.exists() is not is_listed
    assert manager.delete_recently_deleted([token])["deleted"] == [token]
    assert is_listed or other.read_bytes() == b"another conversation"


def test_a_file_like_unfinished_audio_that_an_older_version_set_aside_is_still_put_back(folder):
    """What a delete leaves alone must not become something that a scan may remove."""
    library(folder, row(folder, "interview", suffix=".wav"))
    left = write(folder / ".interview_temp.wav.deleting.42", b"x" * 100)
    write(folder / ".library-leftovers-to-keep", b"[]")
    MeetingManager(str(folder)).scan_and_sync_recordings()
    assert not left.exists() and (folder / "interview_temp.wav").read_bytes() == b"x" * 100


def test_of_two_recordings_whose_names_differ_only_in_case_one_is_deleted_and_comes_back(folder):
    texts = {"Foo.wav": b"first", "foo.WAV": b"second", "Foo.md": b"# one", "foo.md": b"# two"}
    for name, content in texts.items():
        write(folder / name, content)
    if len(files(folder)) < 4:
        pytest.skip("this disk takes the names for the same file")
    manager = library(folder)
    manager.scan_and_sync_recordings()
    by_name = {Path(item["audioPath"]).name: item["id"] for item in manager.list_meetings()}
    assert sorted(by_name) == ["Foo.wav", "foo.WAV"]
    manager.update_meeting(by_name["foo.WAV"], title="Mine")

    token = manager.delete_recording(by_name["foo.WAV"])["token"]
    assert files(folder) == ["Foo.md", "Foo.wav"]
    assert scan(folder) == [by_name["Foo.wav"]], "the deleted one does not come back"
    assert manager.restore_recently_deleted(token)["success"] is True
    back = next(item for item in MeetingManager(str(folder)).list_meetings() if item["title"] == "Mine")
    assert Path(back["audioPath"]).read_bytes() == b"second"
    assert Path(back["transcriptPath"]).read_bytes() == b"# two"
    assert (folder / "Foo.wav").read_bytes() == b"first" and (folder / "Foo.md").read_bytes() == b"# one"
    assert len(scan(folder)) == 2


def test_a_file_that_another_recording_has_under_a_second_name_stays(folder):
    """A hard link: one file, two names that differ only in case. In doubt the file is shared."""
    mine, other = row(folder, "foo", suffix=".wav"), row(folder, OTHER, OTHER_ID)
    try:
        os.link(folder / "foo.wav", folder / "FOO.wav")
    except OSError:
        pytest.skip("this disk takes the names for the same file, or has no hard links")
    other["audioPath"] = str(folder / "FOO.wav")
    library(folder, mine, other).delete_recording(ID)
    assert (folder / "foo.wav").exists() and (folder / "FOO.wav").exists()


def whole_recording(folder: Path):
    """A recording with every file that is its own, one other recording, and the content of all of them."""
    rows = [row(folder), row(folder, OTHER, OTHER_ID)]
    for suffix in SIDE_FILES:
        write(folder / f"{STEM}{suffix}", suffix.encode())
    for suffix in UNFINISHED_WRITES:
        write(folder / f".{STEM}{suffix}", suffix.encode())
    return library(folder, *rows), rows, contents(folder)


def contents(folder: Path):
    return {name: (folder / name).read_bytes() for name in files(folder) if (folder / name).is_file()}


def test_the_files_of_a_recording_are_named_with_what_they_are(folder):
    manager, (mine, other), _before = whole_recording(folder)
    own, shared = owned_files(manager, mine, [other])
    assert shared == []
    assert sorted((path.name, kind) for kind, path in own) == sorted([
        (f"{STEM}.opus", "audio"), (f"{STEM}.md", "transcript"),
        *((f"{STEM}{suffix}", kind) for suffix, kind in SIDE_FILES.items()),
        *((f".{STEM}{suffix}", "unfinished write") for suffix in UNFINISHED_WRITES),
    ])


def test_a_delete_takes_them_all_and_nothing_else(folder):
    manager, _rows, _before = whole_recording(folder)
    outcome = manager.delete_recording(ID)
    assert outcome == {"deleted": True, "token": outcome["token"]}
    assert files(folder) == [f"{OTHER}.md", f"{OTHER}.opus"]
    assert scan(folder) == [OTHER_ID]


def test_a_restore_after_a_restart_brings_them_all_back(folder):
    manager, rows, before = whole_recording(folder)
    token = manager.delete_recording(ID)["token"]
    assert scan(folder) == [OTHER_ID]
    restored = MeetingManager(str(folder)).restore_recently_deleted(token)
    assert (restored["success"], restored["meetingId"]) == (True, ID)
    assert contents(folder) == before
    assert scan(folder) == [ID, OTHER_ID]
    assert {item["id"]: item for item in listed(folder)} == {item["id"]: item for item in rows}


def test_an_unknown_recording_deletes_nothing(folder):
    manager, _rows, before = whole_recording(folder)
    assert manager.delete_recording("nobody") is None
    assert contents(folder) == before


# --- What is not its own ----------------------------------------------------------------------------


@pytest.mark.parametrize("name", [
    f"{STEM}_1.opus", f"{STEM}_1.speakers.json", f"{STEM}0.wav", f"{STEM}.notes.md", f"{STEM}.old.opus",
    f"{STEM}.speakers.json.bak", f"{STEM}.transcript-mine.md", f"{STEM}.txt", f"{STEM} copy.wav", f"copy of {STEM}.wav",
    f".{STEM}.md", f"{STEM}",
])
def test_a_file_under_any_other_name_stays(folder, name):
    manager = library(folder, row(folder), row(folder, OTHER, OTHER_ID))
    write(folder / name, b"mine")
    assert manager.delete_meeting(ID) is True
    assert (folder / name).read_bytes() == b"mine"


# Not .captions.json: the list names it, whatever the audio is called.
@pytest.mark.parametrize("suffix", [
    suffix for suffix, kind in SIDE_FILES.items()
    if kind not in ("audio", "unfinished audio") and suffix != ".captions.json"
])
def test_a_name_that_the_app_did_not_give_owns_only_audio(folder, suffix):
    manager = library(folder, row(folder, "foo"), row(folder, OTHER, OTHER_ID))
    write(folder / f"foo{suffix}", b"mine")
    write(folder / "foo.bar.wav", b"mine")
    assert manager.delete_meeting(ID) is True
    assert files(folder) == sorted([f"foo{suffix}", "foo.bar.wav", f"{OTHER}.md", f"{OTHER}.opus"])


def test_the_files_of_the_library_stay_even_when_a_damaged_record_lists_them(folder):
    capture = folder / f"{STEM}.capture"
    marker = folder / f".meeting-import-{ID}"
    capture.mkdir()
    marker.mkdir()
    library_files = [
        write(folder / "meetings.corrupt.20260101_000000.json", b"[]"), write(folder / "scan_recovery.lock", b""),
        write(folder / ".library-leftovers-to-keep", b"[]"), write(capture / "manifest.json", b"{}"),
        write(marker / "note.json", b"{}"),
    ]
    listed = [str(path) for path in (folder / "meetings.json", *library_files)]
    for path in listed:
        damaged = row(folder, captionsPath=path, ai={"summary": {"jsonPath": path}})
        manager = library(folder, damaged, row(folder, OTHER, OTHER_ID))
        assert manager.delete_recording(ID)["deleted"] is True
        assert Path(path).is_file(), path
        assert [item["id"] for item in json.loads((folder / "meetings.json").read_bytes())] == [OTHER_ID]


def test_a_recording_called_like_the_list_does_not_take_it(folder):
    manager = library(folder, row(folder, "meetings"), row(folder, OTHER, OTHER_ID))
    write(folder / "meetings.wav")
    assert manager.delete_meeting(ID) is True
    assert files(folder) == [f"{OTHER}.md", f"{OTHER}.opus"]
    assert scan(folder) == [OTHER_ID]


def test_a_kept_capture_stays_where_it_is(folder):
    manager = library(folder, row(folder), row(folder, OTHER, OTHER_ID))
    capture = folder / f"{STEM}.capture"
    capture.mkdir()
    write(capture / "manifest.json", b'{"state": "complete", "keepDesktopTrack": true}')
    write(capture / "desktop-0001.pcm.part")
    assert manager.delete_meeting(ID) is True
    assert sorted(path.name for path in capture.iterdir()) == ["desktop-0001.pcm.part", "manifest.json"]


def test_a_link_is_not_followed_and_not_removed(folder, tmp_path):
    outside = write(tmp_path / "outside.wav", b"mine")
    manager = library(folder, row(folder), row(folder, OTHER, OTHER_ID))
    try:
        (folder / f"{STEM}.wav").symlink_to(outside)
    except OSError:
        pytest.skip("this account may not make links")
    assert manager.delete_meeting(ID) is True
    assert outside.read_bytes() == b"mine"
    assert (folder / f"{STEM}.wav").is_symlink()


def test_a_folder_with_the_name_of_a_file_stays(folder):
    manager = library(folder, row(folder), row(folder, OTHER, OTHER_ID))
    (folder / f"{STEM}.wav").mkdir()
    assert manager.delete_meeting(ID) is True
    assert (folder / f"{STEM}.wav").is_dir()


def test_files_outside_the_recordings_folder_stay(folder, tmp_path):
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    for suffix in (".opus", ".wav", ".md", ".speakers.json"):
        write(outside / f"{STEM}{suffix}", b"mine")
    mine = row(folder)
    mine.update(audioPath=str(outside / f"{STEM}.opus"), transcriptPath=str(outside / f"{STEM}.md"))
    assert library(folder, mine, row(folder, OTHER, OTHER_ID)).delete_meeting(ID) is True
    assert files(outside) == sorted(f"{STEM}{suffix}" for suffix in (".opus", ".wav", ".md", ".speakers.json"))
    assert files(folder) == [f"{OTHER}.md", f"{OTHER}.opus"], "those of the same name in the folder are its own"


def test_audio_in_a_folder_below_takes_what_stands_beside_it(folder):
    below = folder / "old"
    below.mkdir()
    manager = library(folder, row(below), row(folder, OTHER, OTHER_ID))
    write(below / f"{STEM}.wav")
    write(folder / f"{STEM}.wav")
    assert manager.delete_meeting(ID) is True
    assert files(folder) == [f"{OTHER}.md", f"{OTHER}.opus", "old"]


# --- Files of other recordings ----------------------------------------------------------------------


def test_a_shared_transcript_stays(folder):
    other = row(folder, OTHER, OTHER_ID, transcriptPath=str(folder / f"{STEM}.md"))
    manager = library(folder, row(folder), other)
    assert manager.delete_meeting(ID) is True
    assert (folder / f"{STEM}.md").exists() and not (folder / f"{STEM}.opus").exists()


def test_two_recordings_that_list_the_same_audio_keep_it(folder):
    twin = {**row(folder), "id": "twin", "title": "Twin"}
    manager = library(folder, row(folder), twin)
    write(folder / f"{STEM}.speakers.json")
    before = contents(folder)
    assert manager.delete_meeting(ID) is True
    assert contents(folder) == before


def test_two_recordings_with_one_name_in_two_formats_keep_each_others_audio(folder):
    other = row(folder, STEM, "twin", suffix=".wav")
    manager = library(folder, row(folder), other)
    write(folder / f"{STEM}.mp3")
    write(folder / f"{STEM}.speakers.json")
    assert manager.delete_meeting(ID) is True
    # Whose the other files are is not known, so they stay with the recording that is left.
    assert files(folder) == sorted(f"{STEM}{suffix}" for suffix in (".md", ".mp3", ".speakers.json", ".wav"))
    assert scan(folder) == ["twin"]


def test_a_file_that_another_recording_lists_under_an_old_folder_stays(folder, tmp_path):
    other = row(folder, OTHER, OTHER_ID, transcriptPath=str(tmp_path / "old profile" / f"{STEM}.md"))
    manager = library(folder, row(folder), other)
    assert manager.delete_meeting(ID) is True
    assert (folder / f"{STEM}.md").exists()


def test_a_name_that_is_the_beginning_of_another_takes_nothing_of_it(folder):
    longer = f"{STEM}_1"
    rows = [row(folder), row(folder, longer, "longer"), row(folder, "foo", "foo"), row(folder, "foo.bar", "foo.bar")]
    for suffix in SIDE_FILES:
        write(folder / f"{longer}{suffix}")
    write(folder / "foo.bar.wav")
    manager = library(folder, *rows)
    kept = {name for name in files(folder) if name.startswith((longer, "foo.bar"))}
    assert manager.delete_meeting(ID) and manager.delete_meeting("foo")
    assert set(files(folder)) == kept


def test_names_that_differ_only_in_case(folder):
    """One recording where the disk takes both names for one, two where it does not."""
    manager = library(folder, row(folder, "Foo"), row(folder, OTHER, OTHER_ID))
    write(folder / "foo.WAV", b"other")
    one_name = (folder / "FOO.wav").exists()
    assert manager.delete_meeting(ID) is True
    assert (folder / "foo.WAV").exists() is not one_name
    found = [item for item in scan_any(folder) if item != OTHER_ID]
    listed = [Path(item["audioPath"]).name for item in MeetingManager(str(folder)).list_meetings() if item["id"] in found]
    assert listed == ([] if one_name else ["foo.WAV"]), "the other recording is found, the deleted one does not come back"


def scan_any(folder: Path):
    manager = MeetingManager(str(folder))
    manager.scan_and_sync_recordings()
    return [item["id"] for item in manager.list_meetings()]


def test_audio_of_another_recording_stays_when_its_name_differs_only_in_case(folder):
    other = row(folder, "foo", "other", suffix=".wav")
    mine = {**row(folder, "Foo"), "transcriptPath": None}
    manager = library(folder, mine, other)
    assert manager.delete_meeting(ID) is True
    assert (folder / "foo.wav").exists() and not (folder / "Foo.opus").exists()


# --- A delete that is cut off -----------------------------------------------------------------------


OWN_FILES = 2 + len(SIDE_FILES) + len(UNFINISHED_WRITES)


def stored(folder: Path):
    """The files that Recently Deleted holds, without its own notes."""
    kept = folder.parent / "recently-deleted"
    notes = ("entry.json", "restore.json", "clock.json")
    return [path for path in kept.rglob("*") if path.is_file() and path.name not in notes]


def settle(folder: Path):
    """What a scan does first."""
    manager = MeetingManager(str(folder))
    settle_recently_deleted(manager, manager.recently_deleted_dir)


@pytest.mark.parametrize("moved", [0, 1, OWN_FILES // 2, OWN_FILES - 1])
def test_a_delete_cut_off_while_it_moves_loses_nothing(folder, monkeypatch, moved):
    manager, _rows, before = whole_recording(folder)
    real = os.rename
    done = []

    def cut(source, target, *args, **kwargs):
        if Path(source).parent == folder:
            if len(done) == moved:
                raise PowerCut
            done.append(source)
        return real(source, target, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(os, "rename", cut)
        with pytest.raises(PowerCut):
            manager.delete_meeting(ID)
    assert len(stored(folder)) == moved
    settle(folder)
    assert contents(folder) == before
    assert stored(folder) == []
    assert scan(folder) == [ID, OTHER_ID]


@pytest.mark.parametrize("saved", [False, True])
def test_a_delete_cut_off_at_the_save(folder, monkeypatch, saved):
    manager, _rows, before = whole_recording(folder)
    save = manager._save_meetings_unlocked

    def cut(rows):
        if saved:
            save(rows)
        raise PowerCut

    monkeypatch.setattr(manager, "_save_meetings_unlocked", cut)
    with pytest.raises(PowerCut):
        manager.delete_meeting(ID)
    assert len(stored(folder)) == OWN_FILES
    settle(folder)
    assert len(stored(folder)) == (OWN_FILES if saved else 0)
    assert files(folder) == ([f"{OTHER}.md", f"{OTHER}.opus"] if saved else sorted(before))
    assert scan(folder) == ([OTHER_ID] if saved else [ID, OTHER_ID])


def test_an_earlier_cut_off_delete_with_one_name_in_two_formats_keeps_what_may_be_the_others(folder, monkeypatch):
    """The audio of the deleted recording also belongs to the other one by its name. Nothing tells them apart."""
    manager = library(folder, row(folder), row(folder, STEM, "twin", suffix=".wav"))

    real = Path.unlink

    def cut(path, *args, **kwargs):
        # On macOS filelock removes a probe file of its own when it takes the lock, before the list is saved.
        if ".deleting." in path.name:
            raise PowerCut
        return real(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", cut)
        with pytest.raises(PowerCut):
            delete_like_v0_5_4(manager, ID)
    assert scan(folder) == ["twin"]
    assert files(folder) == sorted(f"{STEM}{suffix}" for suffix in (".md", ".opus", ".wav"))


def test_a_leftover_whose_name_differs_only_in_case_goes_back_only_where_that_is_one_name(folder):
    manager = library(folder, row(folder, "Foo"))
    write(folder / ".library-leftovers-to-keep", b"[]")
    write(folder / ".foo.wav.deleting.7")
    one_name = (folder / "FOO.opus").exists()
    manager._settle_interrupted_deletes_unlocked()
    assert files(folder) == sorted(["Foo.md", "Foo.opus", *(["foo.wav"] if one_name else [])])


def test_a_failed_save_puts_every_file_back(folder, monkeypatch):
    manager, _rows, before = whole_recording(folder)

    def full(_rows):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(manager, "_save_meetings_unlocked", full)
    with pytest.raises(OSError):
        manager.delete_recording(ID)
    assert contents(folder) == before
    assert stored(folder) == []


# --- Files that are in use --------------------------------------------------------------------------


@pytest.mark.skipif(sys.platform != "win32", reason="only Windows refuses to move an open file")
@pytest.mark.parametrize("name", [f"{STEM}.opus", f"{STEM}.wav", f"{STEM}.speakers.json"])
def test_a_file_that_is_open_undoes_the_delete(folder, monkeypatch, name):
    manager, _rows, before = whole_recording(folder)
    skip_waits(monkeypatch)
    with open(folder / name, "rb"):
        with pytest.raises(PermissionError, match="WinError 32"):
            manager.delete_recording(ID)
    assert contents(folder) == before
    assert stored(folder) == []
    assert scan(folder) == [ID, OTHER_ID]


@pytest.mark.parametrize("stem, number", [("n" * 252, "e4bd1aa0a8ed282e"), ("\u4f1a" * 84, "3098d0738b807329")])
def test_an_unfinished_note_of_a_very_long_name_belongs_to_its_recording_only(stem, number):
    """The app writes this name when there is no room for the stem (transcript-note.test.js has the same numbers)."""
    name = f".note-{number}.0a1b2c3d.tmp"
    assert file_names.kind_by_name(name, stem) == "unfinished write"
    assert file_names.respell(name, stem) == name
    assert file_names.kind_by_name(name, stem[:-1]) is None
    assert file_names.kind_by_name(f"{name}.md", stem) is None
