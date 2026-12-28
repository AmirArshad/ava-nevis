"""A source that is lost while recording: what is saved, what the user is told, and what ends."""

from __future__ import annotations

import shutil
import time

import pytest

from backend.audio.capture_recovery import recover_capture
from recorder_process import DESKTOP_HZ, MIC_HZ, PLATFORMS, RATE, RecorderProcess, heard_between

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
LOST = "DESKTOP_ONLY_SOURCE_LOST"
EXACT = RATE // 40  # Both tones have whole waves in it, so neither is heard in the other.


def start(platform, folder, *extra, **options):
    # On macOS the desktop source is a helper process, so losing it means that the process died.
    return RecorderProcess(
        platform, folder / "meeting.wav", *extra, helper_process=platform == "macos", **options)


def told(messages, *kinds):
    return [item for item in messages if item.get("type") in (kinds or ("warning", "error"))]


def saved_file(messages):
    result = messages[-1]
    assert result["success"] is True, messages
    return result.get("outputPath") or result["audioPath"]


@needs_ffmpeg
@pytest.mark.parametrize("platform,ending", [
    (platform, ending) for platform in PLATFORMS for ending in ("stop", "app-gone", "crash")
    # The end of the command input is run for every platform by the command loop test.
    if ending != "app-gone" or platform == "linux"
])
def test_desktop_audio_after_the_end_of_the_microphone_is_saved(tmp_path, platform, ending):
    recorder = start(platform, tmp_path, mic_seconds=1.0)
    recorder.wait_committed(1)
    mic, desktop = recorder.places()[MIC_HZ], recorder.places()[DESKTOP_HZ]
    recorder.wait_until(lambda: recorder.committed("desktop") >= (7 + mic) * RATE)
    if ending == "crash":
        recorder.kill()
        path = recover_capture(tmp_path, recorder.capture)["audioPath"]
    else:
        recorder.send("stop") if ending == "stop" else recorder.process.stdin.close()
        path = saved_file(recorder.finish())
    assert heard_between(path, MIC_HZ, EXACT) == pytest.approx((mic, mic + 1.0), abs=0.11)
    begin, end = heard_between(path, DESKTOP_HZ, EXACT)
    assert begin == pytest.approx(desktop, abs=0.11) and end >= 6.8
    assert not recorder.capture.exists()


@needs_ffmpeg
@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_microphone_that_never_delivers_does_not_cost_the_desktop_audio(tmp_path, platform):
    recorder = start(platform, tmp_path, mic_seconds=-1)
    recorder.wait_until(lambda: recorder.committed("desktop") >= 2 * RATE)
    assert recorder.committed("mic") == 0
    recorder.send("stop")
    begin, end = heard_between(saved_file(recorder.finish()), DESKTOP_HZ, EXACT)
    assert begin == pytest.approx(recorder.places()[DESKTOP_HZ], abs=0.11) and end >= 1.9


@pytest.mark.parametrize("platform", ["linux", "macos"])
def test_a_silent_microphone_device_is_reported_once(tmp_path, platform):
    recorder = start(platform, tmp_path, mic_seconds=0.5, mic_no_data_seconds=0.6)
    recorder.wait_until(lambda: told(recorder.messages))
    longer = recorder.committed("desktop") + 2 * RATE
    recorder.wait_until(lambda: recorder.committed("desktop") >= longer)
    recorder.send("stop")
    (warning,) = told(recorder.finish())
    assert (warning["type"], warning["code"]) == ("warning", "MIC_NO_DATA")
    assert warning["message"] == "No microphone audio has arrived for 0.6 seconds. The recording is still running."
    assert warning["help"]


@pytest.mark.parametrize("platform", ["linux", "macos"])
def test_a_held_or_muted_microphone_without_data_is_not_reported(tmp_path, platform):
    recorder = start(
        platform, tmp_path, "--hold-capture", mic_seconds=0.3, mic_no_data_seconds=0.6)
    recorder.wait_for_opening()
    assert told(recorder.messages) == []
    recorder.send("mute_mic")
    recorder.wait_event("source_mute_changed")
    recorder.send("begin_capture")
    recorder.wait_event("capture_started")
    recorder.wait_until(lambda: recorder.committed("desktop") >= 1.2 * RATE)
    assert told(recorder.messages) == []
    recorder.send("unmute_mic")
    recorder.wait_until(lambda: told(recorder.messages))
    recorder.send("cancel")
    (warning,) = told(recorder.finish())
    assert warning["code"] == "MIC_NO_DATA"


