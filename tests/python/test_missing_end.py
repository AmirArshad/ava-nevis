"""More than 5 seconds are missing at the end of a crashed capture: it is saved only when the person chose that.

Every capture here is real audio on the disk, saved by the real recovery and FFmpeg, and the finished file is
decoded again. The microphone plays 440 Hz and the desktop 1000 Hz.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.audio import capture_tracks, streaming_post_processor as spp
from backend.audio.capture_desktop_mix import settle_recovered_mix
from backend.audio.capture_manifest import CaptureManifestCoordinator, MANIFEST_FILENAME
from backend.audio.capture_recovery import list_interrupted_captures, recover_captures
from backend.audio.streaming_post_processor import FinalizationError, finalize_capture
from backend.meetings.attention import library_attention
from recorder_process import DESKTOP_HZ, MIC_HZ, RATE, decode, tone_strength
from test_crash_recovery_desktop_audio import PLACED, STEM, crashed_capture

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
FRAME = 8
ROOT = Path(__file__).resolve().parents[2]


def mic_only(data):
    del data["tracks"]["desktop"]
    data["includeDesktop"] = False


def both(data):
    data.update(includeDesktop=True, alignment=PLACED)


def capture(root, *, mic=None, desktop=None, seconds=20.0, change=both, profile="linux-v1"):
    """A crash that left only the first ``mic`` and ``desktop`` seconds of each track."""
    session = crashed_capture(root, mic_seconds=seconds, desktop_after=0.0, change=change, profile=profile)
    for name, left in (("mic", mic), ("desktop", desktop)):
        if left is not None:
            os.truncate(session / f"{name}_0000.pcm.part", round(left * RATE) * FRAME)
    if change is mic_only:
        (session / "desktop_0000.pcm.part").unlink()
    return session


def offered(root):
    (candidate,) = list_interrupted_captures(root)
    return candidate.get("missingEnd")


def everything_in(session):
    return {path.name: path.read_bytes() for path in session.iterdir() if path.name != "session.lock"}


def recover(root, session, key=None):
    return recover_captures(root, [session], accepted_missing_end=key)


def refusal(root, session, key=None):
    """The answer to a recovery that must change nothing at all."""
    before = everything_in(session)
    result = recover(root, session, key)
    assert not result["success"] and everything_in(session) == before
    assert not list(root.glob("*.opus")) + list(root.glob("*.wav"))
    return result["failed"][0]


def heard_until(audio, hz, seconds):
    heard = tone_strength(decode(str(audio)), hz) > 0.01
    last = round(seconds * 10)
    return bool(heard[1:last - 1].all() and not heard[last + 1:].any())


@pytest.mark.parametrize("profile", ["linux-v1", "macos-v1", "windows-v1"])
def test_a_recording_without_its_end_waits_for_the_choice_and_is_then_saved(tmp_path, profile):
    session = capture(tmp_path, mic=8, change=mic_only, profile=profile)
    missing = offered(tmp_path)
    assert missing == {
        "key": f"mic:{12 * RATE}", "ofSeveralTracks": False, "secondsLeft": 8.0,
        "tracks": [{"track": "mic", "seconds": 12.0, "state": "short"}],
    }
    failed = refusal(tmp_path, session)
    assert (failed["code"], failed["missingEnd"]) == ("END_MISSING", missing)
    # The next start offers the same.
    assert offered(tmp_path) == missing
    assert library_attention(tmp_path, datetime.now(timezone.utc))["captures"][0]["missingEnd"] == missing

    result = recover(tmp_path, session, missing["key"])
    assert result["success"], result
    assert result["recovered"][0]["duration"] == pytest.approx(20, abs=0.001)
    assert heard_until(result["recovered"][0]["audioPath"], MIC_HZ, 8)
    assert not session.exists() and list_interrupted_captures(tmp_path) == []


@pytest.mark.parametrize("mic, desktop, lost", [
    (8, None, {"mic": 12}), (None, 9, {"desktop": 11}), (8, 9, {"mic": 12, "desktop": 11}),
    (8, 17, {"mic": 12, "desktop": 3}),  # The small loss is told too.
])
def test_each_track_says_what_it_lacks_and_keeps_the_rest_in_place(tmp_path, mic, desktop, lost):
    session = capture(tmp_path, mic=mic, desktop=desktop)
    missing = offered(tmp_path)
    assert {track["track"]: track["seconds"] for track in missing["tracks"]} == lost and missing["ofSeveralTracks"]
    assert missing["secondsLeft"] == max(mic or 20, desktop or 20)
    refusal(tmp_path, session)
    result = recover(tmp_path, session, missing["key"])
    assert result["success"], result
    audio = result["recovered"][0]["audioPath"]
    assert heard_until(audio, MIC_HZ, mic or 20) and heard_until(audio, DESKTOP_HZ, desktop or 20)
    assert result["recovered"][0]["duration"] == pytest.approx(20, abs=0.001) and not session.exists()


def test_a_microphone_of_which_nothing_is_left_is_offered_for_the_sake_of_the_desktop_audio(tmp_path):
    session = capture(tmp_path, mic=0)
    missing = offered(tmp_path)
    assert (missing["tracks"], missing["secondsLeft"]) == ([{"track": "mic", "seconds": 20.0, "state": "empty"}], 20.0)
    refusal(tmp_path, session)
    result = recover(tmp_path, session, missing["key"])
    assert result["success"], result
    assert heard_until(result["recovered"][0]["audioPath"], DESKTOP_HZ, 20)


@pytest.mark.parametrize("left", [{"mic": 0, "change": mic_only}, {"mic": 0, "desktop": 0}])
def test_nothing_is_offered_or_saved_when_nothing_is_left(tmp_path, left):
    session = capture(tmp_path, **left)
    assert offered(tmp_path) is None
    before = {name: data for name, data in everything_in(session).items() if name.endswith(".pcm.part")}
    for key in (None, f"mic:{20 * RATE}"):
        assert not recover(tmp_path, session, key)["success"]
    assert before.items() <= everything_in(session).items()
    assert not list(tmp_path.glob("*.opus")) + list(tmp_path.glob("*.wav"))


@pytest.mark.parametrize("desktop", ["empty", "gone"])
def test_silence_alone_is_not_saved_when_the_rest_goes_after_the_choice(tmp_path, desktop):
    session = capture(tmp_path, mic=0, desktop=0)
    if desktop == "gone":
        (session / "desktop_0000.pcm.part").unlink()
    with pytest.raises(FinalizationError):
        finalize_capture(session / MANIFEST_FILENAME, tmp_path / f"{STEM}.opus", recovered=True,
                         accepted_lost_frames={"mic": 20 * RATE, "desktop": 20 * RATE})
    assert session.is_dir() and not (tmp_path / f"{STEM}.opus").exists()


def with_desktop_trim(trim_frames):
    def change(data):
        data.update(includeDesktop=True, alignment={**PLACED, "desktopTrimFrames": trim_frames})
    return change


@pytest.mark.parametrize("desktop", [0.25, 0.5])
def test_nothing_is_offered_or_saved_when_only_pre_start_desktop_audio_is_left(tmp_path, desktop):
    trim = RATE // 2
    session = capture(tmp_path, mic=0, desktop=desktop, change=with_desktop_trim(trim))
    assert offered(tmp_path) is None
    before = {name: data for name, data in everything_in(session).items() if name.endswith(".pcm.part")}
    lost_desktop = round((20.0 - desktop) * RATE)
    for key in (None, f"mic:{20 * RATE}", f"mic:{20 * RATE},desktop:{lost_desktop}"):
        assert not recover(tmp_path, session, key)["success"]
    with pytest.raises(FinalizationError):
        finalize_capture(
            session / MANIFEST_FILENAME,
            tmp_path / f"{STEM}.opus",
            recovered=True,
            accepted_lost_frames={"mic": 20 * RATE, "desktop": lost_desktop},
        )
    assert before.items() <= everything_in(session).items()
    assert not list(tmp_path.glob("*.opus")) + list(tmp_path.glob("*.wav"))


def test_surviving_desktop_audio_past_the_trim_is_offered_and_saved(tmp_path):
    trim = RATE // 2
    session = capture(tmp_path, mic=0, desktop=1.0, change=with_desktop_trim(trim))
    missing = offered(tmp_path)
    assert missing is not None
    assert missing["secondsLeft"] == pytest.approx(0.5, abs=1e-6)
    refusal(tmp_path, session)
    result = recover(tmp_path, session, missing["key"])
    assert result["success"], result
    audio = result["recovered"][0]["audioPath"]
    assert result["recovered"][0]["duration"] == pytest.approx(20.0, abs=0.001)
    assert heard_until(audio, DESKTOP_HZ, 0.5)
    assert not session.exists()


def test_a_quiet_recording_past_the_trim_is_still_offered_and_saved(tmp_path):
    trim = RATE // 2
    session = capture(tmp_path, mic=0, desktop=1.0, change=with_desktop_trim(trim))
    # Replace the surviving desktop frames with digital silence: recovery checks frame counts, not amplitude.
    (session / "desktop_0000.pcm.part").write_bytes(b"\x00" * (RATE * FRAME))
    missing = offered(tmp_path)
    assert missing is not None
    assert missing["secondsLeft"] == pytest.approx(0.5, abs=1e-6)
    result = recover(tmp_path, session, missing["key"])
    assert result["success"], result
    assert result["recovered"][0]["duration"] == pytest.approx(20.0, abs=0.001)
    assert not session.exists()


def test_a_discard_that_was_cut_off_is_not_offered(tmp_path):
    """It deletes the microphone first. A power cut leaves its file, empty or short."""
    session = capture(tmp_path)
    (session / "mic_0000.pcm.part").unlink()
    assert offered(tmp_path) is None
    assert not recover(tmp_path, session, f"mic:{20 * RATE}")["success"]
    assert (session / "desktop_0000.pcm.part").is_file()


def test_desktop_audio_that_cannot_be_read_is_told_and_its_capture_stays(tmp_path):
    session = capture(tmp_path, mic=8)
    (session / "desktop_0000.pcm.part").unlink()
    missing = offered(tmp_path)
    assert [track["state"] for track in missing["tracks"]] == ["short", "unreadable"]
    result = recover(tmp_path, session, missing["key"])
    assert result["success"], result
    assert heard_until(result["recovered"][0]["audioPath"], MIC_HZ, 8)
    assert session.is_dir()


def in_segments(session, seconds_each):
    """Splits the microphone file as a recorder with small segments would have written it."""
    manifest = session / MANIFEST_FILENAME
    data = json.loads(manifest.read_text())
    sound = (session / "mic_0000.pcm.part").read_bytes()
    size = seconds_each * RATE * FRAME
    names = [f"mic_{index:04d}.pcm.part" for index in range(-(-len(sound) // size))]
    for index, name in enumerate(names):
        (session / name).write_bytes(sound[index * size:(index + 1) * size])
    data["tracks"]["mic"]["segments"] = names
    manifest.write_text(json.dumps(data))
    return [session / name for name in names]


@pytest.mark.parametrize("last", ["empty", "gone"])
def test_an_end_that_is_missing_across_two_files_is_still_only_the_end(tmp_path, monkeypatch, last):
    monkeypatch.setattr(capture_tracks, "DEFAULT_SEGMENT_BYTES", 8 * RATE * FRAME)
    session = capture(tmp_path, change=mic_only)
    segments = in_segments(session, 8)
    os.truncate(segments[1], 4 * RATE * FRAME + 3)  # Also cut inside a frame.
    if last == "empty":
        os.truncate(segments[2], 0)
    else:
        segments[2].unlink()
    missing = offered(tmp_path)
    assert missing["tracks"][0]["seconds"] == 8.0
    result = recover(tmp_path, session, missing["key"])
    assert result["success"], result
    assert heard_until(result["recovered"][0]["audioPath"], MIC_HZ, 12)


def test_a_gap_in_the_middle_is_never_offered(tmp_path, monkeypatch):
    monkeypatch.setattr(capture_tracks, "DEFAULT_SEGMENT_BYTES", 8 * RATE * FRAME)
    session = capture(tmp_path, change=mic_only)
    segments = in_segments(session, 8)
    os.truncate(segments[1], RATE * FRAME)
    os.truncate(segments[2], RATE * FRAME)
    assert offered(tmp_path) is None
    assert not recover(tmp_path, session, f"mic:{10 * RATE}")["success"]
    assert all(segment.is_file() for segment in segments)


def test_a_choice_counts_only_for_the_loss_that_was_shown(tmp_path):
    session = capture(tmp_path, mic=8, change=mic_only)
    old = offered(tmp_path)["key"]
    os.truncate(session / "mic_0000.pcm.part", 6 * RATE * FRAME)
    failed = refusal(tmp_path, session, old)
    assert (failed["code"], failed["missingEnd"]["tracks"][0]["seconds"]) == ("END_MISSING_CHANGED", 14.0)
    assert recover(tmp_path, session, failed["missingEnd"]["key"])["success"]
    # A second click finds nothing to do, and the saved file stays.
    saved = (tmp_path / f"{STEM}.opus").read_bytes()
    assert recover(tmp_path, session, failed["missingEnd"]["key"])["failed"][0]["code"] == "CAPTURE_NOT_FOUND"
    assert (tmp_path / f"{STEM}.opus").read_bytes() == saved


def test_audio_that_came_back_after_the_question_is_saved_whole(tmp_path):
    session = capture(tmp_path, change=mic_only)
    segment = session / "mic_0000.pcm.part"
    whole = segment.read_bytes()
    os.truncate(segment, 8 * RATE * FRAME)
    key = offered(tmp_path)["key"]
    segment.write_bytes(whole)
    assert offered(tmp_path) is None
    result = recover(tmp_path, session, key)
    assert result["success"] and heard_until(result["recovered"][0]["audioPath"], MIC_HZ, 20)


def test_a_capture_that_is_in_use_is_neither_offered_nor_saved(tmp_path):
    session = capture(tmp_path, mic=8, change=mic_only)
    key = offered(tmp_path)["key"]
    holder = CaptureManifestCoordinator.open_existing(session, lock_timeout=0)
    try:
        assert list_interrupted_captures(tmp_path) == []
        assert not recover(tmp_path, session, key)["success"]
    finally:
        holder.close()
    assert (session / "mic_0000.pcm.part").stat().st_size == 8 * RATE * FRAME
    assert recover(tmp_path, session, key)["success"]


# The process ends where the named function would run, as in a kill or a quit during the save.
KILLED = """
import os, sys
from audio import capture_recovery as recovery, streaming_post_processor as spp
step, root, session, key = sys.argv[1:]
owner, name = {
    "mixing": (spp, "_write_final_pcm"), "before publishing": (spp.os, "replace"),
    "published": (spp, "sync_saved_file"), "before the handoff": (recovery, "write_recovery_handoff"),
    "before complete": (spp.CaptureManifestCoordinator, "set_final_relative_path"),
    "complete": (spp, "_cleanup_finalized_session"), "removing": (spp, "cleanup_completed_capture_session"),
}[step]
real = getattr(owner, name)
def die(*args, **kwargs):
    # The manifest is replaced by the same call. Only the finished file counts here.
    if step == "before publishing" and not str(args[1]).endswith(".opus"):
        return real(*args, **kwargs)
    # The bytes are flushed once before the file gets its name, so that a power cut cannot leave an empty one.
    if step == "published" and str(args[0]).endswith(".recovering.opus"):
        return real(*args, **kwargs)
    os._exit(9)
