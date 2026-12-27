"""Where the Windows recorder puts its audio: late callbacks, pauses, sleep and a moved clock.

The callbacks are real and write through real track spools. Only the devices and the clock are
made up. Every frame carries its own number, so a lost, repeated or shifted frame shows up.
"""

from __future__ import annotations

import sys
import threading
from unittest import mock

import numpy as np
import pytest

_fake_pyaudio = mock.MagicMock(paInt16=8, paContinue=0, paComplete=1)
sys.modules.setdefault("pyaudiowpatch", _fake_pyaudio)

import backend.audio.windows_recorder as windows_mod
from backend.audio import track_spool
from backend.audio.capture_manifest import CaptureManifestCoordinator
from backend.audio.capture_spool_runtime import load_track_pcm_array
from backend.audio.track_placement import TrackPlacement

RATE = 1000
BLOCK = 100
OPENED = 5000.0


def numbered(first, end):
    """The frames with these numbers. The number starts again after 16 bits."""
    return np.arange(first, end).astype(np.int16)


class Recorder:
    """A recorder whose devices deliver numbered frames. Frame 1 is played at the opening."""

    def __init__(self, tmp_path, monkeypatch, mode="mic-and-desktop"):
        device = {"name": "fake", "maxInputChannels": 1, "defaultSampleRate": RATE}
        monkeypatch.setattr(windows_mod.pyaudio, "PyAudio", lambda: mock.Mock(
            get_device_count=lambda: 2, get_device_info_by_index=lambda _index: device), raising=False)
        self.now = OPENED
        self.recorder = recorder = windows_mod.AudioRecorder(
            0, 1, str(tmp_path / "meeting.opus"), sample_rate=RATE, preroll_seconds=0, capture_mode=mode)
        recorder.recording_start_time = OPENED
        recorder.capture_clock = lambda: self.now
        # Before slice 3.9 the recorder read the system clock.
        self.slept = 0.0
        monkeypatch.setattr(windows_mod.time, "time", lambda: self.now + self.slept)
        for name in ("mic_first_capture_time", "desktop_first_capture_time",
                     "mic_first_callback_time", "desktop_first_callback_time"):
            setattr(recorder, name, None)
        recorder._open_capture_spools()
        recorder.is_recording = True

    def deliver(self, source, start, *, late=0.0, frames=BLOCK):
        """A block whose first frame was played ``start`` seconds after the opening."""
        first = round(start * RATE) + 1
        self.now = OPENED + start + frames / RATE + late
        data = numbered(first, first + frames).tobytes()
        return getattr(self.recorder, f"_{source}_callback")(data, frames, None, 0)[1]

    def run(self, source, start, end, late=lambda _index: 0.0):
        for index in range(round((end - start) * RATE / BLOCK)):
            self.deliver(source, start + index * BLOCK / RATE, late=late(index))

    def tracks(self):
        self.recorder.is_recording = False
        self.recorder._close_capture_spools_for_mix()
        manifest = self.recorder._capture_manifest
        found = {}
        for name in manifest.to_dict()["tracks"]:
            track = manifest.get_track(name)
            found[name] = load_track_pcm_array(
                manifest.session_dir, track["segments"], dtype="<i2", channels=1).reshape(-1)
        self.recorder._release_capture_spools()
        return found


@pytest.fixture
def recording(tmp_path, monkeypatch):
    made = []

    def make(**options):
        made.append(Recorder(tmp_path, monkeypatch, **options))
        return made[-1]

    yield make
    for item in made:
        item.recorder._release_capture_spools()


def played(start, end):
    """What a track that lost and moved nothing holds between two moments."""
    return numbered(round(start * RATE) + 1, round(end * RATE) + 1)


