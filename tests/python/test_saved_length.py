"""A recording is only saved, and its raw audio only deleted, when the finished file is as long as
the captured audio. Every test here runs the real FFmpeg.
"""

from __future__ import annotations

import json
import os
import shutil
import time
from pathlib import Path

import numpy as np
import pytest

import backend.audio.capture_tracks as capture_tracks
import backend.audio.compressor as compressor
import backend.audio.streaming_post_processor as spp
from backend.audio.capture_manifest import CaptureManifestCoordinator, MANIFEST_FILENAME
from backend.audio.capture_recovery import recover_captures
from backend.audio.track_spool import TrackSpool
from backend.audio.wav_io import probe_wav_pcm_geometry

FFMPEG = shutil.which("ffmpeg")
pytestmark = pytest.mark.skipif(not FFMPEG, reason="needs a real ffmpeg")


def build_capture(root: Path, frames: int, *, rate: int = 48000, state: str = "recording") -> Path:
    coordinator = CaptureManifestCoordinator.create(
        root / "meeting.opus", started_at_ns=1, started_at_iso="2026-07-13T12:00:00.000Z"
    )
    coordinator.set_processing_profile("windows-v1")
    coordinator.set_mix_params()
    coordinator.add_track("mic", sample_rate=rate, channels=1, dtype="<i2")
    tone = np.sin(2 * np.pi * 440 * np.arange(frames) / rate) * 9000
    (coordinator.session_dir / "mic_0000.pcm.part").write_bytes(tone.astype("<i2").tobytes())
    coordinator.commit_track("mic", ["mic_0000.pcm.part"], committed_frames=frames)
    coordinator.set_primary_track("mic")
    coordinator.set_include_desktop(False)
    coordinator.set_state(state)
    coordinator.close()
    return coordinator.session_dir


def finalize(root: Path, session: Path) -> spp.FinalizationResult:
    return spp.finalize_capture(session / MANIFEST_FILENAME, root / "meeting.opus", ffmpeg_path=FFMPEG)


def stop_the_encoder_early(monkeypatch, seconds: float) -> None:
    """The encode ends early with a decodable file and exit code 0, as after a read that failed."""
    real_run = compressor.subprocess.run

    def run(cmd, *args, **kwargs):
        if "libopus" in cmd:
            cmd = [*cmd[:-1], "-t", str(seconds), cmd[-1]]
        return real_run(cmd, *args, **kwargs)

    monkeypatch.setattr(compressor.subprocess, "run", run)


@pytest.mark.parametrize("seconds, rate, probe", [
    (seconds, rate, probe)
    for seconds, rate in [(0.001, 48000), (0.02, 48000), (0.3, 44100), (0.7, 16000), (7.33, 44100), (61, 48000)]
    for probe in ["ffprobe", "ffmpeg only"]
    if seconds != 61 or probe == "ffmpeg only"  # Only ffmpeg's Duration line has minutes to parse.
])
def test_a_whole_recording_of_any_length_is_saved_as_opus(tmp_path, monkeypatch, seconds, rate, probe):
    if probe == "ffmpeg only":  # Like the installed app.
        monkeypatch.setattr(compressor, "resolve_ffprobe_path", lambda *_args: None)
    session = build_capture(tmp_path, round(seconds * rate), rate=rate)
    result = finalize(tmp_path, session)
    assert Path(result.final_path).name == "meeting.opus"
    assert result.duration == pytest.approx(seconds, abs=0.02)
    assert not session.exists()


@pytest.mark.parametrize("encoded", [5, 19.8])
def test_a_short_opus_file_is_replaced_by_the_whole_wav(tmp_path, monkeypatch, encoded):
    session = build_capture(tmp_path, 20 * 48000)
    stop_the_encoder_early(monkeypatch, encoded)
    result = finalize(tmp_path, session)
    assert Path(result.final_path).name == "meeting.wav"
    assert probe_wav_pcm_geometry(result.final_path)["frames"] == 20 * 48000
    assert result.duration == 20
    assert not (tmp_path / "meeting.opus").exists()
    assert not session.exists()


