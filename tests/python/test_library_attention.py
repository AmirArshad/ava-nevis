"""What "Needs attention" says about the recordings folder, and that asking changes nothing in it."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest
from filelock import FileLock

from backend.audio.capture_manifest import CaptureManifestCoordinator
from backend.meeting_manager import MeetingManager
from backend.meetings import attention, leftovers

ROOT = Path(__file__).resolve().parents[2]
NOW = datetime(2026, 12, 14, 9, 30, tzinfo=timezone.utc)
DAY = 86_400
STEM = "recording_2026-12-14T08-30-00-000Z"
START = "2026-12-14T08:30:00.000Z"
NOTHING = {
    "folderUnreadable": False, "captures": [], "damagedList": None, "missingAudio": [],
    "keptInDoubt": None, "leftOut": [],
}


@pytest.fixture
def folder(tmp_path):
    recordings = tmp_path / "recordings"
    recordings.mkdir()
    return recordings


def write(path: Path, content: bytes = b"audio", age_days: float = 0) -> Path:
    path.write_bytes(content)
    modified = NOW.timestamp() - age_days * DAY
    os.utime(path, (modified, modified))
    return path


def row(folder: Path, meeting_id: str, **fields):
    return {
        "id": meeting_id, "title": f"Title {meeting_id}", "date": "2026-12-01T10:00:00",
        "audioPath": str(folder / f"meeting_{meeting_id}.opus"),
        "transcriptPath": str(folder / f"meeting_{meeting_id}.md"), **fields,
    }


def save(folder: Path, *rows) -> None:
    write(folder / "meetings.json", json.dumps(rows).encode())


def capture(folder: Path, stem: str = STEM, *, state: str = "recording", **fields) -> Path:
    """An interrupted capture with 100 bytes of audio. ``fields`` replace those of the manifest."""
    session = CaptureManifestCoordinator.create(folder / f"{stem}.opus", started_at_ns=1, started_at_iso=START)
    for track in ("mic", "desktop"):
        session.add_track(track, sample_rate=48000, channels=1, dtype="<i2")
        (session.session_dir / f"{track}_0000.pcm.part").write_bytes(b"\1" * 50)
        session.commit_track(track, [f"{track}_0000.pcm.part"], committed_frames=25)
    session.set_state(state)
    session.close()
    if fields:
        manifest = session.session_dir / "manifest.json"
        manifest.write_text(json.dumps({**json.loads(manifest.read_text()), **fields}))
    return session.session_dir


def ask(folder: Path):
    return attention.library_attention(folder, NOW)


def snapshot(root: Path):
    return {
        (Path(top) / name).relative_to(root).as_posix(): (info.st_mtime_ns, info.st_size)
        for top, folders, files in os.walk(root)
        for name in (".", *folders, *files)
        for info in [os.lstat(Path(top) / name)]
    }


def link_folder(link: Path, target: Path) -> None:
    if sys.platform == "win32":
        # A junction needs no special right, unlike a symbolic link.
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], check=True, capture_output=True)
    else:
        link.symlink_to(target, target_is_directory=True)


# --- the reply changes nothing -------------------------------------------------------------------

@pytest.mark.parametrize("library", [b'[{"id": "a"}, 7', b"[]", None, b'[{"id": "a"}, {"id": "a"}, 7]'],
                         ids=["damaged", "empty", "missing", "duplicates"])
def test_the_command_changes_nothing_on_disk(folder, library):
    if library is not None:
        write(folder / "meetings.json", library, 30)
    capture(folder)
    capture(folder, "discarded", state="discarded")
    capture(folder, "newer", schemaVersion=99)
    (folder / "empty.capture").mkdir()
    (folder / "lost.capture").mkdir()
    write(folder / "lost.capture" / "mic_0000.pcm.part")
    (folder / ".meeting-import-20261214_093000").mkdir()
    write(folder / "meeting_20261214_093000.opus")
    write(folder / ".meeting_1.opus.deleting.4711")
    write(folder / "nothing.opus", b"")
    write(folder / "old.pcm.tmp", b"x")
    write(folder / "meetings.corrupt.20261214_093000.json", b"[]")
    before = snapshot(folder)

    done = subprocess.run(
        [sys.executable, str(ROOT / "backend" / "meeting_manager.py"), "--recordings-dir", str(folder), "attention"],
        capture_output=True, text=True, encoding="utf-8",
    )

    assert done.returncode == 0, done.stderr
    reply = json.loads(done.stdout)
    assert reply.keys() == NOTHING.keys()
    assert [item["kind"] for item in reply["captures"]] == ["no-manifest", "unreadable", "recoverable"]
    assert snapshot(folder) == before


def test_the_command_does_not_make_a_folder_that_is_not_there(tmp_path):
    gone = tmp_path / "recordings"
    assert ask(gone) == NOTHING
    assert not gone.exists()


def test_nothing_is_said_about_a_library_in_order(folder):
    save(folder, row(folder, "1"))
    write(folder / "meeting_1.opus")
    write(folder / "meeting_1.md", b"# Audio Transcript\n")
    assert ask(folder) == NOTHING


def test_a_folder_that_cannot_be_listed_is_not_a_folder_without_audio(folder, monkeypatch):
    save(folder, row(folder, "1"))

    def refuse(_path):
        raise PermissionError("no")

    monkeypatch.setattr(attention.os, "scandir", refuse)
    assert ask(folder) == {**NOTHING, "folderUnreadable": True}


def test_a_list_that_cannot_be_read_is_not_a_library_without_recordings(folder, monkeypatch):
    save(folder, row(folder, "1"))
    write(folder / ".meeting_1.opus.deleting.4711")
    read_bytes = Path.read_bytes

    def refuse(path):
        if path.name == "meetings.json":
            raise PermissionError("no")
        return read_bytes(path)

    monkeypatch.setattr(Path, "read_bytes", refuse)
    assert ask(folder) == {**NOTHING, "folderUnreadable": True}


def test_a_folder_that_goes_away_while_it_is_read_is_not_a_folder_without_audio(folder, monkeypatch):
    save(folder, row(folder, "1"))
    monkeypatch.setattr(attention, "_folder_is_there", lambda _folder: False)
    assert ask(folder) == {**NOTHING, "folderUnreadable": True}


# --- captures ------------------------------------------------------------------------------------

def test_an_interrupted_recording_can_be_recovered(folder):
    capture(folder)
    assert ask(folder)["captures"] == [{
        "kind": "recoverable", "folderName": f"{STEM}.capture", "startedAtIso": START,
        "approxDurationSeconds": 25 / 48000, "approxBytes": 100,
    }]


@pytest.mark.parametrize(("content", "reason"), [
    (b'{"schemaVersion": 1', "damaged"), (b"\xff\xfe\xfa", "damaged"), (b"[" * 100_000, "damaged"),
    (b'{"schemaVersion": 2, "state": "new"}', "newer-version"), (b"[]", "invalid"), (b'{"schemaVersion": 1}', "invalid"),
], ids=["cut-off", "no-text", "too-deep", "newer", "list", "fields"])
def test_a_recording_that_cannot_be_read_says_why(folder, content, reason):
    session = capture(folder)
    (session / "manifest.json").write_bytes(content)
    [found] = ask(folder)["captures"]
    # The folder still has the name that the recorder gave it, with the time in it.
    assert found == {
        "kind": "unreadable", "reason": reason, "folderName": session.name, "startedAtIso": "2026-12-14T08:30:00Z",
        "approxDurationSeconds": None, "approxBytes": 100,
    }


def test_a_manifest_that_may_not_be_opened_is_not_called_damaged(folder, monkeypatch):
    session = capture(folder)
    read_bytes = Path.read_bytes

    def refuse(path):
        if path.name == "manifest.json":
            raise PermissionError("no")
        return read_bytes(path)

    monkeypatch.setattr(Path, "read_bytes", refuse)
    [found] = ask(folder)["captures"]
    assert (found["folderName"], found["kind"], found["reason"]) == (session.name, "unreadable", "no-access")


def test_audio_without_a_manifest_is_named_but_not_offered(folder):
    lost = capture(folder)
    (lost / "manifest.json").unlink()
    assert ask(folder)["captures"] == [{
        "kind": "no-manifest", "folderName": lost.name, "startedAtIso": "2026-12-14T08:30:00Z",
        "approxDurationSeconds": None, "approxBytes": 100,
    }]


@pytest.mark.parametrize("listed", [True, False])
def test_a_saved_recording_whose_desktop_audio_was_kept_names_its_recording(folder, listed):
    capture(folder, state="complete", keepDesktopTrack=True)
    audio = write(folder / f"{STEM}.opus")
    save(folder, *([row(folder, "1", audioPath=str(audio))] if listed else []))
    [found] = ask(folder)["captures"]
    assert found["kind"] == "desktop-kept"
    assert (found["meetingId"], found["title"]) == (("1", "Title 1") if listed else (None, None))


def test_what_the_clean_up_removes_is_not_listed(folder):
    capture(folder, "discarded", state="discarded")
    empty = capture(folder, "empty", tracks={})
    for path in empty.glob("*.part"):
        path.unlink()
    (folder / "bare.capture").mkdir()
    assert ask(folder)["captures"] == []


@pytest.mark.parametrize("manifest", ["good", "damaged", "none"])
def test_a_capture_in_use_is_not_listed(folder, manifest):
    session = capture(folder)
    if manifest == "damaged":
        (session / "manifest.json").write_bytes(b"{")
    elif manifest == "none":
        (session / "manifest.json").unlink()
    with FileLock(str(session / "session.lock")):
        assert ask(folder)["captures"] == []
    assert len(ask(folder)["captures"]) == 1


def test_a_capture_that_is_being_created_is_not_listed(folder):
    session = capture(folder)
    (session / "manifest.json").unlink()
    with FileLock(str(folder / "capture_create.lock")):
        assert ask(folder)["captures"] == []


def test_a_link_to_a_capture_is_not_followed(folder, tmp_path):
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    link_folder(folder / "link.capture", capture(elsewhere))
    assert ask(folder)["captures"] == []


# --- the damaged list ---------------------------------------------------------------------------

def test_a_copy_of_a_damaged_list_says_how_many_recordings_it_holds(folder):
    damaged = json.dumps([row(folder, "1"), 7, row(folder, "2"), row(folder, "2")]).encode()
    write(folder / "meetings.corrupt.20261213_093000.json", damaged, 1)
    write(folder / "meetings.corrupt.20261201_093000.json", b"[]", 13)
    (folder / "meetings.corrupt.folder.json").mkdir()
    assert ask(folder)["damagedList"] == {"current": None, "copies": [
        {"name": "meetings.corrupt.20261213_093000.json", "sizeBytes": len(damaged),
         "modifiedIso": "2026-12-13T09:30:00.000Z", "recent": True, "recordingsKept": 2},
        {"name": "meetings.corrupt.20261201_093000.json", "sizeBytes": 2,
         "modifiedIso": "2026-12-01T09:30:00.000Z", "recent": False, "recordingsKept": None},
    ]}


@pytest.mark.parametrize(("age", "recent"), [(6.9, True), (7.1, False), (-1, True)])
def test_a_copy_is_recent_for_seven_days(folder, age, recent):
    write(folder / "meetings.corrupt.20261201_093000.json", b"[]", age)
    [copy] = ask(folder)["damagedList"]["copies"]
    # The newest is always counted.
    assert (copy["recent"], copy["recordingsKept"]) == (recent, 0)


def test_a_list_that_is_damaged_now_says_whether_a_copy_exists(folder):
    damaged = json.dumps([row(folder, "1"), 7]).encode()
    write(folder / "meetings.json", damaged)
    write(folder / "meeting_1.opus")
    assert ask(folder)["damagedList"] == {"current": {"copied": False, "recordingsKept": 1}, "copies": []}
    write(folder / "meetings.corrupt.20261213_093000.json", damaged)
    assert ask(folder)["damagedList"]["current"] == {"copied": True, "recordingsKept": 1}


def test_a_repaired_list_is_told_after_the_scan(folder):
    write(folder / "meetings.json", json.dumps([row(folder, "1"), 7]).encode())
    write(folder / "meeting_1.opus")
    MeetingManager(recordings_dir=str(folder)).scan_and_sync_recordings()
    [copy] = attention.library_attention(folder, datetime.now(timezone.utc))["damagedList"]["copies"]
    assert (copy["recent"], copy["recordingsKept"]) == (True, 1)


# --- missing audio ------------------------------------------------------------------------------

def test_a_recording_without_its_audio_file_is_named(folder):
    note = MeetingManager._build_pending_transcript_placeholder("meeting_2.opus")
    write(folder / "meeting_1.md", b"# Audio Transcript\n\nHello\n")
    write(folder / "meeting_2.md", note.encode())
    save(folder, row(folder, "1"), row(folder, "2"), row(folder, "3", title=None), row(folder, "4", audioPath=None))
    assert ask(folder)["missingAudio"] == [
        {"id": "1", "title": "Title 1", "hasTranscript": True},
        {"id": "2", "title": "Title 2", "hasTranscript": False},
        {"id": "3", "title": None, "hasTranscript": False},
        {"id": "4", "title": "Title 4", "hasTranscript": False},
    ]


def test_the_same_recording_twice_is_named_once(folder):
    save(folder, row(folder, "1"), row(folder, "1"))
    assert [item["id"] for item in ask(folder)["missingAudio"]] == ["1"]


def test_audio_that_is_there_under_another_spelling_is_not_missing(folder, tmp_path):
    write(folder / "meeting_1.opus")
    elsewhere = write(tmp_path / "elsewhere.opus")
    link_folder(tmp_path / "link", folder)
    paths = [
        "meeting_1.opus", os.path.join("recordings", "meeting_1.opus"), str(tmp_path / "link" / "meeting_1.opus"),
        str(folder / ".." / "recordings" / "meeting_1.opus"), "D:\\moved\\recordings\\meeting_1.opus",
        "/moved/recordings/meeting_1.opus", str(elsewhere),
    ]
    if sys.platform == "win32":
        paths += [str(folder / "MEETING_1.OPUS"), str(folder).upper() + "\\Meeting_1.opus"]
    save(folder, *(row(folder, str(index), audioPath=path) for index, path in enumerate(paths)))
    assert ask(folder)["missingAudio"] == []


@pytest.mark.skipif(sys.platform != "win32", reason="short names are a Windows matter")
def test_a_short_windows_path_is_not_missing(folder):
    import ctypes

    audio = write(folder / "meeting_20261214_093000.opus")
    short = ctypes.create_unicode_buffer(1024)
    ctypes.windll.kernel32.GetShortPathNameW(str(audio), short, 1024)
    if Path(short.value).name == audio.name:
        pytest.skip("this disk makes no short names")
    save(folder, row(folder, "1", audioPath=short.value))
    assert ask(folder)["missingAudio"] == []


def test_a_file_outside_the_recordings_folder_is_not_called_missing(folder, tmp_path):
    save(folder, row(folder, "1", audioPath=str(tmp_path / "gone" / "x.opus")), row(folder, "2", audioPath="\0"))
    assert ask(folder)["missingAudio"] == []


def test_an_audio_file_that_may_not_be_looked_at_is_not_called_missing(folder, monkeypatch):
    save(folder, row(folder, "1"))
    stat = os.stat

    def refuse(path, *args, **kwargs):
        if str(path).endswith("meeting_1.opus"):
            raise PermissionError("no")
        return stat(path, *args, **kwargs)

    monkeypatch.setattr(attention.os, "stat", refuse)
    assert ask(folder)["missingAudio"] == []


def test_a_list_that_changes_while_the_folder_is_read_is_read_again(folder, monkeypatch):
    save(folder, row(folder, "1"))
    scandir = os.scandir
    changes = [lambda: write(folder / "meetings.json", b"[ ]", -1)]

    def change_the_list_first(path):
        while changes:
            changes.pop()()
        return scandir(path)

    monkeypatch.setattr(attention.os, "scandir", change_the_list_first)
    assert ask(folder) == NOTHING


# --- files kept in doubt ------------------------------------------------------------------------

@pytest.mark.parametrize("library", ["empty", "damaged"])
def test_leftovers_that_nobody_can_judge_are_counted(folder, library):
    write(folder / "meeting_1.opus")
    write(folder / "meetings.json", b"[]" if library == "empty" else json.dumps([row(folder, "1"), 7]).encode())
    write(folder / ".meeting_9.opus.deleting.4711", b"12345")
    write(folder / ".meeting_9.md.deleting.4711", b"123")
    # The scan lists the audio of an unfinished import again, so only an empty marker is left of it.
    (folder / ".meeting-import-20261214_093000").mkdir()
    assert ask(folder)["keptInDoubt"] == {"count": 2, "totalBytes": 8}
    MeetingManager(recordings_dir=str(folder)).scan_and_sync_recordings()
    assert ask(folder)["keptInDoubt"] == {"count": 2, "totalBytes": 8}


def test_a_leftover_that_the_next_scan_settles_is_not_in_doubt(folder):
    write(folder / leftovers.DOUBT_FILE, b"[]")
    write(folder / "meeting_1.opus")
    write(folder / ".meeting_1.md.deleting.4711")
    write(folder / ".meeting_9.opus.deleting.4711")
    save(folder, row(folder, "1"))
    assert ask(folder)["keptInDoubt"] is None


# --- files that the scan leaves out -------------------------------------------------------------

def test_files_that_the_scan_leaves_out_are_counted_by_reason(folder):
    write(folder / "meeting_1.opus")
    save(folder, row(folder, "1"))
    for name in ("nothing.opus", "nothing.wav", "noted.wav", "worth.opus", "meeting_1.wav"):
        write(folder / name, b"")
    write(folder / "noted.md", MeetingManager._build_pending_transcript_placeholder("noted.wav").encode())
    write(folder / "worth.md", b"# Audio Transcript\n\nHello\n")
    write(folder / "new.opus")
    manager = MeetingManager(recordings_dir=str(folder))
    assert ask(folder)["leftOut"] == [{"reason": "empty", "count": 2, "totalBytes": 0}]
    manager.scan_and_sync_recordings()
    assert len(manager.scan_left_out) == 2
    assert ask(folder)["leftOut"] == [{"reason": "empty", "count": 2, "totalBytes": 0}]


def test_names_that_the_scan_cannot_use_are_counted_as_it_leaves_them_out(folder):
    try:
        write(folder / f"{'s' * 205}.WAV", b"12345")
    except OSError:
        pytest.skip("this system takes no path of that length")
    write(folder / f"{'t' * 205}.wav")
    write(folder / f"{'t' * 205}.md", b"# Audio Transcript\n\nHello\n")
    write(folder / f"{'u' * 234}.wav")
    write(folder / f"{'u' * 234}.md", b"# Audio Transcript\n\nHello\n")
    expected = [{"reason": "long-name", "count": 2, "totalBytes": 10}]
    try:
        write(folder / os.fsdecode(b"caf\xe9.wav"), b"123")
        expected.append({"reason": "unreadable-name", "count": 1, "totalBytes": 3})
    except (OSError, UnicodeError):
        pass  # This disk refuses such names.
    counts = {entry["reason"]: entry for entry in expected}
    assert {entry["reason"]: entry for entry in ask(folder)["leftOut"]} == counts
    manager = MeetingManager(recordings_dir=str(folder))
    manager.scan_and_sync_recordings()
    assert sorted(entry["reason"] for entry in manager.scan_left_out) == sorted(
        reason for reason, entry in counts.items() for _ in range(entry["count"]))
    assert {entry["reason"]: entry for entry in ask(folder)["leftOut"]} == counts


def test_a_file_whose_name_the_disk_takes_for_a_listed_one_is_counted(folder):
    write(folder / "MEETING_1.wav", b"12345")
    if not (folder / "meeting_1.wav").exists():
        pytest.skip("this disk tells the two names apart")
    write(folder / "meeting_1.opus")
    save(folder, row(folder, "1"))
    assert ask(folder)["leftOut"] == [{"reason": "same-name", "count": 1, "totalBytes": 5}]


def test_a_junction_cannot_supply_or_receive_leftovers(folder, tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    write(outside / ".meeting_1.opus.deleting.123")
    write(outside / ".unknown.wav.deleting.123")
    link_folder(folder / "linked", outside)
    save(folder, row(folder, "1"))
    before = snapshot(outside)
    manager = MeetingManager(str(folder))
    doubt = ask(folder)["keptInDoubt"]
    leftovers.record_doubt(manager)
    leftovers.settle_interrupted_deletes(manager)
    assert snapshot(outside) == before
    assert doubt is None
    assert json.loads((folder / leftovers.DOUBT_FILE).read_text()) == []


def test_attention_skips_linked_audio_and_transcripts(folder, tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    write(outside / "sound.opus")
    write(outside / "words.md", b"private")
    linked = folder / "linked"
    link_folder(linked, outside)
    save(folder, row(folder, "1", audioPath=str(linked / "sound.opus"), transcriptPath=str(linked / "words.md")),
         row(folder, "2", transcriptPath=str(linked / "words.md")))
    assert [(r["id"], r["hasTranscript"]) for r in ask(folder)["missingAudio"]] == [("1", False), ("2", False)]


def test_audio_extensions_on_directories_are_ignored(folder):
    (folder / "notes.opus").mkdir()
    (folder / "backup.wav").mkdir()
    assert ask(folder) == NOTHING


def test_windows_audio_name_is_listed_on_posix(folder, monkeypatch):
    from pathlib import PurePosixPath

    audio = write(folder / "sound.opus", b"")
    monkeypatch.setattr(attention, "Path", PurePosixPath)
    assert attention._left_out([audio], [{"audioPath": r"D:\old\sound.opus"}]) == []


def test_attention_ignores_file_links(folder, tmp_path):
    outside = write(tmp_path / "private", b"private")
    try:
        (folder / "meeting_1.opus").symlink_to(outside)
        (folder / "meeting_1.md").symlink_to(outside)
    except OSError:
        pytest.skip("this account may not make links")
    save(folder, row(folder, "1"))
    assert ask(folder)["missingAudio"] == [{"id": "1", "title": "Title 1", "hasTranscript": False}]


def test_has_transcript_reads_only_prefix_for_large_real_transcript(folder, monkeypatch):
    large_md = folder / "large.md"
    large_md.write_text("Hello team. " * 4000, encoding="utf-8")
    save(folder, row(folder, "1", transcriptPath=str(large_md)))

    read_sizes = []
    real_open = open

    def spy_open(file, *args, **kwargs):
        handle = real_open(file, *args, **kwargs)
        if Path(file) == large_md:
            orig_read = handle.read

            def counting_read(size=-1):
                data = orig_read(size)
                read_sizes.append(len(data))
                return data

            handle.read = counting_read
        return handle

    monkeypatch.setattr("builtins.open", spy_open)
    assert ask(folder)["missingAudio"] == [{"id": "1", "title": "Title 1", "hasTranscript": True}]
    assert read_sizes and sum(read_sizes) <= 8193


def test_corrupt_backup_inspection_caches_by_stat_and_stays_read_only(folder, monkeypatch):
    backup = folder / "meetings.corrupt.20260101-120000.json"
    backup.write_text('[{"id": "a", "title": "A"}]', encoding="utf-8")
    before_names = sorted(p.name for p in folder.iterdir())
    attention._CORRUPT_BACKUP_CACHE.clear()

    reads = 0
    real_read_library = attention._read_library

    def counting_read(path):
        nonlocal reads
        if path == backup:
            reads += 1
        return real_read_library(path)

    monkeypatch.setattr(attention, "_read_library", counting_read)
    first = ask(folder)["damagedList"]
    second = ask(folder)["damagedList"]
    assert first["copies"][0]["recordingsKept"] == 1
    assert second["copies"][0]["recordingsKept"] == 1
    assert reads == 1, "unchanged corrupt backup is served from read-only stat cache"
    assert sorted(p.name for p in folder.iterdir()) == before_names


def test_large_real_transcript_starting_with_recording_heading_stays_on_prefix_fast_path(folder, monkeypatch):
    transcript = folder / "meeting_1.md"
    transcript.write_text("# Recording 2026-01-07\n\n" + ("spoken line\n" * 2000), encoding="utf-8")
    save(folder, row(folder, "1"))
    real_open = open
    read_sizes = []

    def spy_open(file, *args, **kwargs):
        handle = real_open(file, *args, **kwargs)
        if Path(file) == transcript:
            orig_read = handle.read

            def wrapped_read(size=-1):
                chunk = orig_read(size)
                read_sizes.append(len(chunk))
                return chunk

            handle.read = wrapped_read
        return handle

    monkeypatch.setattr("builtins.open", spy_open)
    assert ask(folder)["missingAudio"] == [{"id": "1", "title": "Title 1", "hasTranscript": True}]
    assert read_sizes and sum(read_sizes) <= 8193
