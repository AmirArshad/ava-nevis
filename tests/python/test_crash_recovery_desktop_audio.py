"""After a crash the recovered recording holds the desktop audio, in time with the microphone.

The microphone plays 440 Hz and the desktop 1000 Hz, and the finished file is decoded again, so
a file of the right length with the wrong sound in it fails here.
"""

from __future__ import annotations

import errno
import json
import os
import shutil
import subprocess
import time
from pathlib import Path

import pytest

from backend.audio import capture_tracks, streaming_post_processor as spp
from backend.audio.capture_manifest import CaptureManifestCoordinator, MANIFEST_FILENAME
from backend.audio.capture_recovery import (
    list_interrupted_captures,
    list_recovery_handoffs,
    recover_capture,
)
from backend.audio.streaming_post_processor import FinalizationError
from backend.meeting_manager import MeetingManager
from recorder_process import (
    DESKTOP_HZ,
    MIC_HZ,
    PLATFORMS,
    RATE,
    SELECTION,
    TIMEOUT,
    RecorderProcess,
    decode,
    onset_seconds,
    run_with_dead_app,
    tone,
    tone_strength,
)

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
STEM = "recording_2026-12-01T09-30-00"
STARTED = 1_796_117_400.0


def set_file_times(path, created, written):
    # macOS keeps the creation time apart, and an earlier write time moves it back, so set that first.
    os.utime(path, (created, created))
    os.utime(path, (written, written))
    if os.name != "nt":
        return
    import ctypes
    import msvcrt
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.SetFileTime.argtypes = [wintypes.HANDLE, *[ctypes.POINTER(wintypes.FILETIME)] * 3]
    ticks = round((created + 11_644_473_600) * 10_000_000)  # 100 ns since 1601
    with open(path, "r+b") as handle:
        moment = wintypes.FILETIME(ticks & 0xFFFFFFFF, ticks >> 32)
        if not kernel32.SetFileTime(msvcrt.get_osfhandle(handle.fileno()), ctypes.byref(moment), None, None):
            raise ctypes.WinError(ctypes.get_last_error())


def crashed_capture(
    root, *, profile="linux-v1", desktop_after=1.0, mic_seconds=4.0, desktop_seconds=None, change=None,
):
    """What v0.5.2 leaves after a crash: no ``includeDesktop`` and no ``alignment``.

    The file times are what a crash leaves too: each segment was last written when its last audio
    arrived.
    """
    if desktop_seconds is None:
        desktop_seconds = mic_seconds - desktop_after
    coordinator = CaptureManifestCoordinator.create(
        root / f"{STEM}.wav", started_at_ns=int(STARTED * 1e9), started_at_iso="2026-12-01T09:30:00.000Z",
        transcription_selection=SELECTION,
    )
    coordinator.set_processing_profile(profile)
    coordinator.set_mix_params()
    first = min(0.0, desktop_after)
    for name, hz, begin, seconds in (
        ("mic", MIC_HZ, -first, mic_seconds), ("desktop", DESKTOP_HZ, desktop_after - first, desktop_seconds),
    ):
        segment = coordinator.session_dir / f"{name}_0000.pcm.part"
        frames = int(seconds * RATE)
        segment.write_bytes(tone(hz, frames).tobytes())
        start = STARTED + 0.3 + begin
        # The segment is made when the first audio arrives.
        set_file_times(segment, start, start + seconds)
        coordinator.add_track(name, sample_rate=RATE, channels=2, dtype="<f4")
        coordinator.commit_track(name, [segment.name], committed_frames=frames)
    session = coordinator.session_dir
    coordinator.close()
    if change is not None:
        manifest = session / MANIFEST_FILENAME
        data = json.loads(manifest.read_text())
        change(data)
        manifest.write_text(json.dumps(data))
    return session


