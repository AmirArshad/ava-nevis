"""The recording was saved, but the app was gone before the capture beside it was deleted.

The next start takes the finished file only when it is whole, and deletes the raw audio only after the
request for the transcription is on the disk.
"""

from __future__ import annotations

import errno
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
