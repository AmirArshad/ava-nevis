"""Where the macOS recorder puts microphone audio that comes back after a gap.

The recorder, its callback, its spools and its manifest are real. Only the devices and the clock
are made up, so this runs on every host. Every frame carries its own number, so a lost, repeated
or shifted frame shows up.
"""

from __future__ import annotations

import random
import shutil
import threading
import time
from types import SimpleNamespace

import numpy as np
import pytest

import backend.audio.macos_recorder as macos
from backend.audio.capture_hold import NOT_HELD, CaptureHold
from backend.audio.capture_recovery import recover_capture
from backend.audio.capture_spool_runtime import load_track_pcm_array
from backend.audio.macos_mic_placement import MicrophonePlacement
from recorder_process import decode, tone_strength

RATE = 1000
BLOCK = 100
OPENED = 5000.0


def numbered(first, end):
    return np.arange(first, end, dtype=np.float32)


def played(start, end):
    """What a track that lost and moved nothing holds between two moments. Frame 1 is the first."""
    return numbered(round(start * RATE) + 1, round(end * RATE) + 1)


def wait_for(condition):
    end = time.monotonic() + 10
    while not condition():
        assert time.monotonic() < end, "timed out"
        time.sleep(0.005)


class Recording:
    """A macOS recording whose microphone delivers numbered frames when the test says so."""

    def __init__(self, folder, monkeypatch, *, mode="mic-only", rate=RATE, block=BLOCK, hold=NOT_HELD):
        self.folder, self.rate, self.block = folder, rate, block
        self.now, self.sent, self.callback = OPENED, [], None
        self.desktop = SimpleNamespace(
            start_recording=lambda: True, stop_recording=lambda: None, abandon=lambda: None,
            drain_warnings=lambda: [], error_event=threading.Event(), last_error=None,
            first_audio_time=None, last_audio_time=None, audio_sink=None, audio_filter=None,
            status_wakeup_event=None, buffer_lock=threading.Lock(), audio_buffer=[])
        session = self

        class InputStream:
            def __init__(self, *, callback, **_options):
                session.callback = callback

            def __enter__(self):
                return self

            def __exit__(self, *_error):
                return False

        monkeypatch.setattr(macos, "sd", SimpleNamespace(
            InputStream=InputStream, query_devices=lambda: [{"name": "fake", "max_input_channels": 1}]))
        monkeypatch.setattr(macos, "SWIFT_CAPTURE_AVAILABLE", True)
        monkeypatch.setattr(macos, "SwiftAudioCapture", lambda **_options: self.desktop)
        monkeypatch.setattr(macos, "_send_json_message", self.sent.append)
        self.recorder = macos.MacOSAudioRecorder(
            0, 1, str(folder / "meeting.wav"), sample_rate=rate, chunk_size=block,
            preroll_seconds=0, capture_mode=mode, hold=hold)
        self.recorder.capture_clock = lambda: self.now
        assert self.recorder.start_recording()

    def deliver(self, start, *, late=0.0, data=None):
        """A block whose first frame was played ``start`` seconds after the opening."""
        self.now = OPENED + start + self.block / self.rate + late
        if data is None:
            first = round(start * self.rate) + 1
            data = numbered(first, first + self.block)
        self.callback(data.reshape(-1, 1).copy(), self.block, None, None)

    def run(self, start, end, late=lambda _index: 0.0):
        for index in range(round((end - start) * self.rate / self.block)):
            self.deliver(start + index * self.block / self.rate, late=late(index))

    def deliver_desktop(self, start, data):
        self.now = OPENED + start + len(data) / self.rate
        if self.desktop.first_audio_time is None:
            self.desktop.first_audio_time = self.now
        self.desktop.last_audio_time = self.now
        assert self.desktop.audio_sink(self.desktop.audio_filter(np.repeat(data.reshape(-1, 1), 2, axis=1)))

    def committed(self):
        return self.recorder._mic_spool.committed_frames

    def codes(self):
        return [item["code"] for item in self.sent if "code" in item]

    def track(self):
        """End the recording as Stop does and return the microphone track."""
        self.recorder._set_running(False)
        self.recorder.mic_thread.join(10)
        self.recorder.desktop_capture_start_time = self.recorder._resolve_desktop_capture_start_time()
        self.recorder._close_capture_spools_for_mix()
        manifest = self.recorder._capture_manifest
        self.manifest = manifest.to_dict()
        track = load_track_pcm_array(
            manifest.session_dir, manifest.get_track("mic")["segments"], dtype="<f4", channels=1)
        self.recorder._release_capture_spools()
        return track