@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_killed_recorder_leaves_both_tracks_in_time(tmp_path, platform):
    recorder = RecorderProcess(platform, tmp_path / f"{STEM}.wav", desktop_delay=0.8)
    recorder.wait_committed(2)
    recorder.kill()
    saved = json.loads((recorder.capture / MANIFEST_FILENAME).read_text())
    assert saved["state"] == "recording" and saved["includeDesktop"] is True
    assert ("alignment" in saved) is (platform != "windows")

    recovered = recover_capture(tmp_path, recorder.capture)
    places = recorder.places()
    assert onset_seconds(recovered["audioPath"], MIC_HZ) == pytest.approx(places[MIC_HZ], abs=0.11)
    assert onset_seconds(recovered["audioPath"], DESKTOP_HZ) == pytest.approx(places[DESKTOP_HZ], abs=0.11)


@pytest.mark.parametrize("desktop_after", [1.0, -1.0], ids=["desktop-later", "desktop-earlier"])
@pytest.mark.parametrize("profile", ["linux-v1", "macos-v1"])
def test_a_capture_of_an_earlier_version_keeps_and_places_its_desktop_track(tmp_path, profile, desktop_after):
    session = crashed_capture(tmp_path, profile=profile, desktop_after=desktop_after)
    recovered = recover_capture(tmp_path, session)
    mic_at, desktop_at = (0.0, 1.0) if desktop_after > 0 else (1.0, 0.0)
    assert onset_seconds(recovered["audioPath"], MIC_HZ) == pytest.approx(mic_at, abs=0.11)
    assert onset_seconds(recovered["audioPath"], DESKTOP_HZ) == pytest.approx(desktop_at, abs=0.11)
    assert not session.exists()


def test_a_desktop_track_that_ended_early_keeps_its_place(tmp_path):
    session = crashed_capture(tmp_path, desktop_after=1.0, mic_seconds=5.0, desktop_seconds=1.0)
    recovered = recover_capture(tmp_path, session)
    assert onset_seconds(recovered["audioPath"], DESKTOP_HZ) == pytest.approx(1.0, abs=0.11)
    assert recovered["duration"] == pytest.approx(5.0, abs=0.05)


@pytest.mark.parametrize("copied", [False, True], ids=["too-far", "copied-files"])
def test_file_times_that_cannot_be_right_are_not_used(tmp_path, copied):
    session = crashed_capture(tmp_path, desktop_after=0.0 if copied else 400.0, desktop_seconds=4.0)
    for name in ("mic", "desktop") if copied else ():
        # A copied folder: every file has the time of the copy, long before the recording it names.
        moment = STARTED - 9000 + (name == "desktop")
        set_file_times(session / f"{name}_0000.pcm.part", moment, moment)
    recovered = recover_capture(tmp_path, session)
    assert onset_seconds(recovered["audioPath"], DESKTOP_HZ) == pytest.approx(0.0, abs=0.11)
    assert recovered["duration"] == pytest.approx(4.0, abs=0.05)


def test_a_windows_capture_is_already_placed_and_is_not_moved(tmp_path):
    session = crashed_capture(tmp_path, profile="windows-v1", desktop_after=1.0)
    recovered = recover_capture(tmp_path, session)
    assert onset_seconds(recovered["audioPath"], DESKTOP_HZ) == pytest.approx(0.0, abs=0.11)


def test_an_earlier_recovery_without_desktop_audio_is_not_accepted(tmp_path):
    """v0.5.2 was closed between saving its microphone-only file and removing the capture."""
    session = crashed_capture(tmp_path, change=lambda data: data.update(includeDesktop=False))
    copy = tmp_path / "copy"
    shutil.copytree(session, copy)
    earlier = recover_capture(tmp_path, session)
    assert onset_seconds(earlier["audioPath"], DESKTOP_HZ) is None
    shutil.copytree(copy, session)
    manifest = session / MANIFEST_FILENAME
    data = json.loads(manifest.read_text())
    del data["includeDesktop"]
    for state in ("finalizing", "complete"):
        data.update(state=state, finalRelativePath=Path(earlier["audioPath"]).name)
        shutil.copytree(copy, session, dirs_exist_ok=True)
        manifest.write_text(json.dumps(data))
        recovered = recover_capture(tmp_path, session)
        assert recovered["audioPath"] == earlier["audioPath"]
        assert onset_seconds(recovered["audioPath"], DESKTOP_HZ) is not None
        assert not session.exists()


