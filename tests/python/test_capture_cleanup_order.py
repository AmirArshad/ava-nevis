"""Every clean-up of a capture folder deletes the manifest last. Real files, real open handles on Windows."""

from __future__ import annotations

import contextlib
import errno
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

import backend.audio.streaming_post_processor as spp
from backend.audio.capture_manifest import (
    CaptureManifestCoordinator,
    MANIFEST_FILENAME,
    SESSION_LOCK_FILENAME,
    discard_capture_session,
    mark_capture_discarded_and_cleanup,
)
from backend.audio.capture_recovery import list_interrupted_captures
from backend.audio.constants import FINAL_CAPTURE_PCM_NAME, NORMALIZED_MIC_NAME
from backend.meetings.scan_import import recover_or_cleanup_recorder_temps, select_scannable_audio_files

MIC = ["mic_0000.pcm.part", "mic_0001.pcm.part"]
LATE = "mic_0002.pcm.part"  # On disk, but not in the manifest yet.
FRAMES = 480


@pytest.fixture
def capture(tmp_path):
    recordings = tmp_path / "recordings"
    coordinator = CaptureManifestCoordinator.create(
        recordings / "recording_1.opus", started_at_ns=7, started_at_iso="2026-07-13T18:00:00.000Z")
    coordinator.set_processing_profile("windows-v1")
    coordinator.add_track("mic", sample_rate=48000, channels=2, dtype="<i2")
    for name in (*MIC, LATE, NORMALIZED_MIC_NAME, FINAL_CAPTURE_PCM_NAME, f"{MANIFEST_FILENAME}.tmp"):
        (coordinator.session_dir / name).write_bytes(b"\1\0" * 2 * FRAMES)
    coordinator.commit_track("mic", MIC, committed_frames=FRAMES * len(MIC))
    (coordinator.session_dir / f"{MANIFEST_FILENAME}.tmp").write_bytes(b"{")
    (coordinator.session_dir / "notes").mkdir()
    (coordinator.session_dir / "notes" / "a.txt").write_bytes(b"a")
    yield coordinator
    coordinator.close()


def failed_start(coordinator):
    coordinator.close()
    discard_capture_session(coordinator.session_dir)


def saved(coordinator):
    """The end of every save: the output is verified and the manifest is complete."""
    (coordinator.session_dir.parent / "recording_1.opus").write_bytes(b"opus")
    coordinator.set_final_relative_path("recording_1.opus")
    coordinator.set_state("complete")
    spp._cleanup_finalized_session(coordinator)


def saved_earlier(coordinator):
    """A recovery finds the finished file of an earlier run and only cleans up."""
    (coordinator.session_dir.parent / "recording_1.opus").write_bytes(b"opus")
    coordinator.set_final_relative_path("recording_1.opus")
    coordinator.set_state("complete")
    coordinator.close()
    spp.remove_completed_capture(coordinator.session_dir, coordinator.to_dict())


def scan(coordinator):
    coordinator.set_state("discarded")
    coordinator.close()
    recover_or_cleanup_recorder_temps(coordinator.session_dir.parent)


CLEANERS = {
    "discard": mark_capture_discarded_and_cleanup,
    "failed-start": failed_start,
    "saved": saved,
    "saved-earlier": saved_earlier,
    "scan": scan,
}


@pytest.fixture(params=CLEANERS)
def clean_up(request):
    return CLEANERS[request.param]


def deleted_in_order(monkeypatch):
    names = []
    real = os.unlink

    def unlink(path, *args, **kwargs):
        real(path, *args, **kwargs)
        names.append(Path(path).name)

    monkeypatch.setattr(os, "unlink", unlink)
    return names


@contextlib.contextmanager
def held_by_another_program(path: Path, monkeypatch):
    """Windows deletes no file that a program holds open. Elsewhere only a refused delete can show this."""
    if sys.platform == "win32":
        with open(path, "rb"):
            yield
        return
    real = os.unlink

    def unlink(target, *args, **kwargs):
        if Path(target).name == path.name:
            raise PermissionError(errno.EACCES, "in use", str(target))
        return real(target, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(os, "unlink", unlink)
        yield


def link_folder(link: Path, target: Path) -> None:
    if sys.platform == "win32":
        # A junction needs no special right, unlike a symbolic link.
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], check=True, capture_output=True)
    else:
        link.symlink_to(target, target_is_directory=True)


def state_of(session_dir: Path) -> str:
    return json.loads((session_dir / MANIFEST_FILENAME).read_text(encoding="utf-8"))["state"]


def files_of(folder: Path):
    return {path.relative_to(folder).as_posix(): path.read_bytes() for path in folder.rglob("*") if path.is_file()}


def test_the_manifest_goes_after_every_other_file(capture, monkeypatch, clean_up):
    names = deleted_in_order(monkeypatch)
    clean_up(capture)
    assert not capture.session_dir.exists()
    session_files = [*MIC, LATE, NORMALIZED_MIC_NAME, FINAL_CAPTURE_PCM_NAME, "a.txt"]
    assert set(session_files) <= set(names)
    assert names.index(MANIFEST_FILENAME) > max(names.index(name) for name in session_files)