@pytest.fixture
def recording(tmp_path, monkeypatch):
    made = []

    def make(**options):
        made.append(Recording(tmp_path, monkeypatch, **options))
        return made[-1]

    yield make
    for item in made:
        item.recorder._set_running(False)
        item.recorder._release_capture_spools()


@pytest.mark.parametrize("gap", [0.06, 0.12, 3.0, 700.0])
@pytest.mark.parametrize("late", [0.0, 0.09])
def test_a_microphone_that_comes_back_goes_on_at_its_place(recording, gap, late):
    """macOS needs about 0.06 seconds to move a stream to another device. 700 seconds is longer than
    the limit for one gap in a track that is not placed."""
    session = recording()
    session.run(0.0, 1.0)
    back = 1.0 + gap
    session.run(back, back + 3.0, lambda index: late if index == 0 else 0.0)
    track = session.track()
    np.testing.assert_array_equal(track[:RATE], played(0, 1))
    assert not track[RATE:round(back * RATE)].any()
    np.testing.assert_array_equal(track[round(back * RATE):], played(back, back + 3))


@pytest.mark.parametrize("late", [
    lambda index: 0.03 * (index % 3),
    # The callbacks are held up for a second. The system keeps the blocks and hands them over at once.
    lambda index: max(0.0, 1.0 - 0.1 * (index - 40)) if index >= 40 else 0.0,
    lambda index: {0: 0.12, 1: 0.03}.get(index, 0.0),
    lambda index: 0.4 if index == 40 else 0.3 if index == 41 else 0.2 if index == 42 else 0.0,
], ids=["jitter", "held-up", "late-start", "short-hold-up"])
def test_late_callbacks_lose_nothing_and_add_nothing(recording, late):
    session = recording()
    session.run(0.0, 8.0, late)
    np.testing.assert_array_equal(session.track(), played(0, 8))


def test_a_hold_up_that_costs_audio_adds_no_more_silence_than_that(recording):
    """The callbacks are held up for two seconds, and the system keeps only the last half second."""
    session = recording()
    session.run(0.0, 2.0)
    session.run(3.5, 4.0, lambda index: 0.4 - index * 0.1)
    session.run(4.0, 5.0)
    track = session.track()
    assert not track[2 * RATE:3500].any() and len(track) == 5 * RATE
    np.testing.assert_array_equal(track[3500:], played(3.5, 5))


def test_a_gap_that_never_ends_adds_nothing_and_warns_once(recording):
    session = recording()
    session.run(0.0, 2.0)
    for second in range(3, 3600):
        session.now = OPENED + second
        session.recorder.check_microphone_data()
    assert session.codes() == ["MIC_NO_DATA"] and session.recorder.is_recording()
    np.testing.assert_array_equal(session.track(), played(0, 2))


def test_every_loss_is_warned_about_once(recording):
    session = recording()
    for start in (0.0, 30.0, 60.0):
        session.run(start, start + 1.0)
        session.recorder.check_microphone_data()
        for second in range(12, 28):
            session.now = OPENED + start + second
            session.recorder.check_microphone_data()
    assert session.codes() == ["MIC_NO_DATA"] * 3
    track = session.track()
    assert len(track) == 61 * RATE
    np.testing.assert_array_equal(track[60 * RATE:], played(60, 61))


def test_a_stop_writes_the_block_that_waits(recording):
    session = recording()
    session.run(0.0, 1.0)
    session.deliver(4.0)
    assert session.recorder._mic_placement._waiting
    track = session.track()
    assert not track[RATE:4 * RATE].any()
    np.testing.assert_array_equal(track[4 * RATE:], played(4, 4.1))