def test_a_file_that_an_earlier_version_cut_at_the_microphone_is_made_again(tmp_path):
    """v0.5.2 was closed between saving that file and removing the capture."""
    session = crashed_capture(
        tmp_path, mic_seconds=2.0, desktop_seconds=9.0, change=lambda data: data.update(includeDesktop=False))
    copy = tmp_path / "copy"
    shutil.copytree(session, copy)
    earlier = recover_capture(tmp_path, session)
    assert earlier["duration"] == pytest.approx(2.0, abs=0.05)
    cut = Path(earlier["audioPath"]).read_bytes()
    data = json.loads((copy / MANIFEST_FILENAME).read_text())
    data.update(includeDesktop=True, finalRelativePath=Path(earlier["audioPath"]).name,
                alignment={"desktopTrimFrames": 0, "desktopLeadingPadFrames": 0, "micLeadingPadFrames": 0})
    for state, all_segments, seconds in (("finalizing", True, 9.0), ("complete", True, 9.0), ("complete", False, 2.0)):
        shutil.copytree(copy, session)
        (session / MANIFEST_FILENAME).write_text(json.dumps({**data, "state": state}))
        if not all_segments:
            (session / "desktop_0000.pcm.part").unlink()
        Path(earlier["audioPath"]).write_bytes(cut)
        recovered = recover_capture(tmp_path, session)
        assert recovered["duration"] == pytest.approx(seconds, abs=0.05)
        assert not session.exists()


def test_a_failed_encode_beside_the_saved_wav_of_an_earlier_version_does_not_block_it(tmp_path):
    """Its clean-up had begun, so the WAV is all there is. The rest of the encode could not be removed."""
    session = crashed_capture(tmp_path, mic_seconds=2.0, desktop_seconds=9.0)
    audio = tmp_path / f"{STEM}.wav"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"sine=d=2:r={RATE}", "-ac", "2", str(audio)],
                   stdin=subprocess.DEVNULL, check=True)
    broken = tmp_path / f"{STEM}.opus"
    broken.write_bytes(b"not audio")
    manifest = session / MANIFEST_FILENAME
    manifest.write_text(json.dumps({
        **json.loads(manifest.read_text()), "state": "complete", "includeDesktop": True, "finalRelativePath": audio.name,
        "alignment": {"desktopTrimFrames": 0, "desktopLeadingPadFrames": 0, "micLeadingPadFrames": 0}}))
    (session / "desktop_0000.pcm.part").unlink()
    before = audio.read_bytes()
    assert recover_capture(tmp_path, session)["audioPath"] == str(audio)
    assert audio.read_bytes() == before and broken.read_bytes() == b"not audio" and not session.exists()


def test_a_desktop_track_left_out_on_purpose_stays_out(tmp_path):
    session = crashed_capture(tmp_path, change=lambda data: data.update(includeDesktop=False))
    recovered = recover_capture(tmp_path, session)
    assert onset_seconds(recovered["audioPath"], DESKTOP_HZ) is None
    assert not session.exists()


def assert_kept(root, session, recovered, mic=0.0):
    """The microphone is saved and listed, the capture stays, and no later start offers it again."""
    assert onset_seconds(recovered["audioPath"], MIC_HZ) == pytest.approx(mic, abs=0.11 if mic else 0)
    assert onset_seconds(recovered["audioPath"], DESKTOP_HZ) is None
    assert {path.name for path in session.iterdir()} - {"session.lock"} >= {
        MANIFEST_FILENAME, "desktop_0000.pcm.part",
    }
    assert not [path for path in session.iterdir() if "norm" in path.name or path.name.endswith(".tmp")]
    assert list_interrupted_captures(root) == []
    manager = MeetingManager(recordings_dir=str(root))
    assert manager.scan_and_sync_recordings()["added"] == 1
    # Asked for by name it still ends well, without losing the capture.
    assert recover_capture(root, session)["audioPath"] == recovered["audioPath"]
    assert (session / "desktop_0000.pcm.part").is_file()


