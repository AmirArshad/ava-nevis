"""A discard when the "discarded" mark cannot be written, as on a full disk. Real files."""

from __future__ import annotations

import errno
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pytest

from backend.audio import capture_discard, capture_manifest
from backend.audio.capture_discard import CaptureDiscardError, cancel_failure_message
from backend.audio.capture_manifest import (
    CaptureManifestCoordinator,
    CaptureManifestError,
    mark_capture_discarded_and_cleanup,
)
from backend.audio.capture_recovery import list_interrupted_captures, recover_captures
from backend.meetings.attention import library_attention
from backend.meetings.scan_import import cleanup_discarded_capture_sessions, select_scannable_audio_files

FRAMES = 4800
MIC = ["mic_0000.pcm.part", "mic_0001.pcm.part"]
DESKTOP = ["desktop_0000.pcm.part"]


@pytest.fixture
def capture(tmp_path):
    """A running capture with two microphone files, one desktop file and one file not committed yet."""
    recordings = tmp_path / "recordings"
    coordinator = CaptureManifestCoordinator.create(
        recordings / "recording_1.opus", started_at_ns=7, started_at_iso="2026-07-13T18:00:00.000Z")
    coordinator.set_processing_profile("windows-v1")
    coordinator.set_mix_params()
    for name, segments in (("mic", MIC), ("desktop", DESKTOP)):
        coordinator.add_track(name, sample_rate=48000, channels=2, dtype="<i2")
        for segment in segments:
            (coordinator.session_dir / segment).write_bytes(np.ones((FRAMES, 2), dtype="<i2").tobytes())
        coordinator.commit_track(name, segments, committed_frames=FRAMES * len(segments))
    coordinator.set_include_desktop(True)
    (coordinator.session_dir / "mic_0002.pcm.part").write_bytes(b"\x01\x00" * 8)
    yield coordinator
    coordinator.close()


def fill_disk(monkeypatch, *, room_after=None):
    """No manifest can be written: the disk is full. ``room_after`` says when there is room again."""
    real = open

    def full(path, mode="r", *args, **kwargs):
        if str(path).endswith(".json.tmp") and "w" in mode and not (room_after and room_after()):
            real(path, mode, *args, **kwargs).close()
            raise OSError(errno.ENOSPC, "No space left on device")
        return real(path, mode, *args, **kwargs)

    monkeypatch.setattr(capture_manifest, "open", full, raising=False)


def refuse_in_place(monkeypatch):
    monkeypatch.setattr(capture_discard, "_mark_in_place", lambda _coordinator: None)


def lock_files(monkeypatch, *names):
    """These files cannot be deleted, as when another program holds them open on Windows."""
    real = os.unlink

    def unlink(path, *args, **kwargs):
        if Path(path).name in names:
            raise PermissionError(errno.EACCES, "in use", str(path))
        return real(path, *args, **kwargs)

    monkeypatch.setattr(os, "unlink", unlink)
    monkeypatch.setattr(capture_discard, "_LOCKED_BACKOFF_S", ())


def deleted_in_order(monkeypatch):
    names = []
    real = os.unlink
    monkeypatch.setattr(os, "unlink", lambda path, *a, **k: (names.append(Path(path).name), real(path, *a, **k))[1])
    return names


def link_folder(link: Path, target: Path) -> None:
    if sys.platform == "win32":
        # A junction needs no special right, unlike a symbolic link.
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], check=True, capture_output=True)
    else:
        link.symlink_to(target, target_is_directory=True)


def state_of(session_dir: Path) -> str:
    return json.loads((session_dir / "manifest.json").read_text(encoding="utf-8"))["state"]


def nothing_is_offered(recordings: Path) -> bool:
    return list_interrupted_captures(recordings) == [] and select_scannable_audio_files(recordings) == []


def test_a_full_disk_does_not_keep_a_discarded_recording(capture, monkeypatch):
    fill_disk(monkeypatch)
    names = deleted_in_order(monkeypatch)
    assert mark_capture_discarded_and_cleanup(capture) == capture.session_dir
    assert not capture.session_dir.exists()
    assert nothing_is_offered(capture.session_dir.parent)
    # The manifest goes after every audio file. The microphone goes first, see the module.
    audio = [name for name in names if name.endswith(".part")]
    assert audio == [*MIC, "mic_0002.pcm.part", *DESKTOP]
    assert names.index("manifest.json") > max(names.index(name) for name in audio)