@needs_ffmpeg
@pytest.mark.parametrize("ending", ["stop", "crash"])
def test_a_killed_macos_helper_keeps_the_audio_before_it(tmp_path, ending):
    recorder = start("macos", tmp_path, desktop_seconds=1.5, desktop_delay=0.6)
    recorder.wait_until(lambda: recorder.committed("mic") >= 4 * RATE)
    if ending == "crash":
        recorder.kill()
        path = recover_capture(tmp_path, recorder.capture)["audioPath"]
    else:
        recorder.send("stop")
        path = saved_file(recorder.finish())
    (warning,) = told(recorder.messages)
    assert (warning["type"], warning["code"]) == ("warning", "DESKTOP_AUDIO_FAILED")
    assert "before this point is kept" in warning["message"] and "only" not in warning["help"]
    mic, desktop = recorder.places()[MIC_HZ], recorder.places()[DESKTOP_HZ]
    assert heard_between(path, DESKTOP_HZ, EXACT) == pytest.approx((desktop, desktop + 1.5), abs=0.11)
    begin, end = heard_between(path, MIC_HZ, EXACT)
    assert begin == pytest.approx(mic, abs=0.11) and end >= 3.9


@needs_ffmpeg
@pytest.mark.parametrize("ending", ["stop", "crash"])
def test_a_lost_windows_output_is_told_and_keeps_the_audio_before_it(tmp_path, ending):
    recorder = start("windows", tmp_path, desktop_seconds=1.5)
    recorder.wait_until(lambda: recorder.committed("mic") >= 4 * RATE)
    if ending == "crash":
        recorder.kill()
        path = recover_capture(tmp_path, recorder.capture)["audioPath"]
    else:
        recorder.send("stop")
        path = saved_file(recorder.finish())
    (warning,) = told(recorder.messages)
    assert (warning["type"], warning["code"]) == ("warning", "DESKTOP_AUDIO_FAILED")
    assert "before this point is kept" in warning["message"] and "only" not in warning["help"]
    mic, desktop = recorder.places()[MIC_HZ], recorder.places()[DESKTOP_HZ]
    assert heard_between(path, DESKTOP_HZ, EXACT) == pytest.approx((desktop, desktop + 1.5), abs=0.11)
    begin, end = heard_between(path, MIC_HZ, EXACT)
    assert begin == pytest.approx(mic, abs=0.11) and end >= 3.9


@needs_ffmpeg
def test_a_quiet_windows_output_beside_a_microphone_is_not_a_loss(tmp_path):
    recorder = start("windows", tmp_path, desktop_seconds=1.0, desktop_end="silent")
    recorder.wait_until(lambda: recorder.committed("mic") >= 3 * RATE)
    recorder.send("stop")
    messages = recorder.finish()
    assert told(messages) == []
    saved_file(messages)


@needs_ffmpeg
@pytest.mark.parametrize("command", ["stop", "cancel"])
def test_a_normal_end_of_the_macos_helper_is_not_a_loss(tmp_path, command):
    recorder = start("macos", tmp_path)
    recorder.wait_committed(1)
    recorder.send(command)
    messages = recorder.finish()
    assert told(messages) == [] and messages[-1]["success"] is True


@pytest.mark.parametrize("platform, end", [
    ("linux", "lost"), ("linux", "blocked"), ("macos", "lost"), ("windows", "lost")])
@needs_ffmpeg
def test_a_desktop_only_recording_ends_and_is_saved_when_its_source_is_lost(tmp_path, platform, end):
    recorder = start(
        platform, tmp_path, "--capture-mode", "desktop-only", desktop_seconds=1.5, desktop_end=end)
    messages = recorder.finish()
    (error,) = told(messages)
    assert (error["type"], error["code"]) == ("error", LOST) and error["message"] and error["help"]
    assert "microphone" not in (error["message"] + error["help"]).lower()
    assert messages[-1]["endReason"] == LOST and recorder.process.returncode == 0
    desktop = recorder.places()[DESKTOP_HZ]
    assert heard_between(saved_file(messages), DESKTOP_HZ, EXACT) == pytest.approx((desktop, desktop + 1.5), abs=0.11)
    assert not recorder.capture.exists()


@needs_ffmpeg
@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_desktop_only_recording_whose_writer_fails_saves_what_was_written(tmp_path, platform):
    recorder = start(platform, tmp_path, "--capture-mode", "desktop-only", failing_writer="desktop")
    messages = recorder.finish()
    (error,) = told(messages)
    assert error["code"] == LOST and messages[-1]["endReason"] == LOST
    desktop = recorder.places()[DESKTOP_HZ]
    begin, end = heard_between(saved_file(messages), DESKTOP_HZ, EXACT)
    assert begin == pytest.approx(desktop, abs=0.11) and 0.9 <= end <= 1.3


@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_desktop_only_recording_that_lost_its_source_before_any_audio_fails(tmp_path, platform):
    recorder = start(
        platform, tmp_path, "--capture-mode", "desktop-only", "--hold-capture", desktop_seconds=0.5)
    messages = recorder.finish()
    assert LOST in [item["code"] for item in told(messages)]
    assert messages[-1]["success"] is False and "endReason" not in messages[-1]
    assert recorder.process.returncode == 1 and list(tmp_path.glob("*.opus")) == []


