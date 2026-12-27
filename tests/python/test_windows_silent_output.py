"""The end of a short sound on Windows, and every way the silent output stream beside it can fail."""

from __future__ import annotations

import time
from types import SimpleNamespace
from unittest import mock

import numpy as np
import pytest
from windows_sound_system import (
    BLOCK, CHANNELS, HEADSET, PACKET, RATE, SPEAKERS, STARTED, SoundSystem, device, device_list, install, run_main,
    windows_mod,
)

from backend.audio import track_spool
from backend.audio.capture_mode import DESKTOP_ONLY_NO_AUDIO_MESSAGE
from backend.audio.capture_spool_runtime import load_track_pcm_array
from backend.audio.track_placement import PAUSE_SECONDS
from backend.audio.windows_silent_output import LoopbackPlacement, is_silence


class Recording:
    """The real recorder on a made-up sound system. ``loopback`` is the index of the recorded device."""

    def __init__(self, tmp_path, monkeypatch, *, mode="desktop-only", outputs=(SPEAKERS,), loopback=None,
                 failures=None, rate=RATE, dither=False):
        self.system = system = SoundSystem(device_list(*outputs), rate, dither)
        system.failures = failures or {}
        self.messages = []
        install(monkeypatch, system, self.messages.append)
        index = len(system.devices) - len(outputs) if loopback is None else loopback
        self.recorder = windows_mod.AudioRecorder(
            0, index, str(tmp_path / "meeting.opus"), preroll_seconds=0, capture_mode=mode)
        self.recorder.is_windows = True  # Blocks of 16,384 frames, on every system that runs this test.
        self._run, system.run = system.run, self.run

    def run(self, until):
        """A made-up minute takes a moment, so the made-up time waits for the disk after each second.

        Otherwise the queue in front of the disk overflows, as it does when a real disk hangs for long.
        """
        system = self.system
        while system.frames < round(until * system.mix_rate):
            self._run(min(until, system.frames / system.mix_rate + 1))
            for spool in (self.recorder._mic_spool, self.recorder._desktop_spool):
                given_up = time.monotonic() + 60
                while spool is not None and spool._queued_bytes and spool._worker.is_alive():
                    assert time.monotonic() < given_up, "the disk takes no audio"
                    time.sleep(0.001)

    def start(self):
        self.recorder.start_recording()
        return self

    def outputs(self):
        return [stream for stream in self.system.streams if stream.output]

    def warnings(self):
        return [item["code"] for item in self.messages if item["type"] in ("warning", "error")]

    def tracks(self):
        """Stop, and return the left channel of each track."""
        recorder = self.recorder
        recorder.is_recording = False
        recorder.callback_watchdog.join(5)
        recorder._close_streams()
        recorder._close_capture_spools_for_mix()
        manifest = recorder._capture_manifest
        return {name: load_track_pcm_array(
            manifest.session_dir, track["segments"], dtype="<i2", channels=CHANNELS)[:, 0]
            for name, track in manifest.to_dict()["tracks"].items() if track["segments"]}


@pytest.fixture
def recording(tmp_path, monkeypatch):
    made = []

    def make(**options):
        made.append(Recording(tmp_path, monkeypatch, **options))
        return made[-1]

    yield make
    for item in made:
        item.system.failures = {}
        item.recorder.cleanup()
        assert item.system.thrown_into_main_thread == [] and item.system.streams == []


def at(seconds):
    return round(seconds * RATE)


def numbers(start, end):
    return (np.arange(at(start), at(end)) % 30000 + 1).astype(np.int16)


def assert_sounds(track, *sounds, shift=0.0):
    """Every frame of these sounds and nothing else, each within a packet of its place.

    A block is full in the middle of a packet, so its callback runs up to a packet late.
    """
    sound = np.flatnonzero(track)
    np.testing.assert_array_equal(track[sound], np.concatenate([numbers(*times) for times in sounds]))
    lengths = np.cumsum([0] + [at(end) - at(start) for start, end in sounds])
    for (start, _end), first, after in zip(sounds, lengths, lengths[1:]):
        assert sound[after - 1] - sound[first] == after - first - 1, "a sound with a hole"
        assert abs(sound[first] - at(start + shift)) <= PACKET


NO_STREAM = {("silence", "open"): OSError(-9985, "Device unavailable")}


# --- the fault ------------------------------------------------------------------------------------