def test_a_discard_does_not_write_the_block_that_waits(recording, monkeypatch):
    session = recording()
    session.run(0.0, 1.0)
    session.deliver(4.0)
    spool, closed_with = session.recorder._mic_spool, []
    close = spool.close
    monkeypatch.setattr(spool, "close", lambda **options: closed_with.append(options) or close(**options))
    session.recorder.cancel_recording()
    # Hours of silence that are being written do not hold up a discard.
    assert closed_with == [{"discard": True}] and spool.written_frames == RATE
    assert list(session.folder.glob("*.capture")) == []
    session.deliver(4.1)  # A last callback of the closing stream.
    assert spool.written_frames == RATE and session.codes() == []


def test_a_block_that_waits_reaches_the_disk_when_no_other_follows(recording):
    """A crash later in that gap must not cost it."""
    session = recording()
    session.run(0.0, 1.0)
    session.deliver(4.0)
    arrived = session.now
    session.now = arrived + 0.5
    session.recorder.check_microphone_data()
    assert session.recorder._mic_placement._waiting
    session.now = arrived + 1.5
    session.recorder.check_microphone_data()
    wait_for(lambda: session.committed() == 4100)


def test_the_first_block_after_the_opening_is_kept_whole_and_sets_the_start(recording):
    hold = CaptureHold(True)
    session = recording(mode="mic-and-desktop", hold=hold)
    session.run(-2.0, -0.05)
    session.now = OPENED
    hold.begin()
    session.deliver(-0.05, late=0.02)
    assert session.recorder.mic_capture_start_time == session.now == pytest.approx(OPENED + 0.07)
    started = session.now
    session.run(0.05, 1.05)
    session.run(6.05, 7.05)
    session.deliver_desktop(0.0, np.ones(100, dtype=np.float32))
    track = session.track()
    np.testing.assert_array_equal(track[:1100], played(-0.05, 1.05))
    # The first block came 0.02 seconds late, so the whole track is that late. The gap gets its length.
    assert not track[1100:6100].any()
    np.testing.assert_array_equal(track[6100:], played(6.05, 7.05))
    assert session.recorder.mic_capture_start_time == started
    assert session.manifest["alignment"] == {
        "desktopTrimFrames": 0, "desktopLeadingPadFrames": 30, "micLeadingPadFrames": 0}


def test_sleep_and_a_moved_system_clock_are_no_gap(recording, monkeypatch):
    """The clock of the recorder stops with the computer, as that of the helper does."""
    session = recording()
    assert macos.MacOSAudioRecorder.capture_clock is time.monotonic
    session.run(0.0, 1.0)
    monkeypatch.setattr(time, "time", lambda: 9e9)
    session.run(1.0, 2.0)
    np.testing.assert_array_equal(session.track(), played(0, 2))


def test_a_mute_during_a_gap_keeps_every_muted_frame_off_the_disk(recording):
    session = recording()
    loud = np.full(BLOCK, 0.5, dtype=np.float32)

    def deliver(start):
        session.deliver(start, data=loud)
        return session.recorder.get_audio_levels()[0]

    deliver(0.0)
    session.recorder.set_source_muted("mic", True)
    assert deliver(3.0) == deliver(3.1) == 0.0
    session.recorder.set_source_muted("mic", False)
    assert deliver(9.0) == deliver(9.1) == 0.5
    track = session.track()
    fade = session.recorder._get_mute_controller().mic.fade_frames
    assert fade > 1 and len(track) == 9200
    assert not track[BLOCK:3000].any()
    # The edge of the mute fades out in the first block after it, and the unmute fades in.
    assert np.all(np.diff(track[3000:3000 + fade]) < 0) and not track[3000 + fade:9000].any()
    assert np.all(np.diff(track[9000:9000 + fade]) > 0) and np.all(track[9000 + fade:] == 0.5)


@pytest.mark.parametrize("waits", [False, True])
def test_a_failed_writer_ends_the_recording_and_is_not_padded(recording, waits):
    session = recording()
    session.run(0.0, 1.0)
    wait_for(lambda: session.recorder._mic_spool.written_frames == RATE)
    spool = session.recorder._mic_spool
    spool._mark_failed("disk stalled")
    session.deliver(5.0)
    assert session.recorder.is_recording()  # The block waits.
    if waits:  # No other block follows, so the main loop writes this one.
        session.now += 2.0
        session.recorder.check_microphone_data()
    else:
        session.run(5.1, 8.0)
    assert not session.recorder.is_recording() and session.recorder._has_async_recording_error()
    session.recorder.stop_recording()
    assert session.recorder.recording_failure == {
        "code": "RECORDING_THREAD_FAILED", "message": "Microphone capture spool failed: disk stalled"}
    assert spool.written_frames == RATE
    assert (session.folder / "meeting.capture").is_dir()