def test_a_short_opus_file_without_room_for_the_wav_keeps_the_capture(tmp_path, monkeypatch):
    session = build_capture(tmp_path, 20 * 48000)
    raw = (session / "mic_0000.pcm.part").read_bytes()
    stop_the_encoder_early(monkeypatch, 5)

    def no_room(*_args):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(spp, "copy_whole_wav", no_room)
    with pytest.raises(spp.FinalizationError) as caught:
        finalize(tmp_path, session)
    assert caught.value.recoverable_path is None
    assert (session / "mic_0000.pcm.part").read_bytes() == raw
    assert (session / MANIFEST_FILENAME).is_file()
    # Nothing that the library would take for the recording.
    assert not [*tmp_path.glob("*.opus"), *tmp_path.glob("*.wav")]


def test_an_opus_file_whose_length_cannot_be_read_is_replaced_by_the_whole_wav(tmp_path, monkeypatch):
    session = build_capture(tmp_path, 48000)
    monkeypatch.setattr(spp, "probe_audio_duration_seconds", lambda *_args: None)
    assert Path(finalize(tmp_path, session).final_path).name == "meeting.wav"


def test_a_finished_wav_of_the_wrong_length_keeps_the_capture(tmp_path, monkeypatch):
    session = build_capture(tmp_path, 20 * 48000)

    def short_wav(_source, output, _rate, **_kwargs):
        wav = Path(output).with_suffix(".wav")
        compressor.subprocess.run(
            [FFMPEG, "-v", "error", "-f", "lavfi", "-i", "sine=d=5:r=48000", "-ac", "2", str(wav)], check=True
        )
        return str(wav), {}

    monkeypatch.setattr(spp, "compress_and_report", short_wav)
    with pytest.raises(spp.FinalizationError, match="not as long as the captured audio"):
        finalize(tmp_path, session)
    assert (session / "mic_0000.pcm.part").is_file()


def test_the_encoder_is_told_to_stop_with_an_error_when_a_read_fails(tmp_path, monkeypatch):
    """Without ``-xerror`` FFmpeg takes a failed read for the end of the file and reports success."""
    commands = []
    real_run = compressor.subprocess.run
    monkeypatch.setattr(
        compressor.subprocess, "run", lambda cmd, *a, **k: commands.append(cmd) or real_run(cmd, *a, **k)
    )
    finalize(tmp_path, build_capture(tmp_path, 4800))
    encode = next(cmd for cmd in commands if "libopus" in cmd)
    assert encode.index("-xerror") < encode.index("-i")


@pytest.mark.parametrize("probe", ["ffprobe", "ffmpeg only"])
def test_no_ffmpeg_shares_the_stdin_of_the_recorder(tmp_path, monkeypatch, probe):
    """FFmpeg reads commands from stdin. There it takes the recorder's own, and on Windows it can hang."""
    if probe == "ffmpeg only":
        monkeypatch.setattr(compressor, "resolve_ffprobe_path", lambda *_args: None)
    started = []
    real_popen = compressor.subprocess.Popen

    class Popen(real_popen):
        def __init__(self, cmd, *args, **kwargs):
            started.append((" ".join(map(str, cmd)), kwargs.get("stdin")))
            super().__init__(cmd, *args, **kwargs)

    monkeypatch.setattr(compressor.subprocess, "Popen", Popen)
    finalize(tmp_path, build_capture(tmp_path, 4800))
    assert len(started) >= 4
    piped = [cmd for cmd, stdin in started if stdin == compressor.subprocess.PIPE]
    assert len(piped) == 1 and "pipe:0" in piped[0]
    assert [cmd for cmd, stdin in started if stdin not in (compressor.subprocess.PIPE, compressor.subprocess.DEVNULL)] == []