def test_the_end_of_a_short_sound_is_recorded_before_the_next_one(recording):
    """Half a second of sound fills one block of 0.34 seconds and a half."""
    made = recording().start()
    made.system.play(1.0, 0.5)
    made.system.run(3.0)
    track = made.tracks()["desktop"]
    assert_sounds(track, (1.0, 1.5))
    assert at(3.0) - BLOCK - PACKET < len(track) <= at(3.0) + PACKET


def test_without_the_stream_the_end_of_a_short_sound_is_missing_as_before(recording):
    made = recording(failures=NO_STREAM).start()
    made.system.play(1.0, 0.5)
    made.system.run(3.0)
    track = made.tracks()["desktop"]
    np.testing.assert_array_equal(track[track != 0], numbers(1.0, 1.5)[:BLOCK])
    assert abs(len(track) - at(1.0) - BLOCK) <= PACKET


def test_short_sounds_between_pauses_are_whole_and_in_place(recording):
    sounds = [(0.7, 0.8), (2.0, 2.4), (2.9, 3.3), (9.0, 9.1)]
    made = recording(mode="mic-and-desktop").start()
    for start, end in sounds:
        made.system.play(start, end - start)
    made.system.run(12.0)
    tracks = made.tracks()
    assert_sounds(tracks["desktop"], *sounds)
    assert abs(len(tracks["mic"]) - len(tracks["desktop"])) <= BLOCK + PACKET
    assert made.warnings() == []


# --- the stream itself ----------------------------------------------------------------------------


def test_the_stream_plays_zeros_on_the_recorded_device_and_not_on_the_default_one(recording):
    made = recording(outputs=(SPEAKERS, HEADSET), loopback=5).start()
    [stream] = made.outputs()
    assert made.system.devices[stream.index] == device(HEADSET, outputs=CHANNELS)
    for frames in (1, 480, BLOCK, 3 * BLOCK):
        assert stream.callback(None, frames, None, 4) == (bytes(frames * CHANNELS * 2), 0)


@pytest.mark.parametrize("which", [0, 1])
def test_two_outputs_with_the_same_name_are_told_apart(recording, which):
    """Two screens of one model on one graphics card have the same name."""
    made = recording(outputs=(SPEAKERS, SPEAKERS), loopback=4 + which).start()
    assert [stream.index for stream in made.outputs()] == [2 + which]


def test_a_recording_of_the_microphone_alone_opens_no_output(recording):
    made = recording(mode="mic-only").start()
    made.system.run(1.0)
    assert made.outputs() == [] and set(made.tracks()) == {"mic"}


def test_the_app_hears_of_the_start_before_the_stream_is_opened(recording):
    """A sleeping Bluetooth device can take its time."""
    made = recording()
    seen = []
    happens = made.system.happens
    made.system.happens = lambda *event: (seen.append((event, [item.get("event") for item in made.messages])),
                                          happens(*event))
    made.start()
    [before_opening] = [events for event, events in seen if event == ("silence", "open")]
    assert "recording_started" in before_opening


# --- every way it can fail ------------------------------------------------------------------------


def _unknown_device(made):
    made.system.devices[2]["name"] = "Something else"


def _unreadable_list(made):
    made.recorder.pa.get_device_info_by_index = mock.Mock(side_effect=OSError(-9996, "Invalid device"))


def _failure(what):
    def apply(made):
        made.system.failures = {("silence", what): OSError(-9999, "Unanticipated host error")}
    return apply


@pytest.mark.parametrize("break_it", [_unknown_device, _unreadable_list, _failure("open"), _failure("start")],
                         ids=["no-output-device", "unreadable-list", "open", "start"])
def test_a_stream_that_cannot_be_opened_changes_nothing(recording, break_it):
    made = recording(mode="mic-and-desktop")
    break_it(made)
    made.start()
    assert made.outputs() == []
    made.system.play(1.0, 0.5)
    made.system.play(4.0, 0.5)
    made.system.run(6.0)
    desktop = made.tracks()["desktop"]
    sound = desktop[desktop != 0]
    everything = np.concatenate([numbers(1.0, 1.5), numbers(4.0, 4.5)])
    np.testing.assert_array_equal(sound, everything[:2 * BLOCK])  # The rest never filled a block.
    assert made.warnings() == [] and made.recorder.get_async_capture_error() is None