@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_desktop_writer_that_fails_while_recording_leaves_its_audio_on_disk(tmp_path, platform):
    recorder = RecorderProcess(platform, tmp_path / f"{STEM}.wav", failing_writer="desktop")

    def manifest():
        return json.loads((recorder.capture / MANIFEST_FILENAME).read_text())

    recorder.wait_until(lambda: recorder.committed("mic") and manifest().get("keepDesktopTrack")
                        and manifest()["includeDesktop"] is False)
    recorder.send("stop")
    messages = recorder.finish()
    assert messages[-1]["success"] is True
    (warning,) = [item for item in messages if item.get("type") == "warning"]
    assert "microphone" in warning["message"] + warning["help"]
    # The file has no desktop audio, so the message must not promise the part before the failure.
    assert "before this point is kept" not in warning["message"] and "up to that point" not in warning["help"]
    assert RATE <= manifest()["tracks"]["desktop"]["committedFrames"] < 1.2 * RATE
    # Without desktop audio the file starts with the microphone, on Windows with the opening.
    mic = recorder.places()[MIC_HZ] if platform == "windows" else 0.0
    assert_kept(tmp_path, recorder.capture, {"audioPath": str(tmp_path / f"{STEM}.opus")}, mic)


@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_failed_microphone_writer_does_not_cost_the_desktop_audio(tmp_path, platform):
    recorder = RecorderProcess(platform, tmp_path / f"{STEM}.wav", failing_writer="mic")
    assert recorder.finish()[-1]["success"] is False
    recovered = recover_capture(tmp_path, recorder.capture)
    assert onset_seconds(recovered["audioPath"], MIC_HZ) is not None
    assert onset_seconds(recovered["audioPath"], DESKTOP_HZ) is not None


def test_live_values_ride_along_with_a_commit_and_never_cause_one(tmp_path, monkeypatch):
    coordinator = CaptureManifestCoordinator.create(
        tmp_path / f"{STEM}.wav", started_at_ns=1, started_at_iso="2026-12-01T09:30:00.000Z")
    coordinator.add_track("mic", sample_rate=RATE, channels=2, dtype="<f4")
    writes, live = [], {}
    real = coordinator._write_atomic_unlocked
    monkeypatch.setattr(coordinator, "_write_atomic_unlocked", lambda: writes.append(1) or real())
    coordinator.set_live_settings_source(lambda: live)
    coordinator.commit_track("mic", ["mic_0000.pcm.part"], 100)
    live["includeDesktop"] = True
    assert len(writes) == 1
    coordinator.commit_track("mic", ["mic_0000.pcm.part"], 200)
    coordinator.commit_track("mic", ["mic_0000.pcm.part"], 200)
    assert len(writes) == 2 and coordinator.to_dict()["includeDesktop"] is True

    def broken():
        raise RuntimeError("no")

    coordinator.set_live_settings_source(broken)
    coordinator.commit_track("mic", ["mic_0000.pcm.part"], 300)
    coordinator.close()
    assert json.loads((coordinator.session_dir / MANIFEST_FILENAME).read_text())["includeDesktop"] is True


def test_a_desktop_track_whose_writer_failed_is_left_out_but_kept(tmp_path):
    session = crashed_capture(
        tmp_path, change=lambda data: data.update(includeDesktop=False, keepDesktopTrack=True))
    assert_kept(tmp_path, session, recover_capture(tmp_path, session))


def test_a_desktop_track_that_cannot_be_read_never_costs_the_microphone(tmp_path):
    session = crashed_capture(tmp_path, mic_seconds=10.0)
    os.truncate(session / "desktop_0000.pcm.part", 0)
    assert_kept(tmp_path, session, recover_capture(tmp_path, session))