def test_the_mark_is_written_as_soon_as_a_deleted_file_has_made_room(capture, monkeypatch):
    first = capture.session_dir / MIC[0]
    fill_disk(monkeypatch, room_after=lambda: not first.exists())
    seen = []
    real = capture_discard._remove

    def remove(path):
        seen.append((path.name, state_of(capture.session_dir)))
        return real(path)

    monkeypatch.setattr(capture_discard, "_remove", remove)
    mark_capture_discarded_and_cleanup(capture)
    assert seen[:2] == [(MIC[0], "recording"), (MIC[1], "discarded")]
    assert not capture.session_dir.exists()


def test_audio_that_cannot_be_deleted_is_reported_and_never_offered(capture, monkeypatch):
    fill_disk(monkeypatch)
    with monkeypatch.context() as patch:
        lock_files(patch, MIC[1])
        with pytest.raises(CaptureDiscardError) as failure:
            mark_capture_discarded_and_cleanup(capture)
    assert str(failure.value) == (
        'The recording could not be fully deleted. Delete "recording_1.capture" '
        "from your recordings folder.")
    left = {path.name for path in capture.session_dir.iterdir()}
    assert left - {"session.lock", "manifest.json.tmp"} == {MIC[1], "manifest.json"}
    # The mark went into the manifest that was there, so the next look only deletes the rest.
    assert state_of(capture.session_dir) == "discarded"
    assert nothing_is_offered(capture.session_dir.parent)
    assert not capture.session_dir.exists()


@pytest.mark.parametrize("locked", [[MIC[1]], ["mic_0002.pcm.part"], DESKTOP])
def test_what_is_left_without_a_mark_is_never_saved_as_a_recording(capture, monkeypatch, locked):
    """Without any mark the capture is still offered. Its recovery then fails and saves nothing."""
    recordings = capture.session_dir.parent
    refuse_in_place(monkeypatch)
    with monkeypatch.context() as patch:
        fill_disk(patch)
        lock_files(patch, *locked)
        with pytest.raises(CaptureDiscardError):
            mark_capture_discarded_and_cleanup(capture)
    assert state_of(capture.session_dir) == "recording"
    assert select_scannable_audio_files(recordings) == []
    assert [item["outputStem"] for item in list_interrupted_captures(recordings)] == ["recording_1"]
    result = recover_captures(recordings, [capture.session_dir])
    assert (result["recovered"], len(result["failed"])) == ([], 1)
    assert list(recordings.glob("*.opus")) == list(recordings.glob("*.wav")) == []


def test_a_manifest_that_cannot_be_deleted_gets_the_mark(capture, monkeypatch):
    """All audio is gone, so this is no error for the user. The rest must not be offered."""
    fill_disk(monkeypatch)
    with monkeypatch.context() as patch:
        lock_files(patch, "manifest.json")
        assert mark_capture_discarded_and_cleanup(capture) == capture.session_dir
        assert not list(capture.session_dir.glob("*.part"))
        assert state_of(capture.session_dir) == "discarded"
    assert cleanup_discarded_capture_sessions(capture.session_dir.parent) == 1
    assert not capture.session_dir.exists()


def test_a_folder_that_became_a_link_is_left_alone(capture, monkeypatch, tmp_path):
    """Even when the folder it leads to looks like this capture."""
    elsewhere = tmp_path / "elsewhere" / "recording_1.capture"
    elsewhere.mkdir(parents=True)
    for path in capture.session_dir.iterdir():
        if path.name != "session.lock":
            (elsewhere / path.name).write_bytes(path.read_bytes())
    before = {path.name: path.read_bytes() for path in elsewhere.iterdir()}
    link = tmp_path / "other" / "recording_1.capture"
    link.parent.mkdir()
    link_folder(link, elsewhere)
    capture._session_dir = link
    fill_disk(monkeypatch)
    try:
        with pytest.raises(CaptureDiscardError):
            mark_capture_discarded_and_cleanup(capture)
        assert {path.name: path.read_bytes() for path in elsewhere.iterdir()} == before
    finally:
        os.unlink(link)


def test_a_link_inside_the_capture_is_removed_and_not_followed(capture, monkeypatch, tmp_path):
    kept = tmp_path / "music"
    kept.mkdir()
    (kept / "song.wav").write_bytes(b"keep")
    link_folder(capture.session_dir / "link", kept)
    fill_disk(monkeypatch)
    mark_capture_discarded_and_cleanup(capture)
    assert not capture.session_dir.exists()
    assert (kept / "song.wav").read_bytes() == b"keep"


