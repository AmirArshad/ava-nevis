"""Deleting a recording takes everything that is its own, nothing else, and says what is left."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest

from backend.meeting_manager import MeetingManager
from meetings import delete_tx
from meetings.owned_files import owned_files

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
    ".captions.json.a1b2c3_d.tmp", f".{SUMMARY}.summary.md.tmp.4242.20261226100000000000.tmp", ".summary.json.bak",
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


@pytest.mark.parametrize("stem", [STEM, "my_call"])
@pytest.mark.parametrize("suffix", [".pcm.tmp", ".temp.wav", "_temp.wav", ".recovering.opus", ".recovering.wav"])
def test_unfinished_audio_of_the_recorder_does_not_come_back(folder, stem, suffix):
    manager = library(folder, row(folder, stem), row(folder, OTHER, OTHER_ID))
    write(folder / f"{stem}{suffix}", b"x" * 100)
    assert manager.delete_meeting(ID) is True
    assert scan(folder) == [OTHER_ID]
    assert not list(folder.glob(f"{stem}*"))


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
    assert manager.delete_recording(ID) == {"deleted": True, "filesLeft": 0, "filesKept": 0, "filesShared": 0}
    assert files(folder) == [f"{OTHER}.md", f"{OTHER}.opus"]
    assert scan(folder) == [OTHER_ID]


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


@pytest.mark.parametrize("suffix", [suffix for suffix, kind in SIDE_FILES.items() if kind not in ("audio", "unfinished audio")])
def test_a_name_that_the_app_did_not_give_owns_only_audio(folder, suffix):
    if suffix == ".captions.json":
        pytest.skip("the list names it, whatever the audio is called")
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


def test_a_shared_transcript_stays_and_is_counted(folder):
    other = row(folder, OTHER, OTHER_ID, transcriptPath=str(folder / f"{STEM}.md"))
    manager = library(folder, row(folder), other)
    assert manager.delete_recording(ID) == {"deleted": True, "filesLeft": 0, "filesKept": 0, "filesShared": 1}
    assert (folder / f"{STEM}.md").exists() and not (folder / f"{STEM}.opus").exists()


def test_two_recordings_that_list_the_same_audio_keep_it(folder):
    twin = {**row(folder), "id": "twin", "title": "Twin"}
    manager = library(folder, row(folder), twin)
    write(folder / f"{STEM}.speakers.json")
    before = contents(folder)
    outcome = manager.delete_recording(ID)
    assert contents(folder) == before
    assert outcome == {"deleted": True, "filesLeft": 0, "filesKept": 0, "filesShared": 3}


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
    assert manager.delete_recording(ID)["filesShared"] == 1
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
    assert [item for item in scan_any(folder) if item != OTHER_ID] == []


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


def cut_off(monkeypatch, manager, name: str, after: int) -> None:
    """Ends the delete at the call of ``name`` that follows on ``after`` finished ones."""
    real = getattr(delete_tx, name)
    calls = []

    def cut(*args, **kwargs):
        if len(calls) == after:
            raise PowerCut
        calls.append(args)
        return real(*args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(delete_tx, name, cut)
        with pytest.raises(PowerCut):
            manager.delete_meeting(ID)


OWN_FILES = 2 + len(SIDE_FILES) + len(UNFINISHED_WRITES)


@pytest.mark.parametrize("renamed", range(OWN_FILES))
def test_a_delete_cut_off_while_it_renames_loses_nothing(folder, monkeypatch, renamed):
    manager, _rows, before = whole_recording(folder)
    cut_off(monkeypatch, manager, "move_file_to_tombstone", renamed)
    assert len(list(folder.glob(".*.deleting.*"))) == renamed
    MeetingManager(str(folder))._settle_interrupted_deletes_unlocked()
    assert contents(folder) == before


def test_a_delete_cut_off_before_the_save_loses_nothing(folder, monkeypatch):
    manager, _rows, before = whole_recording(folder)
    monkeypatch.setattr(manager, "_save_meetings_unlocked", lambda _rows: (_ for _ in ()).throw(PowerCut))
    with pytest.raises(PowerCut):
        manager.delete_meeting(ID)
    assert len(list(folder.glob(".*.deleting.*"))) == OWN_FILES
    MeetingManager(str(folder))._settle_interrupted_deletes_unlocked()
    assert contents(folder) == before
    assert scan(folder) == [ID, OTHER_ID]


@pytest.mark.parametrize("removed", range(OWN_FILES))
def test_a_delete_cut_off_after_the_save_is_finished_by_the_scan(folder, monkeypatch, removed):
    manager, _rows, _before = whole_recording(folder)
    cut_off(monkeypatch, manager, "delete_file_with_retry", removed)
    assert len(list(folder.glob(".*.deleting.*"))) == OWN_FILES - removed
    assert scan(folder) == [OTHER_ID]
    assert files(folder) == [f"{OTHER}.md", f"{OTHER}.opus"]


def test_a_cut_off_delete_with_one_name_in_two_formats_keeps_what_may_be_the_others(folder, monkeypatch):
    """The audio of the deleted recording also belongs to the other one by its name. Nothing tells them apart."""
    manager = library(folder, row(folder), row(folder, STEM, "twin", suffix=".wav"))
    cut_off(monkeypatch, manager, "delete_file_with_retry", 0)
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


# --- Files that are in use --------------------------------------------------------------------------


def hold_when_renamed(monkeypatch, manager, *names):
    """Opens the renamed files just after the save, as a virus scanner does. Returns the open files."""
    handles = []
    save = manager._save_meetings_unlocked

    def then_open(rows):
        save(rows)
        handles.extend(open(next(manager.recordings_dir.glob(f".{name}.deleting.*")), "rb") for name in names)

    monkeypatch.setattr(manager, "_save_meetings_unlocked", then_open)
    monkeypatch.setattr("meeting_manager.time.sleep", lambda _seconds: None)
    return handles


needs_windows = pytest.mark.skipif(sys.platform != "win32", reason="only Windows refuses to remove an open file")


@needs_windows
@pytest.mark.parametrize("relative", [False, True])
def test_a_file_that_is_opened_during_the_delete_is_counted_and_goes_with_the_next_scan(folder, monkeypatch, relative):
    whole_recording(folder)
    if relative:
        monkeypatch.chdir(folder.parent)
    manager = MeetingManager(folder.name if relative else str(folder))
    handles = hold_when_renamed(monkeypatch, manager, f"{STEM}.wav", f"{STEM}.speakers.json")
    outcome = manager.delete_recording(ID)
    assert outcome == {"deleted": True, "filesLeft": 2, "filesKept": 0, "filesShared": 0}
    assert [item["id"] for item in manager.list_meetings()] == [OTHER_ID]
    assert scan(folder) == [OTHER_ID], "also while the files are still open"
    for handle in handles:
        handle.close()
    assert scan(folder) == [OTHER_ID]
    assert files(folder) == [f"{OTHER}.md", f"{OTHER}.opus"]


@needs_windows
def test_after_the_last_recording_an_open_file_is_not_promised_to_go(folder, monkeypatch):
    """A list without recordings can also be a lost one, so no scan removes anything then."""
    manager = library(folder, row(folder))
    handles = hold_when_renamed(monkeypatch, manager, f"{STEM}.opus")
    assert manager.delete_recording(ID) == {"deleted": True, "filesLeft": 0, "filesKept": 1, "filesShared": 0}
    handles[0].close()
    assert scan(folder) == []
    assert len(files(folder)) == 1


@needs_windows
@pytest.mark.parametrize("name", [f"{STEM}.opus", f"{STEM}.wav", f"{STEM}.speakers.json"])
def test_a_file_that_is_open_before_the_delete_undoes_it(folder, monkeypatch, name):
    manager, _rows, before = whole_recording(folder)
    monkeypatch.setattr("meeting_manager.time.sleep", lambda _seconds: None)
    with open(folder / name, "rb"):
        with pytest.raises(RuntimeError, match="WinError 32"):
            manager.delete_recording(ID)
    assert contents(folder) == before
    assert scan(folder) == [ID, OTHER_ID]


def test_the_answer_does_not_fail_after_the_save(folder, monkeypatch):
    manager, _rows, _before = whole_recording(folder)

    def refuse(_path, kind, **_retries):
        raise RuntimeError(f"Failed to delete {kind} file")

    monkeypatch.setattr(delete_tx, "delete_file_with_retry", refuse)
    save = manager._save_meetings_unlocked

    def then_lose_the_list(rows):
        save(rows)
        os.unlink(folder / "meetings.json")

    monkeypatch.setattr(manager, "_save_meetings_unlocked", then_lose_the_list)
    assert manager.delete_recording(ID) == {
        "deleted": True, "filesLeft": 0, "filesKept": OWN_FILES, "filesShared": 0,
    }
