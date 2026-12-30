"""The WAV that is kept when no Opus file can be made: whole under its final name, or not there at all.

The library takes every ``.wav`` in the recordings folder for a recording, so half a file would be a
cut-off recording in History, and would later win over the recovered one.
"""

from __future__ import annotations

import errno
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from backend.audio import compressor, whole_copy
from backend.audio.capture_recovery import list_interrupted_captures, recover_capture
from backend.audio.streaming_post_processor import FinalizationError, _copy_recoverable_wav
from backend.meetings.capture_folders import CAPTURE_CREATION_LOCK
from backend.meetings.scan_import import select_scannable_audio_files
from recorder_process import DESKTOP_HZ, MIC_HZ, PLATFORMS, RecorderProcess, decode, tone_strength, write_half

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
STEM = "recording_2026-12-01T09-30-00"
AUDIO = b"RIFF" + bytes(range(256)) * 40
OLD = b"a file that was here before"


def names(folder):
    """The files and folders of a recordings folder, without the lock that guards the making of a capture.

    macOS and Linux keep that lock file after a recording. Windows removes it.
    """
    return sorted(path.name for path in folder.iterdir() if path.name != CAPTURE_CREATION_LOCK)


def stop(platform, tmp_path, encoder, seconds=2, before_stop=lambda: None):
    recorder = RecorderProcess(platform, tmp_path / f"{STEM}.wav", encoder=encoder)
    recorder.wait_committed(seconds)
    before_stop()
    recorder.send("stop")
    result = recorder.finish()[-1]
    return recorder, result, result.get("audioPath") or result.get("outputPath")


# ----- The three recorders -----


@needs_ffmpeg
@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_stop_without_room_for_the_wav_leaves_no_file_and_names_none(tmp_path, platform):
    recorder, result, path = stop(platform, tmp_path, "disk full", seconds=1)
    assert (result["success"], path) == (False, None)
    assert "No space left on device" in result["message"]
    assert recorder.process.returncode != 0
    assert names(tmp_path) == [f"{STEM}.capture"]
    # The capture is untouched: it is offered, and it recovers whole, with both sources.
    offered, = list_interrupted_captures(tmp_path)
    recovered = recover_capture(tmp_path, offered["captureDir"])
    assert recovered["duration"] == pytest.approx(offered["approxDurationSeconds"], abs=0.1)
    assert [file.name for file in select_scannable_audio_files(tmp_path)] == [f"{STEM}.opus"]
    audio = decode(recovered["audioPath"])
    for hz in (MIC_HZ, DESKTOP_HZ):
        assert tone_strength(audio, hz)[-3] > 0.02


@needs_ffmpeg
@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_stop_without_an_encoder_still_saves_the_whole_wav(tmp_path, platform):
    recorder, result, path = stop(platform, tmp_path, "fails", seconds=1)
    assert (result["success"], recorder.process.returncode) == (True, 0)
    assert Path(path) == tmp_path / f"{STEM}.wav"
    assert names(tmp_path) == [f"{STEM}.wav"]
    assert len(decode(path)) / 48000 == pytest.approx(result["duration"], abs=0.5)


@needs_ffmpeg
@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_file_that_was_there_before_a_stop_without_room_stays_as_it_is(tmp_path, platform):
    # It came during the recording: a recording does not start under the name of a file that is there.
    recorder, result, _path = stop(platform, tmp_path, "disk full", seconds=0.5,
                                   before_stop=lambda: (tmp_path / f"{STEM}.wav").write_bytes(OLD))
    assert result["success"] is False
    assert names(tmp_path) == [f"{STEM}.capture", f"{STEM}.wav"]
    assert (tmp_path / f"{STEM}.wav").read_bytes() == OLD
    assert len(list_interrupted_captures(tmp_path)) == 1


# ----- The three ways into the fallback, and the copy that a failed save makes -----


def fail_missing(*_args, **_kwargs):
    raise FileNotFoundError("ffmpeg")


def fail_encode(*_args, **_kwargs):
    raise subprocess.CalledProcessError(1, ["ffmpeg"], stderr=b"boom")


def make_bad_opus(cmd, **_kwargs):
    Path(cmd[-1]).write_bytes(b"bad opus")
    return subprocess.CompletedProcess(cmd, 0)


WAYS = {"ffmpeg is missing": fail_missing, "ffmpeg fails": fail_encode, "the Opus file is bad": make_bad_opus}


@pytest.fixture(params=[*WAYS, "a failed save"])
def copy_wav(request, tmp_path, monkeypatch):
    """Runs one way that ends in a WAV copy. Returns its path, or None for a failed save without one."""
    source = tmp_path / f"{STEM}.capture" / "final.pcm.tmp"
    source.parent.mkdir()
    source.write_bytes(AUDIO)
    root = tmp_path / "recordings"
    root.mkdir()

    def run(name=STEM):
        if request.param == "a failed save":
            monkeypatch.setattr("backend.audio.streaming_post_processor.probe_wav_pcm_geometry", lambda _path: {"frames": 9})
            monkeypatch.setattr("backend.audio.streaming_post_processor.ffmpeg_can_decode", lambda *_args: True)
            return _copy_recoverable_wav(source, root / f"{name}.opus", ffmpeg_path="ffmpeg", expected_frames=9)
        monkeypatch.setattr(compressor.subprocess, "run", WAYS[request.param])
        monkeypatch.setattr(compressor, "_check_recording_integrity", lambda *_a, **_k: compressor._IntegrityCheck(False, False))
        return compressor.compress_to_opus(str(source), str(root / f"{name}.opus"), 48000)[0]

    run.source, run.root, run.raises = source, root, request.param != "a failed save"
    return run


