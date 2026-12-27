"""The recording was saved, but the app was gone before the capture beside it was deleted.

The next start takes the finished file only when it is whole, and deletes the raw audio only after the
request for the transcription is on the disk.
"""

from __future__ import annotations

import errno
import json
import os
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from backend.audio import capture_recovery, compressor, streaming_post_processor as spp
from backend.audio.capture_manifest import CaptureManifestCoordinator, MANIFEST_FILENAME
from backend.audio.capture_recovery import (
    CaptureRecoveryError,
    list_recovery_handoffs,
    recorder_handoff_hook,
    recover_capture,
)
from recorder_process import RATE, SELECTION
from test_crash_recovery_desktop_audio import STEM, crashed_capture

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")


def saved_beside_its_capture(root, seconds=4.0):
    def change(data):
        data.update(includeDesktop=True, alignment={
            "desktopTrimFrames": 0, "desktopLeadingPadFrames": 0, "micLeadingPadFrames": 0})

    session = crashed_capture(root, change=change, mic_seconds=seconds)
    shutil.copytree(session, root / "copy")
    recover_capture(root, session)
    for request in root.glob("*.recovery-request.json"):
        request.unlink()
    shutil.move(root / "copy", session)
    return session, root / f"{STEM}.opus"


def make_hole(path, size):
    data = bytearray(path.read_bytes())
    start = (len(data) - size) // 2 // 4096 * 4096
    data[start:start + size] = bytes(size)
    path.write_bytes(data)


def seconds_of_sound(path):
    pcm = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-f", "s16le", "-ac", "1", "-ar", str(RATE), "-"],
        stdin=subprocess.DEVNULL, capture_output=True, check=True).stdout
    return np.count_nonzero(np.abs(np.frombuffer(pcm, "<i2").astype(np.int32)) > 20) / RATE


def refuse_the_request(monkeypatch):
    def full(*_args, **_options):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(capture_recovery, "write_recovery_handoff", full)


@pytest.mark.parametrize("hole", [4096, 16 * 1024, 0.5], ids=["4-KB", "16-KB", "half-the-file"])
def test_a_file_with_a_hole_is_made_again(tmp_path, hole):
    """After a power cut, blocks that never reached the disk are zeros. The length is still right."""
    session, audio = saved_beside_its_capture(tmp_path, 60.0)
    whole = seconds_of_sound(audio)
    make_hole(audio, hole if isinstance(hole, int) else int(audio.stat().st_size * hole))
    length = spp.probe_audio_duration_seconds(audio, "ffmpeg")
    assert spp.final_duration_matches_expectation(length, 60.0, whole=True)

    recover_capture(tmp_path, session)

    assert whole > 55
    assert seconds_of_sound(audio) == pytest.approx(whole, abs=0.05)


@pytest.mark.parametrize("probe", ["ffprobe", "ffmpeg only"])
def test_a_stop_does_not_accept_a_file_with_a_hole(tmp_path, monkeypatch, probe):
    """Without ffprobe, as in the installed app, the check decodes earlier. Both ways end without damage."""
    if probe == "ffmpeg only":
        monkeypatch.setattr(compressor, "resolve_ffprobe_path", lambda *_args: None)
    session = crashed_capture(tmp_path, mic_seconds=30.0)
    real, damaged = subprocess.run, []

    def run(cmd, *args, **options):
        done = real(cmd, *args, **options)
        if "libopus" in cmd:
            make_hole(Path(cmd[-1]), 16 * 1024)
            damaged.append(cmd[-1])
        return done

    monkeypatch.setattr(compressor.subprocess, "run", run)
    try:
        result = spp.finalize_capture(session / MANIFEST_FILENAME, tmp_path / f"{STEM}.opus")
    except spp.FinalizationError:
        assert (session / "mic_0000.pcm.part").is_file() and (session / "desktop_0000.pcm.part").is_file()
    else:
        assert Path(result.final_path).suffix == ".wav"
        assert spp.ffmpeg_can_decode(result.final_path, "ffmpeg")
        assert seconds_of_sound(result.final_path) == pytest.approx(30.0, abs=0.5)
    assert len(damaged) == 1


