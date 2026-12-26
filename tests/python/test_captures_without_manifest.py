"""A capture folder without its manifest: kept while it holds audio, never offered as a recording."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest
from filelock import FileLock

from backend.audio.capture_recovery import CaptureRecoveryError, list_interrupted_captures, recover_capture
from backend.meetings.scan_import import recover_or_cleanup_recorder_temps, select_scannable_audio_files

CLEANERS = {"start-up": list_interrupted_captures, "scan": recover_or_cleanup_recorder_temps}


@pytest.fixture(params=CLEANERS)
def clean(request):
    return CLEANERS[request.param]


@pytest.fixture
def folder(tmp_path):
    session = tmp_path / "recordings" / "recording_1.capture"
    session.mkdir(parents=True)
    return session


def link_folder(link: Path, target: Path) -> None:
    if sys.platform == "win32":
        # A junction needs no special right, unlike a symbolic link.
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], check=True, capture_output=True)
    else:
        link.symlink_to(target, target_is_directory=True)


def snapshot(root: Path):
    """Every name below a folder with its times and bytes. A link is not followed."""
    return {
        (Path(top) / name).relative_to(root).as_posix(): (info.st_mtime_ns, info.st_size)
        for top, folders, files in os.walk(root)
        for name in (*folders, *files)
        for info in [os.lstat(Path(top) / name)]
    }


def fill(session: Path, doubt: str) -> None:
    if doubt == "audio":
        (session / "mic_0000.pcm.part").write_bytes(b"\1\0" * 8)
        (session / "desktop_0000.pcm.part").touch()
        (session / "session.lock").touch()
    elif doubt == "one-byte":
        (session / "mic_0000.pcm.part").write_bytes(b"\0")
    elif doubt == "other-file":
        (session / "manifest.json.bak").write_bytes(b"{}")
    elif doubt == "folder":
        (session / "session.lock").mkdir()
    elif doubt == "link":
        elsewhere = session.parent.parent / "elsewhere"
        elsewhere.mkdir()
        link_folder(session / "link", elsewhere)


@pytest.mark.parametrize("doubt", ["audio", "one-byte", "other-file", "folder", "link"])
def test_a_folder_that_may_hold_audio_is_kept_and_never_offered(folder, clean, doubt):
    fill(folder, doubt)
    before = snapshot(folder)
    for _ in range(2):
        clean(folder.parent)
        assert snapshot(folder) == before
    assert list_interrupted_captures(folder.parent) == []
    assert select_scannable_audio_files(folder.parent) == []
    with pytest.raises(CaptureRecoveryError, match="Missing capture manifest"):
        recover_capture(folder.parent, folder)
    assert snapshot(folder) == before


@pytest.mark.parametrize("names", [
    [], ["session.lock"], ["mic_0000.pcm.part"], ["manifest.json.tmp"],
    ["session.lock", "mic_0000.pcm.part", "desktop_0000.pcm.part", "manifest.json.tmp"],
], ids=["empty", "lock", "no-bytes", "unfinished-manifest", "all"])
def test_a_folder_without_any_audio_is_still_removed(folder, clean, names):
    for name in names:
        (folder / name).write_bytes(b'{"state":' if name == "manifest.json.tmp" else b"")
    clean(folder.parent)
    assert not folder.exists()


@pytest.mark.parametrize("suffix", [".opus", ".wav"])
def test_a_kept_folder_does_not_hide_the_finished_recording_beside_it(folder, clean, suffix):
    fill(folder, "audio")
    final = folder.with_suffix(suffix)
    final.write_bytes(b"audio")
    clean(folder.parent)
    assert folder.is_dir()
    assert select_scannable_audio_files(folder.parent) == [final]


@pytest.mark.parametrize("lock", ["session.lock", "../capture_create.lock"])
def test_an_empty_folder_that_a_recorder_may_own_is_left_alone(folder, clean, lock):
    with FileLock(str((folder / lock).resolve())):
        clean(folder.parent)
        assert folder.is_dir()
    clean(folder.parent)
    assert not folder.exists()


@pytest.mark.skipif(sys.platform != "win32", reason="only Windows refuses to delete an open file")
def test_an_empty_file_in_use_leaves_the_folder_for_the_next_clean_up(folder, clean):
    (folder / "mic_0000.pcm.part").touch()
    with open(folder / "mic_0000.pcm.part", "rb"):
        clean(folder.parent)
        assert (folder / "mic_0000.pcm.part").exists()
    clean(folder.parent)
    assert not folder.exists()


def test_an_empty_folder_behind_a_link_is_left_alone(folder, clean, tmp_path):
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    link = folder.with_name("recording_2.capture")
    link_folder(link, elsewhere)
    try:
        clean(folder.parent)
        assert elsewhere.is_dir() and os.path.lexists(link)
        assert list(elsewhere.iterdir()) == []
    finally:
        os.unlink(link)