def test_a_disk_that_is_full_while_silence_is_written_ends_like_any_other_full_disk(recording, monkeypatch):
    session = recording()
    session.run(0.0, 1.0)
    spool = session.recorder._mic_spool
    wait_for(lambda: spool.written_frames == RATE)

    def full(_frames):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(spool, "_write_silence", full)
    session.run(60.0, 63.0)
    wait_for(lambda: spool.fail_reason is not None)
    session.deliver(63.0)
    assert not session.recorder.is_recording()
    session.recorder.stop_recording()
    assert session.recorder.recording_failure["code"] == "RECORDING_THREAD_FAILED"
    assert "No space left on device" in session.recorder.recording_failure["message"]
    assert spool.committed_frames == RATE and (session.folder / "meeting.capture").is_dir()


# --- late callbacks and short gaps ---------------------------------------------------------------

MIC_RATE, MIC_BLOCK = 48000, 4096  # What the recorder asks the device for.
MIC_BLOCK_SECONDS = MIC_BLOCK / MIC_RATE


class Replay:
    """Blocks with made-up arrival times. It checks every silence in the moment it is added.

    ``margin``: so many frames of silence may be too much.
    ``steady_clock``: the sample clock of the microphone does not drift against that of the recorder.
    """

    def __init__(self, *, steady_clock=True, margin=1):
        self.written, self.delivered, self.arrived = [], 0, 0.0
        self.steady_clock, self.margin, self.started = steady_clock, margin, float("inf")
        self.placement = MicrophonePlacement(MIC_RATE, 1, self.write)

    def write(self, pcm, at):
        """Keep the number of the block and its place. The audio of two hours would fill the memory."""
        number = int(np.frombuffer(pcm, dtype="<f4", count=1)[0])
        assert len(pcm) == MIC_BLOCK * 4
        self.written.append((at, number))
        return True

    def arrive(self, at):
        """The next block arrives, but never before an earlier one."""
        self.arrived = max(self.arrived, at)
        before = self.placement.silence_frames
        pcm = np.full(MIC_BLOCK, self.delivered, dtype="<f4").tobytes()
        self.delivered += 1
        # A late first block hides when the recording began. A later one that is on time shows it.
        self.started = min(self.started, self.arrived - self.delivered * MIC_BLOCK_SECONDS)
        assert self.placement.add(pcm, OPENED + self.arrived)
        self.check(before)

    def check(self, silence_before):
        silence = self.placement.silence_frames
        if silence != silence_before and self.steady_clock:
            passed = round((self.arrived - self.started) * MIC_RATE)
            assert silence <= passed - self.delivered * MIC_BLOCK + self.margin

    def gaps(self):
        """The silence before each block that has any, in seconds."""
        ends = [0] + [at + MIC_BLOCK for at, _number in self.written]
        return {index: (at - end) / MIC_RATE
                for index, ((at, _number), end) in enumerate(zip(self.written, ends)) if at != end}

    def end(self):
        """The silence of the whole recording. Every block was written once, whole and in order."""
        before = self.placement.silence_frames
        self.placement.settle()
        self.check(before)
        assert [number for _at, number in self.written] == list(range(self.delivered))
        ends = [0] + [at + MIC_BLOCK for at, _number in self.written]
        gaps = [at - end for (at, _number), end in zip(self.written, ends)]
        assert min(gaps) >= 0 and sum(gaps) == self.placement.silence_frames
        return self.placement.silence_seconds


def lateness(chance, worst=0.08):
    """Normal jitter, now and then one callback that is 20 to 80 ms late, and bursts of up to a second."""
    while True:
        if chance.random() < 0.02:
            for _ in range(chance.randint(2, 12)):
                yield chance.uniform(0.0, worst)
        elif chance.random() < 0.05:
            yield chance.uniform(0.02, 0.08)
        else:
            yield chance.uniform(0.0, 0.005)


