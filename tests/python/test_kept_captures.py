"""The list of capture folders that hold audio but no manifest. It only reads."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest
from filelock import FileLock

from backend.audio.capture_manifest import CaptureManifestCoordinator
from backend.meetings.kept_captures import list_captures_without_manifest

OLD, NEW = 1_780_000_000, 1_780_000_060.25  # 2026-05-28T20:26:40Z and a minute later.


def write(path: Path, content: bytes, modified: float = OLD) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    os.utime(path, (modified, modified))
    return path


def link_folder(link: Path, target: Path) -> None:
    if sys.platform == "win32":
        # A junction needs no special right, unlike a symbolic link.
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], check=True, capture_output=True)
    else:
        link.symlink_to(target, target_is_directory=True)


def snapshot(root: Path):
    return {
        (Path(top) / name).relative_to(root).as_posix(): (info.st_mtime_ns, info.st_size)
        for top, folders, files in os.walk(root)
        for name in (".", *folders, *files)
        for info in [os.lstat(Path(top) / name)]
    }


def names(recordings: Path):
    return [item["folderName"] for item in list_captures_without_manifest(recordings)]


def test_each_folder_is_described_and_nothing_changes_on_disk(tmp_path):
    first, second = tmp_path / "recording_1.capture", tmp_path / "recording_2.capture"
    write(second / "mic_0000.pcm.part", b"\1" * 8)
    write(first / "mic_0000.pcm.part", b"\1" * 100)
    write(first / "desktop_0000.pcm.part", b"\1" * 20, NEW)
    write(first / "more" / "a.txt", b"abc")
    # The capture's own files are not what is kept. Neither lock is held.
    write(first / "session.lock", b"", NEW + 60)
    write(first / "manifest.json.tmp", b"{", NEW + 60)
    write(tmp_path / "capture_create.lock", b"")
    before = snapshot(tmp_path)
    assert list_captures_without_manifest(tmp_path) == [
        {"folderName": "recording_1.capture", "fileCount": 3, "totalBytes": 123,
         "newestModifiedIso": "2026-05-28T20:27:40.250Z"},
        {"folderName": "recording_2.capture", "fileCount": 1, "totalBytes": 8,
         "newestModifiedIso": "2026-05-28T20:26:40.000Z"},
    ]
    assert snapshot(tmp_path) == before


def test_only_folders_with_audio_and_without_a_manifest_are_listed(tmp_path):
    write(tmp_path / "with-manifest.capture" / "manifest.json", b"{}")
    write(tmp_path / "with-manifest.capture" / "mic_0000.pcm.part", b"\1")
    write(tmp_path / "no-bytes.capture" / "mic_0000.pcm.part", b"")
    (tmp_path / "empty.capture").mkdir()
    write(tmp_path / "file.capture", b"\1")
    write(tmp_path / "other" / "mic_0000.pcm.part", b"\1")
    write(tmp_path / "kept.CAPTURE" / "mic_0000.pcm.part", b"\1")
    assert names(tmp_path) == ["kept.CAPTURE"]
    assert list_captures_without_manifest(tmp_path / "missing") == []


def test_a_folder_that_holds_only_another_folder_has_the_time_of_the_capture_folder(tmp_path):
    (tmp_path / "recording_1.capture" / "more").mkdir(parents=True)
    os.utime(tmp_path / "recording_1.capture", (OLD, OLD))
    assert list_captures_without_manifest(tmp_path) == [
        {"folderName": "recording_1.capture", "fileCount": 0, "totalBytes": 0,
         "newestModifiedIso": "2026-05-28T20:26:40.000Z"}]


@pytest.mark.parametrize("lock", ["recording_1.capture/session.lock", "capture_create.lock"])
def test_a_folder_that_a_recorder_uses_or_may_be_creating_is_not_listed(tmp_path, lock):
    write(tmp_path / "recording_1.capture" / "mic_0000.pcm.part", b"\1")
    with FileLock(str(tmp_path / lock)):
        assert names(tmp_path) == []
        assert (tmp_path / lock).exists()
    assert names(tmp_path) == ["recording_1.capture"]


def test_a_running_recording_that_lost_its_manifest_is_listed_only_when_it_has_ended(tmp_path):
    capture = CaptureManifestCoordinator.create(
        tmp_path / "recording_1.wav", started_at_ns=1, started_at_iso="2026-12-01T09:30:00.000Z")
    write(capture.session_dir / "mic_0000.pcm.part", b"\1")
    (capture.session_dir / "manifest.json").unlink()
    assert names(tmp_path) == []
    capture.close()
    assert names(tmp_path) == ["recording_1.capture"]


def test_links_are_not_followed(tmp_path):
    recordings, elsewhere = tmp_path / "recordings", tmp_path / "elsewhere"
    write(elsewhere / "song.wav", b"\1" * 500)
    kept = recordings / "recording_1.capture"
    write(kept / "mic_0000.pcm.part", b"\1" * 8)
    link_folder(kept / "link", elsewhere)
    link_folder(recordings / "recording_2.capture", elsewhere)
    try:
        (item,) = list_captures_without_manifest(recordings)
        assert (item["folderName"], item["fileCount"]) == ("recording_1.capture", 2)
        assert item["totalBytes"] < 500
    finally:
        os.unlink(kept / "link")
        os.unlink(recordings / "recording_2.capture")