def write_file(audio, seconds=10):
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"sine=d={seconds}:r={RATE}", "-ac", "2",
                    "-c:a", "libopus", str(audio)], stdin=subprocess.DEVNULL, check=True)


def complete(session, audio):
    manifest = session / MANIFEST_FILENAME
    data = json.loads(manifest.read_text())
    manifest.write_text(json.dumps({**data, "state": "complete", "finalRelativePath": audio.name}))


def no_length(monkeypatch, _audio):
    for module in (capture_recovery, spp):
        monkeypatch.setattr(module, "probe_audio_duration_seconds", lambda *_args: None)


def failing_decode(result):
    """Only the check of the finished file fails, and only in its tool. Everything else is real."""
    def install(monkeypatch, audio):
        real = subprocess.run

        def run(cmd, *args, **options):
            if "null" in cmd and str(audio) in cmd:
                if isinstance(result, Exception):
                    raise result
                return SimpleNamespace(returncode=result, stdout=b"", stderr=b"")
            return real(cmd, *args, **options)

        monkeypatch.setattr(compressor.subprocess, "run", run)

    return install


def held_for_a_moment(monkeypatch, audio):
    """Another program holds the file while FFmpeg looks. FFmpeg names that as an error too."""
    no_length(monkeypatch, audio)
    failing_decode(0)(monkeypatch, audio)
    faked = compressor.subprocess.run
    denied = b"[in#0 @ 0x1] [error] Error opening input: Permission denied\n"
    monkeypatch.setattr(compressor.subprocess, "run", lambda cmd, *args, **options: (
        SimpleNamespace(returncode=243, stdout=b"", stderr=denied)
        if "null" in cmd and str(audio) in cmd else faked(cmd, *args, **options)))


def unreadable(monkeypatch, audio):
    held_for_a_moment(monkeypatch, audio)
    real = open

    def refuse(path, *args, **options):
        if str(path) == str(audio):
            raise PermissionError(errno.EACCES, "Permission denied")
        return real(path, *args, **options)

    monkeypatch.setattr("builtins.open", refuse)


@pytest.mark.parametrize("state", ["finalizing", "complete"])
@pytest.mark.parametrize("trouble", [
    no_length,
    failing_decode(OSError(errno.ENOMEM, "Cannot allocate memory")),
    failing_decode(subprocess.TimeoutExpired("ffmpeg", 600)),
    failing_decode(-9),
    held_for_a_moment,
    unreadable,
], ids=["no-length", "no-start", "time-limit", "killed", "held", "unreadable"])
def test_a_check_that_could_not_be_made_replaces_nothing(tmp_path, monkeypatch, trouble, state):
    """It says nothing about the file, so both stay until a later try. That one then takes the file."""
    session, audio = saved_beside_its_capture(tmp_path)
    if state == "complete":
        complete(session, audio)
    before = audio.read_bytes()
    with monkeypatch.context() as patch:
        trouble(patch, audio)
        with pytest.raises(spp.FinalizationError):
            recover_capture(tmp_path, session)
    assert audio.read_bytes() == before
    assert (session / "mic_0000.pcm.part").is_file() and (session / "desktop_0000.pcm.part").is_file()
    recover_capture(tmp_path, session)
    assert audio.read_bytes() == before and not session.exists()