@pytest.mark.parametrize("worst", [0.08, 0.2])
@pytest.mark.parametrize("seed", range(20))
def test_half_an_hour_of_late_callbacks_adds_no_silence(seed, worst):
    replay, late = Replay(), lateness(random.Random(seed), worst)
    for index in range(round(1800 / MIC_BLOCK_SECONDS)):
        replay.arrive((index + 1) * MIC_BLOCK_SECONDS + next(late))
    assert replay.end() == 0.0


def drifting(seed, drift, gaps):
    """Two hours of a microphone whose clock is off by ``drift``. ``gaps``: block to lost seconds."""
    replay, chance, lost = Replay(steady_clock=False), random.Random(seed), 0.0
    late = lateness(chance)
    for index in range(round(7200 / MIC_BLOCK_SECONDS)):
        lost += gaps.get(index, 0.0)
        behind = next(late)
        if index % 47 == 46:  # Every four seconds.
            behind = chance.uniform(0.04, 0.08)
        replay.arrive((index + 1) * MIC_BLOCK_SECONDS * (1 + drift) + lost + behind)
    replay.end()
    return replay.gaps()


@pytest.mark.parametrize("drift", [100e-6, -100e-6, 20e-6], ids=["slow", "fast", "a-little-slow"])
@pytest.mark.parametrize("seed", range(3))
def test_the_drift_of_the_sample_clock_is_no_gap(seed, drift):
    """Desktop audio is not corrected for drift either, and both can come from the same clock."""
    assert drifting(seed, drift, {}) == {}


@pytest.mark.parametrize("drift", [100e-6, -100e-6], ids=["slow", "fast"])
@pytest.mark.parametrize("seed", range(3))
def test_a_gap_gets_its_own_length_whatever_the_clock_drifted_before_it(seed, drift):
    gaps = drifting(seed, drift, {40000: 0.07, 60000: 3.0})
    # A late block just before the gap looks like its beginning, so a part may come up to a second early.
    near = {start: [silence for index, silence in gaps.items() if start - 12 <= index <= start]
            for start in (40000, 60000)}
    assert sum(map(len, near.values())) == len(gaps)
    assert [sum(silences) for silences in near.values()] == pytest.approx([0.07, 3.0], abs=0.006)


def test_silence_that_was_not_needed_is_left_out_of_the_next_gap():
    """Every block comes late for ten seconds. That looks like a gap, until they are on time again."""
    replay = Replay()
    for index in range(1000):
        late = 0.05 if 200 <= index < 320 else 0.0
        replay.arrive((index + 1) * MIC_BLOCK_SECONDS + late + (2.0 if index >= 600 else 0.0))
    assert replay.end() == pytest.approx(2.0, abs=0.006)
    assert replay.gaps() == pytest.approx({200: 0.05, 600: 1.95}, abs=0.006)


@pytest.mark.parametrize("late, gap", [
    (lambda chance, second: 0.015 if second % 30 < 15 else 0.0, 1.0),
    (lambda chance, second: chance.uniform(0.02, 0.08) if second % 40 < 15 else 0.0, 3.0),
], ids=["a-little-late", "up-to-80-ms-late"])
def test_a_computer_that_is_busy_on_and_off_does_not_shorten_a_later_gap(late, gap):
    """Only silence that was filled can prove wrong. Callbacks that were late for a while prove nothing."""
    replay, chance = Replay(), random.Random(1)
    for index in range(round(3700 / MIC_BLOCK_SECONDS)):
        second = index * MIC_BLOCK_SECONDS
        behind = late(chance, second) if 60 <= second < 3600 else 0.0
        lost = (gap if second >= 30 else 0.0) + (gap if second >= 3650 else 0.0)
        replay.arrive((index + 1) * MIC_BLOCK_SECONDS + lost + behind)
    replay.end()
    # Each of the two gaps, and nothing that adds up over the hour between them.
    assert [silence for silence in replay.gaps().values() if silence > 0.1] == pytest.approx([gap, gap], abs=0.05)
    assert replay.placement.silence_seconds == pytest.approx(2 * gap, abs=0.05)