def test_a_manifest_that_can_neither_be_deleted_nor_marked_is_not_offered(capture, monkeypatch):
    """Another program holds the manifest for the whole discard. It still names audio, and none is left."""
    recordings = capture.session_dir.parent
    refuse_in_place(monkeypatch)
    with monkeypatch.context() as patch:
        fill_disk(patch)
        lock_files(patch, "manifest.json")
        assert mark_capture_discarded_and_cleanup(capture) == capture.session_dir
    assert state_of(capture.session_dir) == "recording"
    assert not list(capture.session_dir.glob("*.part"))
    capture.close()
    assert nothing_is_offered(recordings)
    # For a day it could also be a capture whose audio is still being copied back.
    assert capture.session_dir.exists()
    assert library_attention(recordings, datetime.now(timezone.utc))["captures"] == []
    a_day_later = time.time() + 25 * 3600
    monkeypatch.setattr(time, "time", lambda: a_day_later)
    assert nothing_is_offered(recordings)
    assert not capture.session_dir.exists()


def test_a_capture_that_lost_only_a_part_of_its_audio_is_still_offered(capture):
    recordings = capture.session_dir.parent
    for name in (*MIC, "mic_0002.pcm.part"):
        (capture.session_dir / name).unlink()
    capture.close()
    assert [item["outputStem"] for item in list_interrupted_captures(recordings)] == ["recording_1"]
    assert (capture.session_dir / DESKTOP[0]).is_file()


@pytest.mark.parametrize("wrong", ["place", "name", "file-name", "recording", "manifest", "manifest-link"])
def test_a_folder_that_is_not_this_capture_is_left_alone(capture, monkeypatch, tmp_path, wrong):
    manifest = capture.session_dir / "manifest.json"
    data = json.loads(manifest.read_text(encoding="utf-8"))
    if wrong == "place":
        capture._session_dir = tmp_path / "recordings"
    elif wrong == "name":
        copy = tmp_path / "recordings" / "a copy.capture"
        copy.mkdir()
        for path in capture.session_dir.iterdir():
            if path.name != "session.lock":
                (copy / path.name).write_bytes(path.read_bytes())
        capture._session_dir = copy
    elif wrong == "manifest-link":
        if os.name == "nt":
            pytest.skip("a link to a file needs extra rights on Windows")
        moved = tmp_path / "manifest.json"
        os.replace(manifest, moved)
        manifest.symlink_to(moved)
    else:
        manifest.write_text({
            "file-name": json.dumps({**data, "outputStem": "recording_2"}),
            "recording": json.dumps({**data, "startedAtMonotonicNs": 8}),
            "manifest": "{",
        }[wrong], encoding="utf-8")
    files = {path: path.stat().st_size for path in (tmp_path / "recordings").rglob("*.part")}
    fill_disk(monkeypatch)
    with pytest.raises(CaptureDiscardError) as failure:
        mark_capture_discarded_and_cleanup(capture)
    assert {path: path.stat().st_size for path in (tmp_path / "recordings").rglob("*.part")} == files
    # Nobody is told to delete a folder that may be something else.
    assert str(failure.value) == (
        f'The recording could not be fully deleted. "{capture.session_dir.name}" '
        "in your recordings folder was left as it is.")


def test_a_manifest_that_another_program_holds_for_a_moment_is_read_again(capture, monkeypatch):
    fill_disk(monkeypatch)
    monkeypatch.setattr(capture_discard, "_LOCKED_BACKOFF_S", (0, 0, 0))
    real = Path.read_text
    refusals = []

    def read_text(path, *args, **kwargs):
        if path.name == "manifest.json" and len(refusals) < 3:
            refusals.append(path)
            raise PermissionError(errno.EACCES, "in use", str(path))
        return real(path, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", read_text)
    assert mark_capture_discarded_and_cleanup(capture) == capture.session_dir
    assert len(refusals) == 3
    assert not capture.session_dir.exists()


def test_a_capture_that_is_gone_already_is_discarded(capture, tmp_path):
    capture._file_lock.release()  # Windows does not move the folder of an open file.
    os.rename(capture.session_dir, tmp_path / "moved")
    assert mark_capture_discarded_and_cleanup(capture) == capture.session_dir


def test_the_reply_to_the_page_is_the_sentence_about_the_audio_that_is_left():
    left = CaptureDiscardError("recording_1.capture")
    closed = CaptureManifestError("closed")
    # A recorder tries a failed cancel once more. The capture is closed by then.
    assert cancel_failure_message(left, closed) == str(left)
    assert cancel_failure_message(RuntimeError("stream"), left) == str(left)
    assert cancel_failure_message(RuntimeError("a"), RuntimeError("b")) == "Recorder failed: a; cancel also failed: b"