@pytest.mark.parametrize("held", [MIC[0], LATE, FINAL_CAPTURE_PCM_NAME, "notes/a.txt"])
def test_a_held_file_keeps_the_manifest_and_the_next_clean_up_finishes(capture, monkeypatch, clean_up, held):
    session, recordings = capture.session_dir, capture.session_dir.parent
    with held_by_another_program(session / held, monkeypatch):
        clean_up(capture)
        assert (session / held).is_file()
        # Everything else is gone, and what is left can be told from an interrupted recording.
        assert set(files_of(session)) - {SESSION_LOCK_FILENAME} == {held, MANIFEST_FILENAME}
        assert state_of(session) == "discarded"
        assert list_interrupted_captures(recordings) == []
        assert (session / MANIFEST_FILENAME).is_file()
        # The finished file beside it is not hidden from History.
        assert select_scannable_audio_files(recordings) == sorted(recordings.glob("*.opus"))
    recover_or_cleanup_recorder_temps(recordings)
    assert not session.exists()


@pytest.mark.parametrize("state", ["recording", "complete"])
def test_a_held_manifest_is_marked_where_it_is(capture, monkeypatch, state):
    session = capture.session_dir
    capture.set_state(state)
    capture.close()
    with held_by_another_program(session / MANIFEST_FILENAME, monkeypatch):
        discard_capture_session(session)
        assert set(files_of(session)) - {SESSION_LOCK_FILENAME, f"{MANIFEST_FILENAME}.tmp"} == {MANIFEST_FILENAME}
        assert state_of(session) == "discarded"
        assert list_interrupted_captures(session.parent) == []
    recover_or_cleanup_recorder_temps(session.parent)
    assert not session.exists()


@pytest.mark.parametrize("cut_after", range(4))
def test_a_discard_that_is_cut_off_never_comes_back(capture, monkeypatch, cut_after):
    """Like a power cut in the middle of the delete, after any number of files."""
    real, done = os.unlink, []

    def unlink(path, *args, **kwargs):
        if len(done) == cut_after:
            raise KeyboardInterrupt
        done.append(path)
        return real(path, *args, **kwargs)

    with monkeypatch.context() as patch, pytest.raises(KeyboardInterrupt):
        patch.setattr(os, "unlink", unlink)
        # The lock file of a closed session is deleted too, and is not what this test counts.
        patch.setattr(capture, "close", capture._file_lock.release)
        mark_capture_discarded_and_cleanup(capture)
    assert state_of(capture.session_dir) == "discarded"
    assert list_interrupted_captures(capture.session_dir.parent) == []
    assert not capture.session_dir.exists()


def test_a_capture_that_could_not_be_created_is_deleted_with_the_manifest_last(tmp_path, monkeypatch):
    real = CaptureManifestCoordinator._write_atomic_unlocked

    def write_then_fail(coordinator):
        real(coordinator)
        (coordinator.session_dir / MIC[0]).write_bytes(b"")
        raise OSError("disk error")

    monkeypatch.setattr(CaptureManifestCoordinator, "_write_atomic_unlocked", write_then_fail)
    names = deleted_in_order(monkeypatch)
    with pytest.raises(OSError, match="disk error"):
        CaptureManifestCoordinator.create(
            tmp_path / "recording_1.opus", started_at_ns=7, started_at_iso="2026-07-13T18:00:00.000Z")
    assert not (tmp_path / "recording_1.capture").exists()
    assert names.index(MANIFEST_FILENAME) > names.index(MIC[0])


@pytest.mark.parametrize("remove", [
    discard_capture_session,
    spp.cleanup_completed_capture_session,
    lambda link: recover_or_cleanup_recorder_temps(link.parent),
    lambda link: list_interrupted_captures(link.parent),
], ids=["discard", "saved", "scan", "list"])
def test_a_capture_folder_that_is_a_link_is_left_alone(capture, tmp_path, remove):
    capture.set_state("discarded")
    capture.close()
    before = files_of(capture.session_dir)
    link = tmp_path / "other" / "recording_1.capture"
    link.parent.mkdir()
    link_folder(link, capture.session_dir)
    try:
        remove(link)
        assert files_of(capture.session_dir) == before
        assert os.path.lexists(link)
    finally:
        if os.path.lexists(link):
            os.unlink(link)


def test_a_link_inside_a_capture_is_deleted_and_not_followed(capture, tmp_path, clean_up):
    music = tmp_path / "music"
    music.mkdir()
    (music / "song.wav").write_bytes(b"keep")
    link_folder(capture.session_dir / "link", music)
    link_folder(capture.session_dir / "notes" / "link", music)
    clean_up(capture)
    assert not capture.session_dir.exists()
    assert (music / "song.wav").read_bytes() == b"keep"


def test_finalize_complete_capture_with_caller_coordinator_marks_held_rest_discarded(capture, monkeypatch):
    """Caller-owned coordinator still holds session.lock when a held file blocks cleanup: must still mark discarded."""
    session, recordings = capture.session_dir, capture.session_dir.parent
    final_opus = recordings / "recording_1.opus"
    final_opus.write_bytes(b"opus")
    capture.set_final_relative_path("recording_1.opus")
    capture.set_state("complete")
    monkeypatch.setattr(spp, "probe_audio_duration_seconds", lambda *_a, **_kw: 0.02)
    monkeypatch.setattr(spp, "look_at_finished_file", lambda *_a, **_kw: "sound")
    monkeypatch.setattr(spp, "sync_saved_file", lambda *_a, **_kw: None)

    with held_by_another_program(session / MIC[0], monkeypatch):
        result = spp._finish_completed_capture(
            capture,
            capture.to_dict(),
            final_opus,
            "ffmpeg",
            owns_coordinator=False,
            recovered=False,
            before_cleanup=None,
        )
        assert result is not None
        assert state_of(session) == "discarded"
    capture.close()
    assert list_interrupted_captures(recordings) == []
    recover_or_cleanup_recorder_temps(recordings)
    assert not session.exists()