@pytest.mark.parametrize("source", ["mic", "desktop"])
@pytest.mark.parametrize("late", [
    lambda index: 0.03 * (index % 3),
    # A busy process holds one callback back. The blocks behind it arrive together.
    lambda index: {40: 0.25, 41: 0.16, 42: 0.07}.get(index, 0.0),
    lambda index: {0: 0.12, 1: 0.03}.get(index, 0.0),
], ids=["jitter", "held-up", "late-start"])
def test_late_callbacks_lose_nothing_and_shift_nothing(recording, source, late):
    recorder = recording()
    recorder.run(source, 0.0, 8.0, late)
    recorder.run("desktop" if source == "mic" else "mic", 0.0, 8.0)
    tracks = recorder.tracks()
    np.testing.assert_array_equal(tracks[source], played(0, 8))


@pytest.mark.parametrize("pause", [0.4, 12.0, 700.0])
def test_audio_after_a_pause_is_at_its_place(recording, pause):
    """700 seconds is longer than the limit for one gap in a track of the other platforms."""
    recorder = recording(mode="desktop-only")
    recorder.run("desktop", 0.0, 1.0)
    begin = 1.0 + pause
    recorder.run("desktop", begin, begin + 1.0, lambda index: 0.09 if index == 0 else 0.0)
    track = recorder.tracks()["desktop"]
    np.testing.assert_array_equal(track[:RATE], played(0, 1))
    assert not track[RATE:round(begin * RATE)].any()
    np.testing.assert_array_equal(track[round(begin * RATE):], played(begin, begin + 1))


def test_short_sounds_between_pauses_are_all_kept_in_place(recording):
    recorder = recording(mode="desktop-only")
    for start in (0.5, 3.0, 9.0):
        recorder.deliver("desktop", start)
    track = recorder.tracks()["desktop"]
    expected = np.zeros(9100, dtype=np.int16)
    for start in (500, 3000, 9000):
        expected[start:start + BLOCK] = numbered(start + 1, start + BLOCK + 1)
    np.testing.assert_array_equal(track, expected)


def test_a_block_that_waits_for_the_next_one_reaches_the_disk(recording):
    """A crash in a long silence must not cost the last sound before it."""
    recorder = recording(mode="desktop-only")
    recorder.deliver("desktop", 2.0)
    spool = recorder.recorder._desktop_spool
    recorder.recorder._settle_placements(recorder.now + 0.5)
    assert not recorder.recorder._desktop_spool_accepted_any
    recorder.recorder._settle_placements(recorder.now + 1.5)
    assert recorder.recorder._desktop_spool_accepted_any
    assert spool.close().committed_frames == 2100


def test_both_tracks_start_at_the_opening(recording):
    """What a block holds from before the opening is the countdown, and the rest is not cut."""
    recorder = recording()
    recorder.run("desktop", -0.07, 1.93)
    recorder.run("mic", -0.02, 1.98)
    tracks = recorder.tracks()
    np.testing.assert_array_equal(tracks["desktop"], played(0, 1.93))
    np.testing.assert_array_equal(tracks["mic"], played(0, 1.98))


@pytest.mark.parametrize("source", ["mic", "desktop"])
def test_a_late_block_from_the_countdown_does_not_shift_the_track(recording, source):
    """The first block ended before the opening and arrived after it. The next one is on time."""
    recorder = recording()
    recorder.deliver(source, -0.14, late=0.045)
    recorder.run(source, -0.04, 4.96)
    recorder.run("desktop" if source == "mic" else "mic", 0.0, 4.9)
    np.testing.assert_array_equal(recorder.tracks()[source], played(0, 4.96))


def test_the_watchdog_waits_for_the_next_block_of_a_slow_device(recording):
    """At 8,000 Hz a full block is two seconds long."""
    recorder = recording(mode="desktop-only")
    recorder.deliver("desktop", 0.0, frames=2048, late=0.3)
    recorder.recorder._settle_placements(OPENED + 3.5)
    recorder.deliver("desktop", 2.048, frames=2048)
    np.testing.assert_array_equal(recorder.tracks()["desktop"], played(0, 4.096))