# --- a file that a crash left beside its capture ---------------------------------------------------


def write_opus(root: Path, seconds: float) -> Path:
    target = root / "meeting.opus"
    compressor.subprocess.run(
        [FFMPEG, "-v", "error", "-y", "-f", "lavfi", "-i", f"sine=d={seconds}:r=48000", "-ac", "2",
         "-c:a", "libopus", str(target)],
        check=True,
    )
    return target


def file_length(path) -> float:
    return spp.probe_audio_duration_seconds(path, FFMPEG)


@pytest.mark.parametrize("seconds, left", [(60, 57.5), (20, 19.2)])
def test_recovery_makes_a_file_again_that_the_crash_cut_short(tmp_path, seconds, left):
    session = build_capture(tmp_path, seconds * 48000, state="finalizing")
    write_opus(tmp_path, left)
    result = recover_captures(tmp_path, [session], ffmpeg_path=FFMPEG)
    assert result["success"], result
    assert result["recovered"][0]["duration"] == seconds
    assert file_length(tmp_path / "meeting.opus") == pytest.approx(seconds, abs=0.05)
    assert not session.exists()


@pytest.mark.parametrize("seconds, state", [(20, "finalizing"), (0.3, "finalizing"), (20, "complete")])
def test_recovery_takes_a_whole_file_as_it_is(tmp_path, seconds, state):
    session = build_capture(tmp_path, round(seconds * 48000), state=state)
    saved = write_opus(tmp_path, seconds).read_bytes()
    assert recover_captures(tmp_path, [session], ffmpeg_path=FFMPEG)["success"]
    assert (tmp_path / "meeting.opus").read_bytes() == saved
    assert not session.exists()


def test_recovery_still_takes_a_slightly_short_file_that_was_marked_complete(tmp_path):
    """Its clean-up had begun, so the raw audio may be gone in part."""
    session = build_capture(tmp_path, 60 * 48000, state="complete")
    saved = write_opus(tmp_path, 58).read_bytes()
    assert recover_captures(tmp_path, [session], ffmpeg_path=FFMPEG)["success"]
    assert (tmp_path / "meeting.opus").read_bytes() == saved


# --- a track whose last bytes never reached the disk -----------------------------------------------


def cut_segment(session: Path, name: str, missing_bytes: int) -> None:
    segment = session / name
    os.truncate(segment, segment.stat().st_size - missing_bytes)


@pytest.mark.parametrize("missing_bytes", [4096, 4095, 5 * 48000 * 2])
def test_recovery_saves_what_is_there_when_the_end_of_the_last_segment_is_missing(tmp_path, missing_bytes, capsys):
    session = build_capture(tmp_path, 20 * 48000)
    cut_segment(session, "mic_0000.pcm.part", missing_bytes)
    result = recover_captures(tmp_path, [session], ffmpeg_path=FFMPEG)
    assert result["success"], result
    # Silence takes the place of the lost end, so the file is as long as the recording was.
    assert result["recovered"][0]["duration"] == 20
    assert file_length(tmp_path / "meeting.opus") == pytest.approx(20, abs=0.05)
    assert "missing at the end of the mic track" in capsys.readouterr().err
    assert not session.exists()


def test_recovery_can_be_repeated_when_it_stopped_after_saving_a_short_track(tmp_path, monkeypatch):
    session = build_capture(tmp_path, 20 * 48000)
    cut_segment(session, "mic_0000.pcm.part", 4 * 48000 * 2)

    def killed(_coordinator):
        raise KeyboardInterrupt

    with monkeypatch.context() as patch:
        patch.setattr(spp, "_cleanup_finalized_session", killed)
        with pytest.raises(KeyboardInterrupt):
            recover_captures(tmp_path, [session], ffmpeg_path=FFMPEG)
    result = recover_captures(tmp_path, [session], ffmpeg_path=FFMPEG)
    assert result["success"], result
    assert file_length(tmp_path / "meeting.opus") == pytest.approx(20, abs=0.05)