setattr(owner, name, die)
recovery.recover_captures(root, [session], accepted_missing_end=key)
"""


@pytest.mark.parametrize("step", ["mixing", "before publishing", "published", "before the handoff", "before complete",
                                  "complete", "removing"])
def test_a_save_that_is_killed_loses_nothing_and_makes_no_double(tmp_path, step):
    session = capture(tmp_path, mic=8, desktop=9)
    missing = offered(tmp_path)
    raw = {name: data for name, data in everything_in(session).items() if name.endswith("0000.pcm.part")}
    killed = subprocess.run(
        [sys.executable, "-c", KILLED, step, str(tmp_path), str(session), missing["key"]],
        env={**os.environ, "PYTHONPATH": str(ROOT / "backend")}, stdin=subprocess.DEVNULL, capture_output=True, text=True)
    assert killed.returncode == 9, killed.stderr
    audio = tmp_path / f"{STEM}.opus"
    is_saved = step not in ("mixing", "before publishing")
    assert audio.is_file() is is_saved
    if step != "removing":
        assert raw.items() <= everything_in(session).items(), "the raw files stay until the save has succeeded"
    # Before the file is there the choice is asked for again. After that nothing is left to choose.
    assert offered(tmp_path) == (None if is_saved else missing)
    if not is_saved:
        assert recover(tmp_path, session)["failed"][0]["code"] == "END_MISSING"
    result = recover(tmp_path, session, None if is_saved else missing["key"])
    assert result["success"], result
    assert result["recovered"][0]["audioPath"] == str(audio)
    assert heard_until(audio, MIC_HZ, 8) and heard_until(audio, DESKTOP_HZ, 9)
    assert [path.name for path in tmp_path.iterdir() if path.suffix in (".opus", ".wav")] == [audio.name]
    assert not session.exists()


def test_the_bytes_are_on_the_disk_before_the_file_gets_its_name(tmp_path, monkeypatch):
    """Nothing may replace a finished file of a capture that lost its end, so an empty one would block it for good."""
    session = capture(tmp_path, mic=8, change=mic_only)
    calls = []
    real_sync, real_replace = spp.sync_saved_file, os.replace
    monkeypatch.setattr(spp, "sync_saved_file", lambda path: (calls.append(("flush", str(path))), real_sync(path)))
    monkeypatch.setattr(os, "replace", lambda a, b: (calls.append(("name", str(a), str(b))), real_replace(a, b)))
    assert recover(tmp_path, session, offered(tmp_path)["key"])["success"]
    final = str(tmp_path / f"{STEM}.opus")
    named = next(index for index, call in enumerate(calls) if call[0] == "name" and call[2] == final)
    assert ("flush", calls[named][1]) in calls[:named]


@pytest.mark.parametrize("mic, desktop", [(8, None), (None, 8)])
def test_a_lost_end_does_not_move_a_track_of_an_old_capture(tmp_path, monkeypatch, mic, desktop):
    """v0.5.2 stored no alignment. Linux tells no creation time, so the start comes from the last write and the size."""
    session = crashed_capture(tmp_path, mic_seconds=20.0, desktop_after=0.0)
    for name, left in (("mic", mic), ("desktop", desktop)):
        if left is not None:
            path = session / f"{name}_0000.pcm.part"
            times = path.stat()
            os.truncate(path, left * RATE * FRAME)
            os.utime(path, ns=(times.st_atime_ns, times.st_mtime_ns))
    real_stat = Path.stat

    def without_creation_time(self, **kwargs):
        info = real_stat(self, **kwargs)
        return SimpleNamespace(**{name: getattr(info, name) for name in ("st_size", "st_mtime")}) if (
            self.name.endswith(".pcm.part")) else info

    monkeypatch.setattr(Path, "stat", without_creation_time)
    alignment = settle_recovered_mix(session, json.loads((session / MANIFEST_FILENAME).read_text()))["alignment"]
    assert set(alignment.values()) == {0}


def test_the_command_passes_the_choice(tmp_path):
    session = capture(tmp_path, mic=8, change=mic_only)
    key = offered(tmp_path)["key"]

    def call(*extra):
        done = subprocess.run(
            [sys.executable, "-m", "audio.capture_recovery", "--recordings-dir", str(tmp_path),
             "--recover", str(session), *extra],
            cwd=ROOT / "backend", stdin=subprocess.DEVNULL, capture_output=True, text=True)
        return done.returncode, json.loads(done.stdout)

    code, answer = call()
    assert (code, answer["failed"][0]["code"], answer["failed"][0]["missingEnd"]["key"]) == (1, "END_MISSING", key)
    code, answer = call("--accept-missing-end", key)
    assert (code, answer["success"]) == (0, True)