def test_the_watchdog_and_a_callback_never_mix_up_the_blocks():
    written, stop = [], threading.Event()
    placement = TrackPlacement(RATE, 1, lambda pcm, position: written.append((position, pcm)) or True)

    def settle():
        while not stop.is_set():
            placement.settle()

    thread = threading.Thread(target=settle)
    thread.start()
    try:
        for index in range(20000):
            start = index * BLOCK / RATE + (index // 50)  # A pause of a second after every 50 blocks.
            placement.add(numbered(index, index + 1).tobytes() * BLOCK, OPENED + start + BLOCK / RATE, OPENED)
    finally:
        stop.set()
        thread.join()
    placement.settle()
    assert [np.frombuffer(pcm, dtype=np.int16)[0] for _position, pcm in written] == list(range(20000))
    positions = [position for position, _pcm in written]
    assert all(after - before >= BLOCK for before, after in zip(positions, positions[1:]))


def test_a_microphone_that_starts_late_keeps_the_desktop_audio_before_it(recording):
    recorder = recording()
    recorder.run("desktop", 0.0, 40.0)
    recorder.run("mic", 38.0, 40.0)
    tracks = recorder.tracks()
    np.testing.assert_array_equal(tracks["desktop"], played(0, 40))
    assert not tracks["mic"][:38 * RATE].any()
    np.testing.assert_array_equal(tracks["mic"][38 * RATE:], played(38, 40))


def test_a_microphone_that_never_delivers_neither_ends_the_recording_nor_costs_desktop_audio(recording):
    recorder = recording()
    for index in range(1200):  # Two minutes, longer than desktop audio used to wait in memory.
        assert recorder.deliver("desktop", index * BLOCK / RATE) == windows_mod.pyaudio.paContinue
    assert recorder.recorder.is_recording and recorder.recorder.get_async_capture_error() is None
    assert len(recorder.recorder._desktop_placement._waiting) <= 1
    track = recorder.tracks()["desktop"]
    np.testing.assert_array_equal(track, played(0, 120))


def test_both_sources_pause_alike_when_the_microphone_stalls_and_comes_back(recording):
    recorder = recording()
    recorder.run("mic", 0.0, 2.0)
    recorder.run("mic", 5.0, 7.0)
    recorder.run("desktop", 0.0, 7.0)
    tracks = recorder.tracks()
    assert not tracks["mic"][2 * RATE:5 * RATE].any()
    np.testing.assert_array_equal(tracks["mic"][5 * RATE:], played(5, 7))
    np.testing.assert_array_equal(tracks["desktop"], played(0, 7))


def test_sleep_does_not_move_one_track_against_the_other(recording):
    """The clock of the recorder stops with the computer, the system clock does not."""
    recorder = recording()
    recorder.run("mic", 0.0, 4.0)
    recorder.run("desktop", 0.0, 4.0)
    recorder.slept = 3600.0
    recorder.run("mic", 4.1, 6.1)
    recorder.run("desktop", 6.0, 8.0)
    tracks = recorder.tracks()
    np.testing.assert_array_equal(tracks["mic"][4100:], played(4.1, 6.1))
    np.testing.assert_array_equal(tracks["desktop"][6000:], played(6, 8))


@pytest.mark.parametrize("speed", [0.98, 1.02], ids=["slow", "fast"])
def test_a_sound_card_with_its_own_speed_never_costs_audio(recording, speed):
    """A real one is a hundred times better. Without a pause, silence only comes in half seconds."""
    recorder = recording(mode="desktop-only")
    for index in range(600):
        recorder.now = OPENED + (index + 1) * BLOCK / RATE / speed
        recorder.recorder._desktop_callback(
            numbered(index * BLOCK + 1, (index + 1) * BLOCK + 1).tobytes(), BLOCK, None, 0)
    track = recorder.tracks()["desktop"]
    sound = track[track != 0]
    assert 600 * BLOCK - len(sound) <= 4  # By its clock, the first block starts before the opening.
    np.testing.assert_array_equal(sound, numbered(600 * BLOCK + 1 - len(sound), 600 * BLOCK + 1))
    behind = 60 / speed - len(track) / RATE
    assert behind == pytest.approx(0, abs=0.51) if speed < 1 else len(track) == len(sound)


def test_the_microphone_warning_counts_from_the_opening(recording):
    recorder = recording()
    recorder.recorder._hold = mock.Mock(held=True)
    assert recorder.recorder._mic_heard_since() is None
    recorder.recorder._hold = mock.Mock(held=False)
    assert recorder.recorder._mic_heard_since() == OPENED
    recorder.recorder.last_mic_callback_time = OPENED - 3
    assert recorder.recorder._mic_heard_since() == OPENED
    recorder.recorder.last_mic_callback_time = OPENED + 8
    assert recorder.recorder._mic_heard_since() == OPENED + 8


def test_the_windows_clock_goes_on_steadily_and_ignores_the_system_clock(monkeypatch):
    clock = windows_mod.AudioRecorder.capture_clock
    monkeypatch.setattr(windows_mod.time, "time", lambda: 0.0)
    before = clock()
    threading.Event().wait(0.1)
    assert 0.09 <= clock() - before < 2


# --- the spool below it ---------------------------------------------------------------------------


def make_spool(tmp_path, **options):
    coordinator = CaptureManifestCoordinator.create(
        tmp_path / "recording.opus", started_at_ns=1, started_at_iso="2026-07-13T20:00:00.000Z")
    coordinator.add_track("desktop", sample_rate=4, channels=2, dtype="<i2")
    return coordinator, track_spool.TrackSpool(
        coordinator, coordinator.session_dir, "desktop", sample_rate=4, channels=2, dtype="<i2", **options)


def test_a_gap_before_a_position_becomes_silence(tmp_path):
    coordinator, spool = make_spool(tmp_path)
    try:
        assert spool.append(np.full(4, 1, dtype=np.int16).tobytes(), frame_position=0)
        assert spool.append(np.full(4, 2, dtype=np.int16).tobytes(), frame_position=4)
        assert spool.close(final_frame_count=8).committed_frames == 8
        placed = load_track_pcm_array(
            coordinator.session_dir, coordinator.get_track("desktop")["segments"], dtype="<i2", channels=2)
        assert placed.reshape(-1).tolist() == [1] * 4 + [0] * 4 + [2] * 4 + [0] * 4
    finally:
        coordinator.close()


def test_writing_a_long_silence_is_not_a_stall(tmp_path, monkeypatch):
    """Audio that arrives while hours of silence are written must still be taken."""
    now, writing, go_on = [0.0], threading.Event(), threading.Event()
    monkeypatch.setattr(track_spool, "MAX_SILENCE_CHUNK_BYTES", 40)
    coordinator, spool = make_spool(
        tmp_path, max_silence_gap_s=None, stall_timeout_s=30, clock=lambda: now[0])
    write = spool._write_bytes

    def slow_write(payload):
        now[0] += 20
        write(payload)
        if now[0] >= 60:
            writing.set()
            assert go_on.wait(10)

    spool._write_bytes = slow_write
    pcm = np.full(4, 7, dtype=np.int16).tobytes()
    try:
        assert spool.append(pcm, frame_position=20)
        assert writing.wait(10)
        assert spool.append(pcm, frame_position=22)
        go_on.set()
        assert spool.close().committed_frames == 24 and spool.fail_reason is None
    finally:
        go_on.set()
        coordinator.close()


@pytest.mark.parametrize("stop_meanwhile", [False, True])
def test_sound_behind_a_long_silence_waits_for_the_disk(tmp_path, monkeypatch, stop_meanwhile):
    """A slow disk needs a while for hours of silence, and the recording can be stopped meanwhile."""
    writing, go_on = threading.Event(), threading.Event()
    monkeypatch.setattr(track_spool, "MAX_SILENCE_CHUNK_BYTES", 40)
    warned = []
    coordinator, spool = make_spool(
        tmp_path, max_silence_gap_s=None, max_queue_bytes=64, close_join_timeout_s=0.5,
        on_soft_warning=lambda **details: warned.append(details))
    write = spool._write_bytes

    def slow_write(payload):
        write(payload)
        writing.set()
        go_on.wait(10) if not stop_meanwhile else threading.Event().wait(0.2)

    spool._write_bytes = slow_write
    pcm = np.full(4, 7, dtype=np.int16).tobytes()
    try:
        assert spool.append(pcm, frame_position=40)
        assert writing.wait(10)
        for index in range(1, 11):  # More than the queue holds otherwise.
            assert spool.append(pcm, frame_position=40 + index * 2)
        go_on.set()
        assert spool.close().committed_frames == 62 and spool.fail_reason is None
        assert not warned
    finally:
        go_on.set()
        coordinator.close()


def test_writing_a_long_backlog_is_not_a_stall(tmp_path, monkeypatch):
    """Each part takes a slow disk a while, but every one of them is written."""
    now, writing, go_on = [0.0], threading.Event(), threading.Event()
    coordinator, spool = make_spool(tmp_path, stall_timeout_s=30, clock=lambda: now[0])
    pcm = np.full(4, 7, dtype=np.int16).tobytes()
    pause = spool._test_block_writer = threading.Event()
    ensure_open = spool._ensure_segment_open
    parts = []

    def slow_disk():
        now[0] += 20
        parts.append(1)
        if len(parts) == 4:
            writing.set()
            assert go_on.wait(10)
        ensure_open()

    spool._ensure_segment_open = slow_disk
    try:
        for _ in range(6):
            assert spool.append(pcm)
        pause.set()
        assert writing.wait(10)
        assert spool.append(pcm)
        go_on.set()
        assert spool.close().committed_frames == 14 and spool.fail_reason is None
    finally:
        go_on.set()
        coordinator.close()


def test_a_discard_does_not_wait_for_all_the_silence(tmp_path, monkeypatch):
    writing, go_on = threading.Event(), threading.Event()
    monkeypatch.setattr(track_spool, "MAX_SILENCE_CHUNK_BYTES", 8)
    coordinator, spool = make_spool(tmp_path, max_silence_gap_s=None, close_join_timeout_s=0.3)
    write = spool._write_bytes

    def slow_write(payload):
        write(payload)
        writing.set()
        go_on.wait(0.1)

    spool._write_bytes = slow_write
    try:
        assert spool.append(np.full(4, 7, dtype=np.int16).tobytes(), frame_position=100)
        assert writing.wait(10)
        assert spool.close(discard=True).written_frames < 50
    finally:
        go_on.set()
        spool._worker.join(10)
        coordinator.close()


def test_after_a_long_silence_the_queue_has_its_normal_limit_again(tmp_path):
    pause = threading.Event()
    pause.set()
    coordinator, spool = make_spool(
        tmp_path, max_silence_gap_s=None, max_queue_bytes=64, pause_writer=pause, idle_poll_timeout_s=0.01)
    pcm = np.full(16, 7, dtype=np.int16).tobytes()
    try:
        assert spool.append(pcm, frame_position=40)
        for _ in range(500):
            if spool.committed_frames == 48:
                break
            threading.Event().wait(0.01)
        pause.clear()
        threading.Event().wait(0.1)
        assert spool.append(pcm) and spool.append(pcm)
        assert not spool.append(pcm) and spool.fail_reason == "hard queue cap exceeded"
    finally:
        pause.set()
        spool.close()
        coordinator.close()


@pytest.mark.parametrize("source", ["mic", "desktop"])
def test_the_time_limit_of_a_disk_that_stands_still_does_not_count_sleep(tmp_path, monkeypatch, source):
    """The disk may stand still for 30 seconds by the clock that stops while the computer sleeps."""
    awake = [100.0]
    monkeypatch.setattr(windows_mod, "awake_seconds", lambda: awake[0])
    recorder = Recorder(tmp_path, monkeypatch).recorder
    spool = getattr(recorder, f"_{source}_spool")
    hold = spool._test_block_writer = threading.Event()
    pcm = numbered(0, BLOCK).tobytes()
    try:
        assert spool.append(pcm)
        awake[0] += 29
        assert spool.append(pcm)
        awake[0] += 2
        assert not spool.append(pcm) and spool.fail_reason == "sustained no-progress"
    finally:
        hold.set()
        recorder._close_spool_handles_for_discard()
        recorder._capture_manifest.close()