@needs_ffmpeg
@pytest.mark.parametrize("platform", PLATFORMS)
def test_silence_is_not_a_lost_source(tmp_path, platform):
    quiet = {"desktop_seconds": 1.0, "desktop_end": "silent"} if platform == "windows" else {}
    recorder = start(platform, tmp_path, "--capture-mode", "desktop-only", **quiet)
    recorder.wait_until(lambda: recorder.committed("desktop") >= 0.8 * RATE)
    recorder.send("mute_desktop")
    time.sleep(3)
    assert recorder.process.poll() is None
    recorder.send("stop")
    messages = recorder.finish()
    assert told(messages) == [] and "endReason" not in messages[-1]
    saved_file(messages)


@needs_ffmpeg
@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_desktop_track_that_starts_late_does_not_lengthen_the_recording(tmp_path, platform):
    recorder = start(platform, tmp_path, desktop_delay=5.5 if platform == "macos" else 4.0)
    recorder.wait_until(lambda: recorder.committed("desktop") >= 1 * RATE)
    recorder.send("stop")
    messages = recorder.finish()
    end = heard_between(saved_file(messages), MIC_HZ)[1]
    assert messages[-1]["duration"] == pytest.approx(end, abs=0.4)


def test_a_microphone_that_comes_back_is_watched_again():
    from backend.audio import source_loss

    class Recorder(source_loss.SourceLoss):
        include_mic, now = True, 0.0
        recording_start_time = 0.0
        _hold = type("Hold", (), {"held": False})
        capture_clock = property(lambda self: lambda: self.now)

        def _get_mute_controller(self):
            gate = type("Gate", (), {"is_muted": staticmethod(lambda: False)})
            return type("Mute", (), {"mic": gate})

        def _warn(self, code, *_args, **_extra):
            sent.append((code, self.now))

    sent, recorder = [], Recorder()
    for now, data in ((9, None), (10, None), (30, None), (31, 31.0), (32, 31.0), (42, 31.0), (60, 31.0)):
        recorder.now, recorder.last_mic_data_time = float(now), data
        recorder.check_microphone_data()
    assert sent == [("MIC_NO_DATA", 10.0), ("MIC_NO_DATA", 42.0)]


def levels_of(recorder):
    with recorder.changed:
        return [item for item in recorder.messages if item.get("type") == "levels"]


@pytest.mark.parametrize("platform", PLATFORMS)
def test_the_levels_say_how_long_the_microphone_is_overdue(tmp_path, platform):
    recorder = RecorderProcess(platform, tmp_path / "meeting.wav", "--hold-capture", mic_seconds=3.0)
    recorder.wait_for_opening()
    assert levels_of(recorder) and all("micOverdueMs" not in item for item in levels_of(recorder)), "countdown"
    recorder.send("begin_capture")
    recorder.wait_event("capture_started")
    recorder.wait_until(lambda: recorder.committed("mic") >= RATE)
    # Audio arrives. A busy computer may bring the first of it late.
    recorder.wait_until(lambda: levels_of(recorder)[-1].get("micOverdueMs", 1000) < 400)
    recorder.wait_until(lambda: levels_of(recorder)[-1]["micOverdueMs"] >= 1000)
    recorder.send("mute_mic")
    recorder.wait_event("source_mute_changed")
    muted = levels_of(recorder)[-1]["micOverdueMs"]
    recorder.wait_until(lambda: levels_of(recorder)[-1]["micOverdueMs"] > muted + 300)
    assert levels_of(recorder)[-1]["desktop"] > 0, "desktop audio still arrives"
    recorder.send("cancel")
    recorder.finish()


@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_recording_without_a_microphone_says_nothing_about_one(tmp_path, platform):
    recorder = RecorderProcess(platform, tmp_path / "meeting.wav", "--capture-mode", "desktop-only")
    recorder.wait_until(lambda: recorder.committed("desktop") >= RATE)
    recorder.send("cancel")
    recorder.finish()
    assert levels_of(recorder) and all("micOverdueMs" not in item for item in levels_of(recorder))


def test_a_linux_recording_without_a_desktop_source_counts_its_microphone(tmp_path):
    recorder = start("linux", tmp_path, "--loopback", "none")
    recorder.wait_until(lambda: len(levels_of(recorder)) > 3)
    recorder.send("cancel")
    recorder.finish()
    assert all(item["micOverdueMs"] < 400 for item in levels_of(recorder))
    assert "Could not tell when audio" not in "".join(recorder.stderr)


def test_a_quiet_windows_output_has_no_level_and_is_no_problem(tmp_path):
    recorder = start("windows", tmp_path, desktop_seconds=1.0, desktop_end="silent")
    recorder.wait_until(lambda: any(item["desktop"] > 0 for item in levels_of(recorder)))
    recorder.wait_until(lambda: levels_of(recorder)[-1]["desktop"] == 0)
    recorder.send("cancel")
    recorder.finish()
    assert told(recorder.messages) == []
    assert all(item["micOverdueMs"] < 400 for item in levels_of(recorder))
