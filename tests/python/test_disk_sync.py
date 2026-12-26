"""What is forced to disk, and how far: on macOS a plain flush can stop in the cache of the drive."""

from __future__ import annotations

import errno
import json
import os
import sys
from pathlib import Path

import numpy as np
import pytest
from fake_disk import FOLDER, FakeDisk

from backend.audio import disk_sync
from backend.audio.capture_manifest import CaptureManifestCoordinator
from backend.audio.capture_recovery import write_recovery_handoff
from backend.audio.track_spool import TrackSpool
from meeting_manager import MeetingManager
from meetings import store

UNSUPPORTED = [errno.ENOTSUP, errno.ENOTTY, errno.EINVAL]


@pytest.fixture
def disk(tmp_path, monkeypatch):
    def make(platform, **refuse):
        flushed = []
        fake = FakeDisk(monkeypatch, tmp_path, platform, flushed.append, **refuse)
        fake.flushed = flushed
        return fake

    return make


def saved_file(folder):
    path = folder / "meeting.opus"
    path.write_bytes(b"audio")
    return path


def test_a_finished_file_and_its_folder_leave_the_drive_cache_on_macos(disk, tmp_path):
    fake = disk("darwin")
    disk_sync.sync_saved_file(saved_file(tmp_path))
    assert fake.flushed == [("plain", "meeting.opus"), ("full", "meeting.opus"), ("plain", FOLDER), ("full", FOLDER)]


def test_a_handoff_and_its_folder_leave_the_drive_cache_on_macos(disk, tmp_path):
    fake = disk("darwin")
    write_recovery_handoff(tmp_path, "meeting", str(tmp_path / "meeting.opus"), 1.0, {"engine": "parakeet"})
    name = "meeting.recovery-request.json.tmp"
    assert fake.flushed == [("plain", name), ("full", name), ("plain", FOLDER), ("full", FOLDER)]
    assert (tmp_path / "meeting.recovery-request.json").is_file()


@pytest.mark.parametrize("platform, folder", [("linux", [("plain", FOLDER)]), ("win32", [])])
def test_other_systems_flush_as_before(disk, tmp_path, platform, folder):
    fake = disk(platform)
    disk_sync.sync_saved_file(saved_file(tmp_path))
    assert fake.flushed == [("plain", "meeting.opus"), *folder]


@pytest.mark.parametrize("code", UNSUPPORTED)
def test_a_disk_without_the_full_flush_keeps_the_plain_one(disk, tmp_path, code):
    error = OSError(code, "not supported")
    fake = disk("darwin", refuse={"meeting.opus": error, FOLDER: error})
    disk_sync.sync_saved_file(saved_file(tmp_path))
    assert [flush for flush in fake.flushed if flush[0] == "plain"] == [("plain", "meeting.opus"), ("plain", FOLDER)]


@pytest.mark.parametrize("name", ["meeting.opus", FOLDER])
@pytest.mark.parametrize("code", [errno.EIO, errno.ENOSPC])
def test_a_write_that_the_full_flush_reports_as_lost_is_an_error(disk, tmp_path, name, code):
    disk("darwin", refuse={name: OSError(code, "lost")})
    with pytest.raises(OSError, match="lost"):
        disk_sync.sync_saved_file(saved_file(tmp_path))


def test_the_flush_of_a_running_recording_stays_plain(disk, tmp_path):
    fake = disk("darwin")
    coordinator = CaptureManifestCoordinator.create(
        tmp_path / "meeting.opus", started_at_ns=1, started_at_iso="2026-07-13T12:00:00.000Z")
    try:
        coordinator.add_track("mic", sample_rate=48000, channels=2, dtype="<i2")
        spool = TrackSpool(
            coordinator, coordinator.session_dir, "mic", sample_rate=48000, channels=2, dtype="<i2",
            max_queue_bytes=1 << 20, segment_bytes=1 << 20, stall_timeout_s=5, flush_interval_s=1e-9)
        assert spool.append(np.ones((100, 2), dtype="<i2").tobytes())
        assert spool.close().committed_frames == 100
    finally:
        coordinator.close()
    assert {("plain", "mic_0000.pcm.part"), ("plain", "manifest.json.tmp")} <= set(fake.flushed)
    assert [flush for flush in fake.flushed if flush[0] == "full"] == []


def library(tmp_path):
    manager = MeetingManager(recordings_dir=str(tmp_path))
    return manager, lambda: manager._save_meetings([{"id": "20260101_100000", "title": "Kept"}])


def test_the_library_leaves_the_drive_cache_before_it_replaces_the_old_one(disk, tmp_path, monkeypatch):
    manager, save = library(tmp_path)
    fake = disk("darwin")
    before = manager.metadata_file.read_bytes()
    replace = store.transcript_captions.replace_with_retry

    def noted(source, target):
        assert manager.metadata_file.read_bytes() == before
        fake.flushed.append(("replace", Path(target).name))
        replace(source, target)

    monkeypatch.setattr(store.transcript_captions, "replace_with_retry", noted)
    save()
    assert [kind for kind, name in fake.flushed if name != FOLDER] == ["full", "replace"]
    assert json.loads(manager.metadata_file.read_text(encoding="utf-8"))[0]["title"] == "Kept"


def test_a_library_that_the_full_flush_reports_as_lost_is_not_put_in_place(disk, tmp_path, monkeypatch):
    manager, save = library(tmp_path)
    before = manager.metadata_file.read_bytes()
    fake = disk("darwin")

    def lost(_handle, _command):
        raise OSError(errno.EIO, "lost")

    monkeypatch.setattr(sys.modules["fcntl"], "fcntl", lost)
    with pytest.raises(OSError, match="lost"):
        save()
    assert manager.metadata_file.read_bytes() == before
    assert list(tmp_path.glob("meetings.*.tmp")) == [] and fake.flushed == []


@pytest.mark.parametrize("platform", ["linux", "win32"])
def test_other_systems_save_the_library_as_before(disk, tmp_path, monkeypatch, platform):
    manager, save = library(tmp_path)
    fake = disk(platform)
    calls = []
    real = os.fsync
    monkeypatch.setattr(os, "fsync", lambda handle: (calls.append(handle), real(handle))[1])
    save()
    assert fake.flushed == [] and calls
    assert json.loads(manager.metadata_file.read_text(encoding="utf-8"))[0]["title"] == "Kept"


def test_the_folder_and_the_copies_of_the_library_leave_the_drive_cache_on_macos(disk, tmp_path):
    audio = saved_file(tmp_path)
    fake = disk("darwin")
    store.sync_directory(fake.os, tmp_path)
    store.flush_file(audio)
    assert fake.flushed == [("plain", FOLDER), ("full", FOLDER), ("full", "meeting.opus")]
    # A folder that cannot be flushed has never failed a save.
    fake.refuse[FOLDER] = OSError(errno.EIO, "lost")
    store.sync_directory(fake.os, tmp_path)


@pytest.mark.skipif(sys.platform != "darwin", reason="F_FULLFSYNC exists on macOS only")
def test_macos_accepts_the_full_flush_for_a_file_and_a_folder(tmp_path):
    import fcntl

    for path in (saved_file(tmp_path), tmp_path):
        handle = os.open(path, os.O_RDONLY)
        try:
            fcntl.fcntl(handle, fcntl.F_FULLFSYNC)
        finally:
            os.close(handle)
    disk_sync.sync_saved_file(tmp_path / "meeting.opus")