def test_a_desktop_track_with_a_short_segment_inside_is_kept_and_not_mixed(tmp_path, monkeypatch):
    """The last segment is ahead of the manifest, so the total fits although later audio would move."""
    monkeypatch.setattr(capture_tracks, "DEFAULT_SEGMENT_BYTES", 6 * RATE * 8)
    session = crashed_capture(tmp_path, mic_seconds=6.0, desktop_after=0.0, desktop_seconds=10.0)
    first, second = (session / f"desktop_000{index}.pcm.part" for index in range(2))
    sound = first.read_bytes()
    first.write_bytes(sound[: 6 * RATE * 8 - 4096])
    second.write_bytes(sound[6 * RATE * 8:] + bytes(8192))
    manifest = session / MANIFEST_FILENAME
    data = json.loads(manifest.read_text())
    data["tracks"]["desktop"]["segments"] = [first.name, second.name]
    manifest.write_text(json.dumps(data))
    assert_kept(tmp_path, session, recover_capture(tmp_path, session))


def test_a_desktop_track_that_lacks_its_last_moment_still_goes_into_the_file(tmp_path):
    """After a power cut both tracks can lack their last bytes."""
    session = crashed_capture(tmp_path)
    for name in ("mic", "desktop"):
        segment = session / f"{name}_0000.pcm.part"
        segment.write_bytes(segment.read_bytes()[:-4096])
    recovered = recover_capture(tmp_path, session)
    assert onset_seconds(recovered["audioPath"], DESKTOP_HZ) is not None
    assert recovered["duration"] == pytest.approx(4.0, abs=0.05)
    assert not session.exists()


PLACED = {"desktopTrimFrames": 0, "desktopLeadingPadFrames": 0, "micLeadingPadFrames": 0}


def test_desktop_audio_beside_the_lost_end_of_the_microphone_is_kept(tmp_path):
    """The microphone lost its last 4 seconds in a power cut, the desktop audio did not."""
    session = crashed_capture(
        tmp_path, mic_seconds=10.0, desktop_after=0.0,
        change=lambda data: data.update(includeDesktop=True, alignment=PLACED))
    segment = session / "desktop_0000.pcm.part"
    sound = tone(DESKTOP_HZ, 10 * RATE)
    sound[: 7 * RATE] = 0  # So this sound is only where the microphone has nothing.
    segment.write_bytes(sound.tobytes())
    os.truncate(session / "mic_0000.pcm.part", 6 * RATE * 8)
    recovered = recover_capture(tmp_path, session)
    assert recovered["duration"] == pytest.approx(10.0, abs=0.001)
    heard = tone_strength(decode(recovered["audioPath"]), DESKTOP_HZ) > 0.05
    assert not heard[:69].any() and heard[71:99].all()
    voice = tone_strength(decode(recovered["audioPath"]), MIC_HZ) > 0.01
    assert voice[1:59].all() and not voice[61:].any()
    assert not session.exists()


def test_a_long_desktop_track_that_lost_its_end_keeps_its_place_and_length(tmp_path):
    session = crashed_capture(
        tmp_path, mic_seconds=2.0, desktop_after=0.0, desktop_seconds=9.0,
        change=lambda data: data.update(includeDesktop=True, alignment=PLACED))
    os.truncate(session / "desktop_0000.pcm.part", 6 * RATE * 8)
    recovered = recover_capture(tmp_path, session)
    assert recovered["duration"] == pytest.approx(9.0, abs=0.001)
    heard = tone_strength(decode(recovered["audioPath"]), DESKTOP_HZ) > 0.05
    assert heard[1:59].all() and not heard[61:].any()


def test_a_microphone_track_that_cannot_be_read_still_fails_the_recovery(tmp_path):
    session = crashed_capture(tmp_path)
    (session / "mic_0000.pcm.part").unlink()
    with pytest.raises(FinalizationError):
        recover_capture(tmp_path, session)
    assert (session / "desktop_0000.pcm.part").is_file()
    assert len(list_interrupted_captures(tmp_path)) == 1


