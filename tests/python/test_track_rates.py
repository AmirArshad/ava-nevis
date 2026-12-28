"""The formats that a recorder says at its start, against what its spools write."""

import json

import pytest

from audio.capture_manifest import CaptureManifestCoordinator
from audio.track_rates import track_bytes_per_second
from audio.track_spool import TrackSpool
from recorder_process import PLATFORMS, RecorderProcess


@pytest.mark.parametrize(
    "rate, channels, dtype, expected",
    [(48000, 1, "<f4", 192000), (48000, 2, "<f4", 384000), (44100, 2, "<i2", 176400), (48000, 8, "<i2", 768000)],
)
def test_one_second_of_a_track_is_as_large_as_it_says(tmp_path, rate, channels, dtype, expected):
    manifest = CaptureManifestCoordinator.create(
        tmp_path / "recording.wav", started_at_ns=1, started_at_iso="2026-01-01T00:00:00.000Z")
    manifest.add_track("mic", sample_rate=rate, channels=channels, dtype=dtype)
    try:
        said = track_bytes_per_second(manifest)
        spool = TrackSpool(
            manifest, manifest.session_dir, "mic", sample_rate=rate, channels=channels, dtype=dtype)
        assert spool.append(b"\x00" * expected)
        assert spool.close().committed_frames == rate
        written = sum(part.stat().st_size for part in manifest.session_dir.glob("mic_*.pcm.part"))
    finally:
        manifest.close()
    assert said == {"mic": expected}
    assert written == expected


@pytest.mark.parametrize("manifest", [None, object()])
def test_formats_that_are_not_known_never_fail_a_start(manifest):
    assert track_bytes_per_second(manifest) == {}


@pytest.mark.parametrize("hold", [[], ["--hold-capture"]])
@pytest.mark.parametrize("platform", PLATFORMS)
def test_each_recorder_says_at_its_start_what_its_tracks_write(tmp_path, platform, hold):
    recorder = RecorderProcess(platform, tmp_path / "meeting.wav", *hold, open_after=0.1)
    try:
        said = recorder.events("recording_started")[0]["bytesPerSecond"]
        if hold:
            recorder.wait_for_opening()
            recorder.send("begin_capture")
        recorder.wait_committed(0.1)
        tracks = json.loads((recorder.capture / "manifest.json").read_text())["tracks"]
        # The files are at least as long as what is committed, and a few seconds longer.
        for source, track in tracks.items():
            frames, rate = track["committedFrames"], track["sampleRate"]
            size = sum(part.stat().st_size for part in recorder.capture.glob(f"{source}_*.pcm.part"))
            assert frames * said[source] <= size * rate <= (frames + 5 * rate) * said[source]
        assert set(said) == set(tracks) == {"mic", "desktop"}
    finally:
        recorder.kill()