def test_a_stream_that_ends_by_itself_leaves_the_recording_alone(recording):
    made = recording(mode="mic-and-desktop").start()
    made.system.play(1.0, 0.5)
    made.system.run(3.0)
    made.outputs()[0].active = False
    made.system.play(5.0, 0.5)
    made.system.run(8.0)
    made.recorder.check_desktop_stream()
    desktop = made.tracks()["desktop"]
    assert_sounds(desktop[:at(3.0)], (1.0, 1.5))
    # As before: the block that silence began is filled by the next sound, and the last one never.
    later = desktop[at(3.0):]
    later = later[later != 0]
    np.testing.assert_array_equal(later, numbers(5.0, 5.5)[:len(later)])
    assert len(later) > at(0.5) - BLOCK
    assert made.warnings() == []


def test_a_device_that_goes_away_is_reported_as_before(recording):
    made = recording(mode="mic-and-desktop").start()
    made.system.play(1.0, 0.5)
    made.system.run(3.0)
    made.system.lose(SPEAKERS)
    made.recorder.check_desktop_stream()
    made.system.run(5.0)
    made.recorder.check_desktop_stream()
    tracks = made.tracks()
    assert made.warnings() == ["DESKTOP_AUDIO_FAILED"]
    assert_sounds(tracks["desktop"], (1.0, 1.5))
    assert len(tracks["mic"]) > at(4.5)


def test_a_stream_that_cannot_be_closed_does_not_stop_the_clean_up(recording):
    made = recording(failures={("silence", "close"): OSError(-9999, "Unanticipated host error")}).start()
    made.recorder.cleanup()
    assert made.system.log[-1] == ("library", "terminate")


# --- what its silence means for the track ---------------------------------------------------------


@pytest.mark.parametrize("samples, silent", [
    ([0, 0], True), ([0, 2, -2, 1], True), ([0, 3], False), ([0, -3], False), ([0, -32768], False), ([], True),
])
def test_the_noise_of_a_converted_format_is_silence(samples, silent):
    assert is_silence(np.array(samples, dtype="<i2").tobytes()) is silent


@pytest.mark.parametrize("dither", [False, True], ids=["exact-zeros", "dither"])
def test_a_recording_in_which_nothing_played_is_not_saved_as_silence(recording, dither):
    made = recording(dither=dither).start()
    made.system.run(5.0)
    with pytest.raises(RuntimeError, match=DESKTOP_ONLY_NO_AUDIO_MESSAGE[:20]):
        made.tracks()


def test_a_pause_on_a_real_device_is_measured_by_the_clock(recording):
    made = recording(dither=True).start()
    made.system.play(1.0, 0.5)
    made.system.play(9.0, 0.5)
    made.system.run(12.0)
    track = made.tracks()["desktop"]
    hole = np.diff(np.flatnonzero(track[at(1.0):at(9.5)])).max()
    assert hole > at(PAUSE_SECONDS), "the clock measured no pause"
    sound = np.flatnonzero(np.abs(track) > 2)
    assert abs(sound[0] - at(1.0)) <= PACKET and abs(sound[-1] - at(9.5)) <= PACKET


def test_a_meeting_without_desktop_audio_writes_no_desktop_track(recording):
    made = recording(mode="mic-and-desktop").start()
    made.system.run(5.0)
    assert set(made.tracks()) == {"mic"}
    assert made.recorder._capture_manifest.to_dict()["includeDesktop"] is False


def test_a_muted_sound_still_counts_as_desktop_audio(recording):
    made = recording().start()
    made.recorder.set_source_muted("desktop", True)
    made.system.play(1.0, 1.0)
    made.system.run(3.0)
    track = made.tracks()["desktop"]
    assert len(track) > at(3.0) - BLOCK - PACKET and not track.any()