def test_a_late_first_block_does_not_shorten_a_gap():
    replay = Replay()
    for index in range(100):
        replay.arrive((index + 1) * MIC_BLOCK_SECONDS + (0.07 if index == 0 else 0.0) + (0.06 if index >= 50 else 0.0))
    assert replay.end() == pytest.approx(0.06, abs=0.003)


@pytest.mark.parametrize("ends_after", range(1, 13))
@pytest.mark.parametrize("then", ["stop", "nothing-more"])
def test_an_end_in_the_middle_of_a_burst_adds_no_silence(ends_after, then):
    """No later block can tell these late ones from a gap."""
    replay, chance = Replay(), random.Random(ends_after)
    for index in range(50):
        replay.arrive((index + 1) * MIC_BLOCK_SECONDS)
    for index in range(50, 50 + ends_after):
        replay.arrive((index + 1) * MIC_BLOCK_SECONDS + chance.uniform(0.11, 0.2))
    if then == "nothing-more":  # The main loop writes them, and the recording goes on.
        assert replay.placement.settle(OPENED + replay.arrived + 2.0) and not replay.placement._waiting
    assert replay.end() == 0.0


@pytest.mark.parametrize("gap", [3.0, 10.0])
@pytest.mark.parametrize("before", [1, 5000])
def test_a_long_gap_just_before_the_end_is_filled_without_confirmation(gap, before):
    replay = Replay()
    for index in range(before + 1):
        replay.arrive((index + 1) * MIC_BLOCK_SECONDS + (gap if index == before else 0.0))
    assert replay.end() == pytest.approx(gap, abs=1e-3)


def test_a_short_gap_that_the_end_left_open_is_filled_with_the_next_one():
    """The main loop wrote the block after it without silence. The clock still knows its place."""
    replay = Replay()
    replay.arrive(MIC_BLOCK_SECONDS)
    replay.arrive(2 * MIC_BLOCK_SECONDS + 0.3)
    replay.placement.settle(OPENED + replay.arrived + 2.0)
    for index in range(2, 40):
        replay.arrive((index + 1) * MIC_BLOCK_SECONDS + 5.0)
    assert replay.end() == pytest.approx(5.0, abs=1e-3)


@pytest.mark.parametrize("seed", range(20))
def test_a_short_gap_between_late_callbacks_is_filled_with_its_length(seed):
    replay, late = Replay(), lateness(random.Random(seed))
    replay.arrive(MIC_BLOCK_SECONDS)
    for index in range(1, 2000):
        gap = 0.06 if index >= 1000 else 0.0
        replay.arrive((index + 1) * MIC_BLOCK_SECONDS + gap + next(late))
    assert replay.end() == pytest.approx(0.06, abs=0.006)


def mix(replay, chance, kinds):
    """Play a random mix: gaps, hold-ups, rushes and blocks that come too fast or too slowly."""
    now = 0.0
    for _ in range(300):
        kind, count, late = chance.choice(kinds), chance.randint(1, 40), 0.0
        if kind == "gap":
            now += chance.choice([0.02, 0.06, 0.3, 5.0, 900.0])
        elif kind == "tick":
            before = replay.placement.silence_frames
            replay.placement.settle(OPENED + now + chance.uniform(0, 3))
            replay.check(before)
        elif kind == "busy":  # Every block of 15 to 60 seconds is late by the same time.
            count, late = round(chance.uniform(15, 60) / MIC_BLOCK_SECONDS), chance.uniform(0.01, 0.08)
        for _ in range(0 if kind in ("gap", "tick") else count):
            now += MIC_BLOCK_SECONDS * {"fast": 0.7, "slow": 1.3, "rush": 0.0}.get(kind, 1.0)
            replay.arrive(now + (chance.uniform(0, 0.4) if kind == "late" else late))
    replay.end()


KINDS = ["steady", "late", "fast", "slow", "gap", "rush", "tick"]


@pytest.mark.parametrize("seed", range(60))
def test_silence_is_never_longer_than_the_time_without_audio(seed):
    mix(Replay(), random.Random(seed), KINDS)