@pytest.mark.parametrize("state", ["finalizing", "complete"])
@pytest.mark.parametrize("fault", [None, "hole", "no-length"])
def test_a_longer_file_is_never_replaced(tmp_path, monkeypatch, state, fault):
    session, audio = saved_beside_its_capture(tmp_path)
    if state == "complete":
        complete(session, audio)
    write_file(audio)
    if fault == "hole":
        make_hole(audio, 16 * 1024)
    if fault == "no-length":
        no_length(monkeypatch, audio)
    before = audio.read_bytes()
    with pytest.raises(spp.FinalizationError):
        recover_capture(tmp_path, session)
    assert audio.read_bytes() == before
    assert (session / "mic_0000.pcm.part").is_file() and (session / "desktop_0000.pcm.part").is_file()


@pytest.mark.parametrize("state", ["finalizing", "complete"])
def test_a_longer_file_beside_a_capture_of_an_earlier_version_is_not_replaced(tmp_path, state):
    session = crashed_capture(tmp_path)  # It does not say what to do with its desktop audio.
    audio = tmp_path / f"{STEM}.opus"
    if state == "complete":
        complete(session, audio)
    write_file(audio)
    before = audio.read_bytes()
    with pytest.raises(spp.FinalizationError):
        recover_capture(tmp_path, session)
    assert audio.read_bytes() == before and (session / "mic_0000.pcm.part").is_file()


def test_a_short_file_is_not_replaced_by_a_track_that_lost_more(tmp_path):
    """The file has 3.5 of 4 seconds, the raw microphone only 2. Silence at its end is no better."""
    session, audio = saved_beside_its_capture(tmp_path)
    write_file(audio, 3.5)
    before = audio.read_bytes()
    os.truncate(session / "mic_0000.pcm.part", 2 * RATE * 8)
    with pytest.raises(spp.FinalizationError):
        recover_capture(tmp_path, session)
    assert audio.read_bytes() == before and (session / "mic_0000.pcm.part").is_file()


@pytest.mark.parametrize("state", ["finalizing", "complete"])
def test_a_file_without_any_audio_is_made_again(tmp_path, state):
    session, audio = saved_beside_its_capture(tmp_path)
    if state == "complete":
        complete(session, audio)
    audio.write_bytes(bytes(audio.stat().st_size))
    recover_capture(tmp_path, session)
    assert seconds_of_sound(audio) > 3.5 and not session.exists()


def test_a_whole_file_is_taken_and_leaves_the_request_behind(tmp_path):
    session, audio = saved_beside_its_capture(tmp_path)
    before = audio.read_bytes()
    recover_capture(tmp_path, session)
    assert audio.read_bytes() == before
    assert not session.exists()
    assert [item["transcriptionSelection"] for item in list_recovery_handoffs(tmp_path)] == [SELECTION]


def test_a_whole_file_keeps_its_capture_when_the_request_cannot_be_written(tmp_path, monkeypatch):
    session, _audio = saved_beside_its_capture(tmp_path)
    refuse_the_request(monkeypatch)
    with pytest.raises(OSError):
        recover_capture(tmp_path, session)
    assert (session / "mic_0000.pcm.part").is_file()


def test_a_recorder_without_its_app_keeps_the_capture_when_the_request_cannot_be_written(tmp_path, monkeypatch):
    session = crashed_capture(tmp_path)
    monkeypatch.setattr(capture_recovery, "app_is_gone", lambda: True)
    refuse_the_request(monkeypatch)
    hook = recorder_handoff_hook(SimpleNamespace(transcription_selection=SELECTION, audio_only=False))
    with pytest.raises(spp.FinalizationError):
        spp.finalize_capture(session / MANIFEST_FILENAME, tmp_path / f"{STEM}.opus", before_cleanup=hook)
    assert (session / "mic_0000.pcm.part").is_file()


def test_a_capture_that_is_in_use_beside_a_finished_file_is_left_alone(tmp_path):
    session, _audio = saved_beside_its_capture(tmp_path)
    holder = CaptureManifestCoordinator.open_existing(session)
    try:
        with pytest.raises(CaptureRecoveryError, match="locked"):
            recover_capture(tmp_path, session)
        assert (session / "mic_0000.pcm.part").is_file()
    finally:
        holder.close()