def seconds_with_sound(path: Path) -> float:
    pcm = compressor.subprocess.run(
        [FFMPEG, "-v", "error", "-i", str(path), "-f", "s16le", "-ac", "1", "-ar", "48000", "-"],
        stdin=compressor.subprocess.DEVNULL, capture_output=True, check=True).stdout
    blocks = np.frombuffer(pcm, "<i2").astype(np.int32)[: len(pcm) // 2 // 4800 * 4800].reshape(-1, 4800)
    return float(np.count_nonzero(np.abs(blocks).max(axis=1) > 500)) / 10


def recover_without_ffmpeg_starting(root: Path, session: Path, monkeypatch) -> None:
    def refuse(**_options):
        raise OSError("ffmpeg could not start")

    with monkeypatch.context() as patch:
        patch.setattr(spp, "_stream_final_wav_via_ffmpeg", refuse)
        assert not recover_captures(root, [session], ffmpeg_path=FFMPEG)["success"]


def test_a_failed_recovery_does_not_forget_audio_that_comes_back(tmp_path, monkeypatch):
    """A later try after a repair of the disk finds the end of the track again."""
    session = build_capture(tmp_path, 10 * 48000)
    segment = session / "mic_0000.pcm.part"
    whole = segment.read_bytes()
    cut_segment(session, segment.name, 4 * 48000 * 2)
    tracks = json.loads((session / MANIFEST_FILENAME).read_text(encoding="utf-8"))["tracks"]
    recover_without_ffmpeg_starting(tmp_path, session, monkeypatch)
    assert json.loads((session / MANIFEST_FILENAME).read_text(encoding="utf-8"))["tracks"] == tracks
    segment.write_bytes(whole)
    assert recover_captures(tmp_path, [session], ffmpeg_path=FFMPEG)["success"]
    assert seconds_with_sound(tmp_path / "meeting.opus") == pytest.approx(10, abs=0.11)


def test_two_losses_that_are_too_long_together_keep_the_capture(tmp_path, monkeypatch):
    session = build_capture(tmp_path, 20 * 48000)
    cut_segment(session, "mic_0000.pcm.part", 4 * 48000 * 2)
    recover_without_ffmpeg_starting(tmp_path, session, monkeypatch)
    cut_segment(session, "mic_0000.pcm.part", 4 * 48000 * 2)
    assert not recover_captures(tmp_path, [session], ffmpeg_path=FFMPEG)["success"]
    assert (session / "mic_0000.pcm.part").stat().st_size == 12 * 48000 * 2


def test_a_lost_end_at_another_sample_rate_is_as_long_as_it_was(tmp_path):
    session = build_capture(tmp_path, 10 * 44100, rate=44100)
    cut_segment(session, "mic_0000.pcm.part", 4 * 44100 * 2)
    result = recover_captures(tmp_path, [session], ffmpeg_path=FFMPEG)
    assert result["recovered"][0]["duration"] == pytest.approx(10, abs=0.001)
    assert seconds_with_sound(tmp_path / "meeting.opus") == pytest.approx(6, abs=0.11)


def test_more_than_five_missing_seconds_still_fail_the_recovery(tmp_path):
    session = build_capture(tmp_path, 20 * 48000)
    cut_segment(session, "mic_0000.pcm.part", 5 * 48000 * 2 + 2)
    manifest = (session / MANIFEST_FILENAME).read_text(encoding="utf-8")
    result = recover_captures(tmp_path, [session], ffmpeg_path=FFMPEG)
    assert "short of committed frames" in result["failed"][0]["message"]
    assert (session / "mic_0000.pcm.part").is_file()
    after = json.loads((session / MANIFEST_FILENAME).read_text(encoding="utf-8"))
    assert after["tracks"] == json.loads(manifest)["tracks"]


def test_a_stop_never_accepts_a_short_track(tmp_path):
    session = build_capture(tmp_path, 20 * 48000)
    cut_segment(session, "mic_0000.pcm.part", 4096)
    with pytest.raises(spp.FinalizationError, match="short of committed frames"):
        finalize(tmp_path, session)
    assert (session / "mic_0000.pcm.part").is_file()


@pytest.mark.parametrize(
    "damage", ["short middle", "missing middle", "short middle, longer last", "short last", "empty last", "missing last"])
def test_only_the_last_of_several_segments_may_be_short(tmp_path, monkeypatch, damage):
    """Audio behind a short segment in the middle would move, so that still fails."""
    segment_bytes = 6 * 48000 * 2
    monkeypatch.setattr(capture_tracks, "DEFAULT_SEGMENT_BYTES", segment_bytes)
    session = build_capture(tmp_path, 14 * 48000)
    raw = (session / "mic_0000.pcm.part").read_bytes()
    names = [f"mic_{index:04d}.pcm.part" for index in range(3)]
    for index, name in enumerate(names):
        (session / name).write_bytes(raw[index * segment_bytes:(index + 1) * segment_bytes])
    manifest = session / MANIFEST_FILENAME
    data = json.loads(manifest.read_text(encoding="utf-8"))
    data["tracks"]["mic"]["segments"] = names
    manifest.write_text(json.dumps(data), encoding="utf-8")

    hurt = names[1] if "middle" in damage else names[2]
    if "missing" in damage:
        (session / hurt).unlink()
    else:
        cut_segment(session, hurt, (session / hurt).stat().st_size if "empty" in damage else 4096)
    if "longer last" in damage:  # The recorder writes ahead of the manifest, so the total can still fit.
        with open(session / names[2], "ab") as handle:
            handle.write(bytes(8192))
    result = recover_captures(tmp_path, [session], ffmpeg_path=FFMPEG)
    assert result["success"] is ("middle" not in damage), result
    assert session.exists() is ("middle" in damage)
    if "middle" not in damage:
        assert result["recovered"][0]["duration"] == 14
        assert seconds_with_sound(tmp_path / "meeting.opus") == pytest.approx(14 if "short" in damage else 12, abs=0.11)


def test_every_segment_before_the_last_that_the_recorder_writes_is_full(tmp_path):
    """The recovery refuses a track in which one is not. 12 bytes a frame do not divide 64 MiB."""
    coordinator = CaptureManifestCoordinator.create(
        tmp_path / "meeting.opus", started_at_ns=1, started_at_iso="2026-07-13T12:00:00.000Z")
    coordinator.set_processing_profile("windows-v1")
    coordinator.set_mix_params()
    coordinator.add_track("mic", sample_rate=48000, channels=3, dtype="<f4")
    coordinator.set_primary_track("mic")
    coordinator.set_include_desktop(False)
    spool = TrackSpool(coordinator, coordinator.session_dir, "mic", 48000, 3, "<f4")
    block = bytes(12 * 1024 * 1024 // 2)
    frames = 0
    while frames * 12 < 70 * 1024 * 1024:
        while spool._queued_bytes:
            time.sleep(0.005)
        assert spool.append(block)
        frames += len(block) // 12
    assert spool.close().committed_frames == frames
    track = coordinator.get_track("mic")
    session = coordinator.session_dir
    coordinator.close()
    assert [(session / name).stat().st_size for name in track["segments"]] == [
        64 * 1024 * 1024 // 12 * 12, frames * 12 - 64 * 1024 * 1024 // 12 * 12]
    assert capture_tracks.damaged_earlier_segment(session, track) is None
    os.truncate(session / track["segments"][0], 64 * 1024 * 1024 // 12 * 12 - 12)
    assert capture_tracks.damaged_earlier_segment(session, track) == track["segments"][0]