@pytest.mark.parametrize("seed", range(20))
def test_long_busy_stretches_add_hardly_more_silence_than_the_time_without_audio(seed):
    """Known limit: a delay that shrinks in small steps is not noticed, so some silence is too much."""
    mix(Replay(margin=round(0.03 * MIC_RATE)), random.Random(seed), KINDS + ["busy"])


def test_two_short_gaps_close_together_are_both_filled():
    replay = Replay()
    for index in range(60):
        gap = 0.06 * ((index >= 10) + (index >= 13))
        replay.arrive((index + 1) * MIC_BLOCK_SECONDS + gap)
    assert replay.end() == pytest.approx(0.12, abs=1e-3)
    positions = [at for at, _number in replay.written]
    steps = np.diff(positions) - MIC_BLOCK
    assert np.flatnonzero(steps).tolist() == [9, 12]


# --- the finished file ---------------------------------------------------------------------------

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
FILE_RATE, FILE_BLOCK = 48000, 4096


def tone(hz, start, frames):
    return (0.2 * np.sin(2 * np.pi * hz * (np.arange(frames) / FILE_RATE + start))).astype(np.float32)


def play(session, total_blocks, mic_blocks):
    """Desktop audio all the time, and the microphone in the blocks that ``mic_blocks`` accepts."""
    spools = (session.recorder._mic_spool, session.recorder._desktop_spool)
    for index in range(total_blocks):
        # The test plays faster than a disk may write.
        wait_for(lambda: all(spool._queued_bytes < 1024 * 1024 for spool in spools))
        start = index * FILE_BLOCK / FILE_RATE
        session.deliver_desktop(start, tone(1000, start, FILE_BLOCK))
        if mic_blocks(index):
            session.deliver(start, data=tone(440, start, FILE_BLOCK))
        session.recorder.check_microphone_data()


@needs_ffmpeg
@pytest.mark.parametrize("mic_blocks", [
    lambda index: index < 12 or 40 <= index < 60,  # It ends in a second gap.
    lambda index: index < 12 or index == 40,  # Only one block came back, and it waited.
], ids=["ends-in-a-gap", "one-block-came-back"])
def test_a_crash_gives_the_same_file_as_a_stop(recording, tmp_path, mic_blocks):
    session = recording(mode="mic-and-desktop", rate=FILE_RATE, block=FILE_BLOCK)
    play(session, 80, mic_blocks)
    last = max(index for index in range(80) if mic_blocks(index))
    wait_for(lambda: session.committed() == (last + 1) * FILE_BLOCK
             and session.recorder._desktop_spool.committed_frames == 80 * FILE_BLOCK)
    crashed = tmp_path / "crashed"
    # Windows cannot copy a lock that is held, and a crash frees it.
    shutil.copytree(
        tmp_path / "meeting.capture", crashed / "meeting.capture", ignore=shutil.ignore_patterns("*.lock"))
    session.recorder.stop_recording()
    assert session.recorder.recording_failure is None
    stopped = decode(session.recorder.final_output_path)
    recovered = decode(recover_capture(crashed, crashed / "meeting.capture")["audioPath"])
    assert len(stopped) == len(recovered) == pytest.approx((last + 1) * FILE_BLOCK, abs=FILE_RATE // 50)
    np.testing.assert_allclose(stopped, recovered, atol=1e-3)


@needs_ffmpeg
def test_a_long_gap_in_the_middle_changes_neither_the_length_nor_the_place_of_the_sound(recording):
    """A minute with a gap of ten seconds. The microphone is heard until the end of the file."""
    second = FILE_RATE / FILE_BLOCK
    total, gap_from, gap_to = round(60 * second), round(20 * second), round(30 * second)
    session = recording(mode="mic-and-desktop", rate=FILE_RATE, block=FILE_BLOCK)
    play(session, total, lambda index: not gap_from <= index < gap_to)
    session.recorder.stop_recording()
    sound = decode(session.recorder.final_output_path)
    assert len(sound) == pytest.approx(total * FILE_BLOCK, abs=FILE_RATE // 50)
    heard = np.flatnonzero(tone_strength(sound, 440) > 0.02) / 10
    after = heard[heard > 21]
    assert after[0] == pytest.approx(gap_to / second, abs=0.15) and after[-1] >= 59.7
