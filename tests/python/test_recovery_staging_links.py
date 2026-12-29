"""The names that a recovery writes under are the app's own, and what a link there points at is not.

A file that is only linked from a staging name is neither written, replaced nor deleted.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from backend.audio import compressor, streaming_post_processor as spp
from backend.audio.capture_recovery import CaptureRecoveryError, recover_capture, write_recovery_handoff
from backend.audio.whole_copy import copy_whole_wav
from recorder_process import DESKTOP_HZ, MIC_HZ, SELECTION, decode, tone_strength
from test_crash_recovery_desktop_audio import STEM, crashed_capture
from test_recently_deleted_library import link_folder
from test_saved_file_gone import folder, history, lost_recording  # noqa: F401

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
OTHER = b"the only copy of another recording"
STAGING = [".recovering.opus", ".recovering.wav"]


@pytest.fixture
def other(folder):  # noqa: F811
    path = folder / "meeting_other.wav"
    path.write_bytes(OTHER)
    return path


def link_to(target, name, *, kind="link"):
    try:
        os.link(target, name) if kind == "hard-link" else name.symlink_to(target)
    except OSError:
        pytest.skip("no such links here")


def refuse_opus(monkeypatch):
    run = subprocess.run

    def no_opus(command, *args, **options):
        if "libopus" in command:
            raise subprocess.CalledProcessError(1, command, stderr=b"no encoder")
        return run(command, *args, **options)

    monkeypatch.setattr(compressor.subprocess, "run", no_opus)


def disk_error(*_args, **_options):
    raise OSError(5, "Input/output error")


def assert_whole(path):
    sound = decode(path)
    assert tone_strength(sound, MIC_HZ).max() > 0.01 and tone_strength(sound, DESKTOP_HZ).max() > 0.01


@pytest.mark.parametrize("save_again", [False, True], ids=["recover", "save-again"])
@pytest.mark.parametrize("kind", ["link", "hard-link"])
@pytest.mark.parametrize("suffix", STAGING)
@pytest.mark.parametrize("encoder", ["opus", "wav"])
def test_a_save_leaves_what_a_staging_name_is_linked_to(folder, other, monkeypatch, suffix, kind, encoder, save_again):  # noqa: F811
    session = lost_recording(folder)[0] if save_again else crashed_capture(folder)
    link_to(other, folder / f"{STEM}{suffix}", kind=kind)
    if encoder == "wav":
        refuse_opus(monkeypatch)
    done = recover_capture(folder, session, save_again=save_again)
    assert Path(done["audioPath"]).suffix == f".{encoder}"
    assert not Path(done["audioPath"]).is_symlink()
    assert_whole(done["audioPath"])
    assert other.read_bytes() == OTHER
    assert not [path for path in folder.iterdir() if ".recovering." in path.name]


@pytest.mark.parametrize("suffix", STAGING)
def test_a_save_that_fails_leaves_what_a_staging_name_is_linked_to(folder, other, monkeypatch, suffix):  # noqa: F811
    session, _entry = lost_recording(folder)
    link_to(other, folder / f"{STEM}{suffix}")
    monkeypatch.setattr(spp, "_write_final_pcm", disk_error)
    with pytest.raises(spp.FinalizationError):
        recover_capture(folder, session, save_again=True)
    assert other.read_bytes() == OTHER and session.is_dir()


def test_a_save_that_another_process_runs_keeps_its_staging_file(folder):  # noqa: F811
    session = crashed_capture(folder)
    staging = folder / f"{STEM}.recovering.opus"
    staging.write_bytes(b"being written")
    held = spp.CaptureManifestCoordinator.open_existing(session)
    try:
        with pytest.raises(CaptureRecoveryError, match="locked"):
            recover_capture(folder, session)
    finally:
        held.close()
    assert staging.read_bytes() == b"being written"


@pytest.mark.parametrize("suffix", [".opus", ".wav"])
def test_a_recording_that_is_only_linked_is_not_replaced(folder, other, suffix):  # noqa: F811
    session = crashed_capture(folder)
    link = folder / f"{STEM}{suffix}"
    link_to(other, link)
    with pytest.raises(CaptureRecoveryError, match="is a link"):
        recover_capture(folder, session)
    assert other.read_bytes() == OTHER and link.is_symlink() and session.is_dir()


@pytest.mark.parametrize("name", [".recovery-request.json", ".recovery-request.json.tmp"])
def test_the_request_is_not_written_through_a_link(folder, other, name):  # noqa: F811
    link_to(other, folder / f"{STEM}{name}")
    write_recovery_handoff(folder, STEM, str(folder / f"{STEM}.opus"), 4.0, SELECTION)
    request = folder / f"{STEM}.recovery-request.json"
    assert not request.is_symlink() and json.loads(request.read_text())["transcriptionSelection"] == SELECTION
    assert other.read_bytes() == OTHER


def test_a_whole_wav_is_not_copied_through_a_link(folder, other):  # noqa: F811
    link_to(other, folder / f"{STEM}.recovering.wav")
    source = folder / "final.pcm.tmp"
    source.write_bytes(b"RIFF whole")
    saved = Path(copy_whole_wav(source, folder / f"{STEM}.wav"))
    assert (saved.is_symlink(), saved.read_bytes(), other.read_bytes()) == (False, b"RIFF whole", OTHER)


@pytest.mark.parametrize("save_again", [False, True], ids=["recover", "save-again"])
def test_a_recordings_folder_that_is_a_link_goes_on_working(tmp_path, save_again):
    disk = tmp_path / "disk"
    disk.mkdir()
    linked = tmp_path / "recordings"
    link_folder(linked, disk)
    session, entry = lost_recording(linked) if save_again else (crashed_capture(linked), None)
    before = history(linked) if save_again else None
    done = recover_capture(linked, session, save_again=save_again)
    assert_whole(done["audioPath"])
    assert [path.suffix for path in disk.iterdir() if path.suffix in (".opus", ".wav")] == [".opus"]
    if save_again:
        assert history(linked) == before and os.path.isfile(entry["audioPath"])
