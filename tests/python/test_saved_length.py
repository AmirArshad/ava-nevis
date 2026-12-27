"""A recording is only saved, and its raw audio only deleted, when the finished file is as long as
the captured audio. Every test here runs the real FFmpeg.
"""

from __future__ import annotations

import shutil
from pathlib import Path

import numpy as np
import pytest

import backend.audio.compressor as compressor
import backend.audio.streaming_post_processor as spp
from backend.audio.capture_manifest import CaptureManifestCoordinator, MANIFEST_FILENAME
from backend.audio.capture_recovery import recover_captures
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


@pytest.mark.parametrize("probe", ["ffprobe", "ffmpeg only"])
@pytest.mark.parametrize("seconds, rate", [
    (0.001, 48000), (0.02, 48000), (0.3, 44100), (0.7, 16000), (1, 48000), (7.33, 44100), (61, 48000),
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


@pytest.mark.parametrize("seconds, left", [(120, 117.5), (20, 19.2)])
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
    session = build_capture(tmp_path, 120 * 48000, state="complete")
    saved = write_opus(tmp_path, 118).read_bytes()
    assert recover_captures(tmp_path, [session], ffmpeg_path=FFMPEG)["success"]
    assert (tmp_path / "meeting.opus").read_bytes() == saved