@pytest.mark.parametrize(
    "code, saved", [(errno.ENOSPC, False), (errno.EACCES, False), (errno.EMFILE, False), (errno.EIO, True)])
def test_only_a_damaged_desktop_track_is_left_out(tmp_path, monkeypatch, code, saved):
    """A full disk, a locked file or too many open files say nothing about the track. A later try can work."""
    session = crashed_capture(tmp_path)
    real = spp._normalize_track_to_stereo_file

    def normalize(**options):
        if options["track_role"] == "desktop":
            raise OSError(code, os.strerror(code))
        return real(**options)

    monkeypatch.setattr(spp, "_normalize_track_to_stereo_file", normalize)
    if saved:
        assert_kept(tmp_path, session, recover_capture(tmp_path, session))
        return
    with pytest.raises((FinalizationError, OSError)):
        recover_capture(tmp_path, session)
    assert "keepDesktopTrack" not in json.loads((session / MANIFEST_FILENAME).read_text())
    assert not (tmp_path / f"{STEM}.opus").exists()
    assert len(list_interrupted_captures(tmp_path)) == 1


def test_a_damaged_desktop_track_beside_an_empty_microphone_fails(tmp_path):
    session = crashed_capture(
        tmp_path, change=lambda data: data["tracks"]["mic"].update(committedFrames=0, segments=[]))
    (session / "desktop_0000.pcm.part").unlink()
    with pytest.raises(FinalizationError):
        recover_capture(tmp_path, session)
    assert not (tmp_path / f"{STEM}.opus").exists()
    # The mark for a saved microphone would hide this capture from every later start.
    assert "keepDesktopTrack" not in json.loads((session / MANIFEST_FILENAME).read_text())


@pytest.mark.parametrize("audio_only", [False, True], ids=["transcribe", "audio-only"])
@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_recorder_whose_app_died_saves_by_itself_and_the_next_start_finds_it(tmp_path, platform, audio_only):
    extra = ["--transcription-selection", json.dumps(SELECTION), *(["--audio-only"] if audio_only else [])]
    pid = run_with_dead_app(platform, tmp_path / f"{STEM}.wav", *extra)
    session, audio = tmp_path / f"{STEM}.capture", tmp_path / f"{STEM}.opus"
    deadline = time.monotonic() + TIMEOUT
    while session.exists() and time.monotonic() < deadline:
        time.sleep(0.05)
    assert not session.exists(), f"recorder {pid} did not save"
    assert onset_seconds(audio, MIC_HZ) is not None and onset_seconds(audio, DESKTOP_HZ) is not None

    handoffs = list_recovery_handoffs(tmp_path)
    assert [item["transcriptionSelection"] for item in handoffs] == ([] if audio_only else [SELECTION])
    manager = MeetingManager(recordings_dir=str(tmp_path))
    assert manager.scan_and_sync_recordings()["added"] == 1
    (meeting,) = manager.list_meetings()
    if audio_only:
        assert meeting["transcriptionError"] == "AUDIO_ONLY_NOT_TRANSCRIBED"
        assert (meeting["language"], meeting["model"]) == ("fr", "small")
    else:
        assert meeting["transcriptionStatus"] == "pending"


def test_a_normal_stop_leaves_the_request_beside_the_audio_until_history_has_it(tmp_path):
    recorder = RecorderProcess(
        "linux", tmp_path / f"{STEM}.wav", "--transcription-selection", json.dumps(SELECTION))
    recorder.wait_committed(1)
    recorder.send("stop")
    assert recorder.finish()[-1]["success"] is True
    left = sorted(path.name for path in tmp_path.iterdir() if path.suffix != ".lock")
    assert left == [f"{STEM}.opus", f"{STEM}.recovery-request.json"]
    assert [item["transcriptionSelection"] for item in list_recovery_handoffs(tmp_path)] == [SELECTION]