def run_failing(copy_wav, message, *args):
    """A failed save already carries its own reason, so its copy only gives no path."""
    if not copy_wav.raises:
        assert copy_wav(*args) is None
        return
    with pytest.raises(OSError, match=message):
        copy_wav(*args)


def test_a_whole_copy_is_returned_under_its_final_name(copy_wav):
    path = copy_wav()
    assert Path(path) == copy_wav.root / f"{STEM}.wav"
    assert Path(path).read_bytes() == AUDIO
    assert names(copy_wav.root) == [f"{STEM}.wav"]
    assert copy_wav.source.read_bytes() == AUDIO


def test_a_copy_that_fails_half_way_leaves_nothing(copy_wav, monkeypatch):
    monkeypatch.setattr(shutil, "copyfile", write_half)
    run_failing(copy_wav, "No space left on device")
    assert names(copy_wav.root) == []
    assert copy_wav.source.read_bytes() == AUDIO


def test_a_copy_that_reports_success_but_is_short_is_not_whole(copy_wav, monkeypatch):
    monkeypatch.setattr(shutil, "copyfile", lambda source, target, **_kwargs: Path(target).write_bytes(AUDIO[:-1]))
    run_failing(copy_wav, f"The audio copy {STEM}.wav is incomplete")
    assert names(copy_wav.root) == []


def test_a_copy_whose_size_cannot_be_read_is_not_whole(copy_wav, monkeypatch):
    def refuse(_path):
        raise PermissionError(errno.EACCES, "cannot read the size")

    monkeypatch.setattr(whole_copy, "_size_of", refuse)
    run_failing(copy_wav, "cannot read the size")
    assert names(copy_wav.root) == []


def test_a_copy_that_does_not_reach_the_disk_is_not_whole(copy_wav, monkeypatch):
    def refuse(_path):
        raise OSError(errno.EIO, "lost write")

    monkeypatch.setattr(whole_copy, "sync_saved_file", refuse)
    run_failing(copy_wav, "lost write")
    assert names(copy_wav.root) == []


def test_a_file_of_the_final_name_is_neither_overwritten_nor_removed(copy_wav):
    (copy_wav.root / f"{STEM}.wav").write_bytes(OLD)
    run_failing(copy_wav, f"{STEM}.wav already exists")
    assert names(copy_wav.root) == [f"{STEM}.wav"]
    assert (copy_wav.root / f"{STEM}.wav").read_bytes() == OLD


def test_a_half_copy_that_cannot_be_removed_is_named_after_the_first_error(copy_wav, monkeypatch):
    unlink = Path.unlink

    def in_use(path, **kwargs):
        if path.name.endswith(".recovering.wav"):
            raise PermissionError(errno.EACCES, "in use")
        unlink(path, **kwargs)

    monkeypatch.setattr(shutil, "copyfile", write_half)
    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", in_use)
        run_failing(copy_wav, rf"No space left on device.*{STEM}\.recovering\.wav")
    assert names(copy_wav.root) == [f"{STEM}.recovering.wav"]
    assert select_scannable_audio_files(copy_wav.root) == []


def test_a_crash_in_the_middle_of_the_copy_leaves_nothing_that_looks_like_a_recording(copy_wav, monkeypatch):
    seen = []
    copyfile = shutil.copyfile

    def watch(source, target, **kwargs):
        copyfile(source, target, **kwargs)
        seen.append((names(copy_wav.root), select_scannable_audio_files(copy_wav.root)))
        return target

    monkeypatch.setattr(shutil, "copyfile", watch)
    copy_wav()
    assert seen == [([f"{STEM}.recovering.wav"], [])]


def test_a_recovery_copies_over_what_an_earlier_crash_left(copy_wav, monkeypatch):
    """A recovery writes under the temporary name and moves the file itself."""
    left = copy_wav.root / f"{STEM}.recovering.wav"
    left.write_bytes(OLD)
    assert Path(copy_wav(f"{STEM}.recovering")) == left
    assert left.read_bytes() == AUDIO
    monkeypatch.setattr(shutil, "copyfile", write_half)
    run_failing(copy_wav, "No space left on device", f"{STEM}.recovering")
    assert names(copy_wav.root) == []


@needs_ffmpeg
def test_a_recovery_without_room_leaves_the_capture_for_another_try(tmp_path, monkeypatch):
    stop("linux", tmp_path, "disk full", seconds=0.5)
    capture = tmp_path / f"{STEM}.capture"
    before = {name: os.path.getsize(capture / name) for name in names(capture) if name.endswith(".pcm.part")}
    run = subprocess.run

    def no_opus(cmd, *args, **kwargs):
        return fail_encode() if "libopus" in cmd else run(cmd, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(subprocess, "run", no_opus)
        with patch.context() as full:
            full.setattr(shutil, "copyfile", write_half)
            with pytest.raises(FinalizationError):
                recover_capture(tmp_path, capture)
        assert names(tmp_path) == [f"{STEM}.capture"]
        assert {name: os.path.getsize(capture / name) for name in before} == before
        # With room the same recovery saves the WAV.
        assert recover_capture(tmp_path, capture)["audioPath"].endswith(f"{STEM}.wav")
    assert names(tmp_path) == [f"{STEM}.wav"]