@pytest.mark.parametrize("extra", [0, 1, 2, 3], ids=lambda extra: f"{extra}-silent-blocks")
def test_the_track_goes_on_to_the_last_block(recording, extra):
    """An app that plays silence made it that long before, so it must not get shorter."""
    made = recording().start()
    made.system.play(0.0, BLOCK / RATE)
    made.system.play(BLOCK / RATE, 5.0, samples=lambda frames: np.zeros(len(frames), dtype=np.int16))
    end = (1 + extra) * BLOCK
    made.system.run(-(-end // PACKET) * PACKET / RATE)
    track = made.tracks()["desktop"]
    assert end <= len(track) <= end + PACKET
    np.testing.assert_array_equal(track[track != 0], numbers(0, BLOCK / RATE))


def onsets_of(track, rate):
    sound = np.flatnonzero(track)
    return sound[np.flatnonzero(np.diff(sound, prepend=-rate) > rate // 4)] / rate, len(sound)


@pytest.mark.parametrize("rate", [48000, 96000, 192000])
@pytest.mark.parametrize("speed", [0.99, 1.01], ids=["slow", "fast"])
def test_a_pause_still_takes_up_what_two_clocks_drifted_apart(recording, speed, rate):
    """Blocks arrive all the time now. The sound after a pause must be at its place again."""
    made = recording(rate=rate)
    made.system.clock = lambda: STARTED + made.system.frames / rate / speed
    made.recorder.capture_clock = made.system.clock
    made.start()
    starts = [10.0 * index + 5 for index in range(6)]
    for start in starts:
        made.system.play(start, 1.0)
    made.system.run(62.0)
    onsets, frames = onsets_of(made.tracks()["desktop"], rate)
    assert frames == len(starts) * rate
    # Without it the last one is half a second off. Within a pause of 9 seconds it can be 0.1.
    np.testing.assert_allclose(onsets, [start / speed for start in starts], atol=0.11)


def test_a_slow_disk_loses_nothing_of_a_made_up_minute(recording, monkeypatch):
    """The minute is more than five times what the queue in front of the disk holds."""
    sync = track_spool.sync_handle
    monkeypatch.setattr(track_spool, "sync_handle", lambda descriptor: (time.sleep(0.3), sync(descriptor)))
    made = recording(rate=192000).start()
    made.system.play(1.0, 60.0)
    made.system.run(62.0)
    onsets, frames = onsets_of(made.tracks()["desktop"], 192000)
    assert (len(onsets), frames) == (1, 60 * 192000) and made.warnings() == []


@pytest.mark.parametrize("rate", [44100, 48000, 88200, 96000, 160000, 176400, 192000])
def test_pauses_move_no_sound_at_any_sample_rate(recording, rate):
    """At 176.4 kHz and above a block is shorter than the lateness that counts as a pause."""
    made = recording(rate=rate).start()
    starts = [1.0 + 2 * index for index in range(10)]
    for start in starts:
        made.system.play(start, 0.5)
    made.system.run(21.5)
    onsets, frames = onsets_of(made.tracks()["desktop"], rate)
    assert frames == len(starts) * rate // 2
    np.testing.assert_allclose(onsets, starts, atol=0.0101)


@pytest.mark.parametrize("rate", [48000, 88200, 96000, 160000, 176400, 192000])
@pytest.mark.parametrize("sound_blocks", [1, 2, 5])
@pytest.mark.parametrize("late", [0.0, 0.03, 0.08, 0.15, 0.25, 0.3])
def test_a_late_callback_before_a_pause_moves_no_sound(rate, sound_blocks, late):
    """The last block of each sound comes late, and those behind it at once. Nothing else is late."""
    written = []
    placement = LoopbackPlacement(rate, 1, lambda pcm, position: written.append((position, pcm)) or True)
    held_up_until = 0.0
    for index in range(1, 200):
        ended = (index + 1) * BLOCK / rate
        place = index % 20
        if place == sound_blocks:
            held_up_until = ended + late
        now = max(ended, held_up_until)
        if 1 <= place <= sound_blocks:
            assert placement.add(np.full(BLOCK, index, dtype=np.int16).tobytes(), now, 0.0)
        else:
            assert placement.add_silence(bytes(2 * BLOCK), now, 0.0)
    placement.settle()
    placed = {int(np.frombuffer(pcm, dtype=np.int16)[0]): position for position, pcm in written if any(pcm)}
    assert list(placed) == [index for index in range(1, 200) if 1 <= index % 20 <= sound_blocks]
    np.testing.assert_allclose(list(placed.values()), [index * BLOCK for index in placed], atol=2)


@pytest.mark.parametrize("rate", [48000, 192000])
@pytest.mark.parametrize("ppm", [-100, 100], ids=["fast", "slow"])
def test_the_sound_after_an_hour_of_silence_is_at_its_place(rate, ppm):
    """Two clocks drift apart by 0.36 seconds in that hour. A track that runs ahead is never cut."""
    written = []
    placement = LoopbackPlacement(rate, 1, lambda pcm, position: written.append((position, pcm)) or True)
    second = rate / BLOCK
    sounds = [*range(1, round(10 * second)), *range(round(3610 * second), round(3620 * second))]
    is_sound = set(sounds)
    sound, silence = np.full(BLOCK, 7, dtype=np.int16).tobytes(), bytes(2 * BLOCK)
    block = BLOCK / rate * (1 + ppm / 1e6)
    for index in range(1, sounds[-1] + 1):
        if index in is_sound:
            assert placement.add(sound, (index + 1) * block, 0.0)
        else:
            assert placement.add_silence(silence, (index + 1) * block, 0.0)
    assert placement.settle()
    placed = [position / rate for position, pcm in written if pcm == sound]
    np.testing.assert_allclose(placed, [index * block for index in sounds], atol=0.06)
    assert all(after - before >= BLOCK for (before, _), (after, _) in zip(written, written[1:]))


def test_silence_from_the_countdown_is_not_recorded(recording):
    made = recording()
    made.recorder._hold = hold = SimpleNamespace(held=True, recorder_ready=lambda *_args: None)
    made.start()
    made.system.run(3.0)
    made.recorder.recording_start_time = made.system.clock()
    hold.held = False
    made.system.play(4.0, 0.5)
    made.system.run(6.0)
    track = made.tracks()["desktop"]
    assert_sounds(track, (4.0, 4.5), shift=-3.0)
    assert len(track) <= at(3.0) + PACKET


def test_the_stall_note_stays_away_while_silence_arrives(recording):
    """Only a missing stream still brings it, for the log alone."""
    made = recording(mode="mic-and-desktop").start()
    made.system.play(1.0, 0.5)
    made.system.run(20.0)
    assert made.system.clock() - made.recorder.last_desktop_callback_time < BLOCK / RATE
    made.tracks()
    assert made.warnings() == []


# --- the end of the recording ---------------------------------------------------------------------


@pytest.mark.parametrize("command, failures", [
    ("stop", {}),
    ("cancel", {}),
    ("stop", {("silence", "close"): OSError(-9999, "Unanticipated host error")}),
], ids=["stop", "cancel", "stop-with-a-failing-close"])
def test_every_end_closes_the_stream_after_the_answer_and_before_the_library(
        tmp_path, monkeypatch, command, failures):
    """The answer is out before anything that could hang: the recording is safe by then."""
    system = SoundSystem(device_list(SPEAKERS))
    system.failures = failures

    def commands():
        system.play(0.5, 0.5)
        system.run(2.0)
        yield f"{command}\n"

    run_main(monkeypatch, system, tmp_path / "meeting.opus", commands)
    end = system.log[system.log.index(("desktop", "close"), system.log.index(("silence", "open"))):]
    saved = [("file", "saved")] if command == "stop" else []
    assert end == [("desktop", "close"), *saved, ("answer", True), ("silence", "close"), ("library", "terminate")]
    assert system.streams == [] and system.thrown_into_main_thread == []


def test_a_failed_start_leaves_no_stream(tmp_path, monkeypatch):
    system = SoundSystem(device_list(SPEAKERS))
    system.failures = {("desktop", "start"): OSError(-9999, "Unanticipated host error")}

    def probing_works(kind, what, happens=system.happens):
        # The constructor starts a stream too, to try the sample rate.
        opened = system.log.count(("desktop", "open"))
        failures, system.failures = system.failures, system.failures if opened > 1 else {}
        try:
            happens(kind, what)
        finally:
            system.failures = failures

    system.happens = probing_works
    with pytest.raises(SystemExit):
        run_main(monkeypatch, system, tmp_path / "meeting.opus", lambda: iter(()))
    assert ("answer", False) in system.log and ("silence", "open") not in system.log
    assert system.log[-1] == ("library", "terminate") and system.streams == []


# --- the end of a recording ------------------------------------------------------------------------


def test_a_discard_does_not_wait_for_the_next_check_of_the_callbacks(recording, monkeypatch):
    made = recording()
    monkeypatch.setattr(windows_mod, "WATCHDOG_CHECK_INTERVAL", 60)
    recorder = made.start().recorder
    watchdog = recorder.callback_watchdog
    assert watchdog.is_alive()
    recorder.cancel_recording()
    assert not watchdog.is_alive()

    # The next recording is watched again.
    made.start()
    assert recorder.callback_watchdog is not watchdog and recorder.callback_watchdog.is_alive()
