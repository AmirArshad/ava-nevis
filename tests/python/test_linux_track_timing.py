"""Where the Linux recorder puts its audio: a source that stalls, a held-up reader, stop and discard.

The capture loops, the spools and the manifest are real. The device hands over its audio as
SoundCard 0.4.6 does: ``record(n)`` joins the chunks of the sound server, blocks until it has ``n``
frames and keeps the rest for the next call. Time is made up: each capture thread has a clock of its
own, which its device moves. Every frame holds its own number, so a lost, repeated or shifted frame
shows up.
"""

from __future__ import annotations

import json
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

import backend.audio.linux_recorder as linux_mod
from backend.audio.capture_hold import NOT_HELD, CaptureHold
from backend.audio.capture_recovery import recover_capture
from capture_reference import load_track_pcm_array
from backend.audio.track_spool import TrackSpool
from test_linux_recorder import (
    MIC_ID, MIC_NAME, MONITOR_ID, MONITOR_NAME, FakePulse, _patch_finalize_io, _stdout_payloads, _wait_until,
)

RATE = 48000
BLOCK = 1024  # LINUX_CHUNK_SIZE
OPENED = 5000.0
SOURCES = {"mic": MIC_NAME, "desktop": MONITOR_NAME}
ONE_SOURCE = pytest.mark.parametrize("source", list(SOURCES))


def seconds(blocks):
    return blocks * BLOCK / RATE


def plays(*parts, chunk=BLOCK):
    """The chunks of a device that plays these parts, given in blocks: (when it arrives, first frame, frames)."""
    chunks = []
    for start, end in parts:
        for first in range(start * BLOCK, end * BLOCK, chunk):
            count = min(chunk, end * BLOCK - first)
            chunks.append((OPENED + (first + count) / RATE, first, count))
    return chunks


def numbered(first, count):
    return np.arange(first + 1, first + count + 1, dtype=np.float32)


def expected(*parts):
    """What a track holds when each part is at its place and silence is between them."""
    frames = np.zeros(parts[-1][1] * BLOCK, dtype=np.float32)
    for start, end in parts:
        frames[start * BLOCK:end * BLOCK] = numbered(start * BLOCK, (end - start) * BLOCK)
    return frames


class Clock:
    """``capture_clock``. A capture thread sees its own time, everything else sees ``main``."""

    def __init__(self):
        self.main = OPENED
        self.threads = {}

    def __call__(self):
        return self.threads.get(threading.current_thread().name, self.main)

    def advance(self, to):
        name = threading.current_thread().name
        self.threads[name] = max(self.threads.get(name, OPENED), to)


class Device:
    """One source. ``late_inside`` holds the reader up in the numbered ``record()`` calls, ``late_after``
    after them. When its chunks are over it blocks: until the recorder stops, or with ``stuck`` for good."""

    def __init__(self, name, chunks, *, late_inside=None, late_after=None, stuck=False, on_record=None, level=None):
        self.id = self.name = name
        self.channels = 1
        self.chunks = list(chunks)
        self.late_inside, self.late_after = late_inside or {}, late_after or {}
        self.stuck, self.on_record, self.level = stuck, on_record, level
        self.over = threading.Event()
        self.records = 0
        self.pending = np.zeros(0, dtype=np.float32)

    def recorder(self, samplerate, channels, blocksize):
        assert (samplerate, channels, blocksize) == (RATE, 1, BLOCK)
        return self

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def record(self, numframes):
        self.session.ready.wait(5)
        while len(self.pending) < numframes:
            if not self.chunks:
                self.over.set()
                while self.stuck or self.session.recorder._get_running():
                    time.sleep(0.002)
                return np.zeros((numframes, 1), dtype=np.float32)
            arrives, first, count = self.chunks.pop(0)
            self.session.clock.advance(arrives)
            chunk = numbered(first, count) if self.level is None else np.full(count, self.level, np.float32)
            self.pending = np.concatenate([self.pending, chunk])
        block, self.pending = np.split(self.pending, [numframes])
        self.session.clock.advance(self.session.clock() + self.late_inside.get(self.records, 0.0))
        if self.on_record is not None:
            self.on_record(self.session, self.records)
        self.records += 1
        return np.reshape(block, [-1, 1])


class Session:
    """A real recorder with one or two of these devices. ``tracks`` is what stop hands to the finalizer."""

    def __init__(self, tmp_path, monkeypatch, *devices, hold=NOT_HELD, finalize=False):
        self.clock, self.devices, self.tracks, self.manifest = Clock(), devices, {}, None
        self.ready = threading.Event()
        names = [device.name for device in devices]
        modes = {(MIC_NAME,): "mic-only", (MONITOR_NAME,): "desktop-only"}
        self.pulse = FakePulse([MIC_NAME, MONITOR_NAME])
        self.recorder = recorder = linux_mod.LinuxAudioRecorder(
            MIC_ID, MONITOR_ID, str(tmp_path / "meeting.wav"), preroll_seconds=0, hold=hold,
            capture_mode=modes.get(tuple(names), "mic-and-desktop"), pulse_factory=lambda: self.pulse,
            soundcard_module=SimpleNamespace(all_microphones=lambda include_loopback=False: devices))
        recorder.capture_clock = self.clock
        for device in devices:
            device.session = self
        handle = linux_mod._normalize_capture_frames

        def handled_late(chunk, channels):
            name = {"linux-mic": MIC_NAME, "linux-desktop": MONITOR_NAME}[threading.current_thread().name]
            device = next(item for item in devices if item.name == name)
            self.clock.advance(self.clock() + device.late_after.get(device.records - 1, 0.0))
            return handle(chunk, channels)

        monkeypatch.setattr(linux_mod, "_normalize_capture_frames", handled_late)
        if not finalize:
            monkeypatch.setattr(linux_mod, "finalize_capture", self._keep_tracks)
        assert recorder.start_recording() is True
        self.ready.set()

    def _keep_tracks(self, manifest_path, output_path, *, coordinator, **_kwargs):
        self.manifest = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
        for name, track in self.manifest["tracks"].items():
            self.tracks[name] = load_track_pcm_array(
                Path(manifest_path).parent, track["segments"], dtype="<f4", channels=1)
            assert len(self.tracks[name]) == track["committedFrames"]
        coordinator.close()
        return SimpleNamespace(final_path=str(output_path), duration=0.0)

    def main_loop(self, now):
        """One round of the recorder's main loop at this time. A device can call it from its thread."""
        self.clock.main = now
        thread = threading.Thread(target=self.recorder.check_microphone_data)
        thread.start()
        thread.join(5)

    def play(self):
        """Wait until the recorder has taken everything and asks for more."""
        for device in self.devices:
            assert device.over.wait(20), "the capture loop ended early"

    def stop(self):
        self.play()
        self.recorder.stop_recording()
        return self.tracks


def record(tmp_path, monkeypatch, source, chunks, **options):
    session = Session(tmp_path, monkeypatch, Device(SOURCES[source], chunks, **options))
    return session.stop()[source]


# --- a source that stalls ----------------------------------------------------------------------


@ONE_SOURCE
@pytest.mark.parametrize("gap", [10, 500, 14000], ids=["0.2s", "11s", "5min"])
def test_a_source_that_comes_back_keeps_its_place(tmp_path, monkeypatch, source, gap):
    parts = (0, 100), (100 + gap, 200 + gap)
    track = record(tmp_path, monkeypatch, source, plays(*parts))
    np.testing.assert_array_equal(track, expected(*parts))


def test_both_tracks_stay_in_step_and_the_alignment_stays_as_it_was(tmp_path, monkeypatch):
    """The desktop starts 8 blocks after the microphone. Each has a gap of its own."""
    mic, desktop = [(0, 100), (300, 500)], [(8, 200), (260, 500)]
    session = Session(tmp_path, monkeypatch, Device(MIC_NAME, plays(*mic)), Device(MONITOR_NAME, plays(*desktop)))
    tracks = session.stop()
    np.testing.assert_array_equal(tracks["mic"], expected(*mic))
    np.testing.assert_array_equal(tracks["desktop"], expected(*desktop)[8 * BLOCK:])
    assert session.manifest["alignment"] == {
        "desktopTrimFrames": 0, "desktopLeadingPadFrames": 8 * BLOCK, "micLeadingPadFrames": 0}


@ONE_SOURCE
def test_every_one_of_several_gaps_is_filled(tmp_path, monkeypatch, source):
    parts = (0, 50), (150, 162), (250, 270), (400, 420), (450, 500)
    track = record(tmp_path, monkeypatch, source, plays(*parts))
    np.testing.assert_array_equal(track, expected(*parts))


@ONE_SOURCE
@pytest.mark.parametrize("chunk", [441, 700, 2048, 8192])
def test_the_chunks_of_the_sound_server_need_not_fit_the_blocks(tmp_path, monkeypatch, source, chunk):
    """The start of a track is known to a chunk, today as before. The manifest holds the same moment.

    The block across the gap holds the last frames before it as well, so those move to its end.
    """
    parts = (0, 96), (496, 592)
    chunks = plays(*parts, chunk=chunk)
    track = record(tmp_path, monkeypatch, source, chunks)
    np.testing.assert_array_equal(
        track[track > 0], np.concatenate([numbered(0, 96 * BLOCK), numbered(496 * BLOCK, 96 * BLOCK)])[:np.count_nonzero(track)])
    assert np.count_nonzero(track) > (2 * 96 - 1) * BLOCK
    first_arrival = next(arrives for arrives, first, count in chunks if first + count >= BLOCK)
    start = round((first_arrival - OPENED) * RATE) - BLOCK
    np.testing.assert_array_equal(track[:95 * BLOCK], numbered(0, 95 * BLOCK))
    after_gap = np.flatnonzero(track > 496 * BLOCK)
    places = start + after_gap - (track[after_gap] - 1)
    assert np.all(places == places[0]) and abs(places[0]) < BLOCK


@ONE_SOURCE
def test_uneven_arrival_adds_no_silence(tmp_path, monkeypatch, source):
    late = np.random.default_rng(1).uniform(0, 0.08, 2000)
    chunks = [(arrives + late[index], first, count)
              for index, (arrives, first, count) in enumerate(plays((0, 2000)))]
    np.testing.assert_array_equal(record(tmp_path, monkeypatch, source, chunks), expected((0, 2000)))


@ONE_SOURCE
def test_a_slow_device_clock_is_made_up_for_in_steps(tmp_path, monkeypatch, source):
    """Two per cent slow: half a second of silence after 25 seconds, never more than the clock says."""
    chunks = [(OPENED + (arrives - OPENED) * 1.02, first, count) for arrives, first, count in plays((0, 1400))]
    track = record(tmp_path, monkeypatch, source, chunks)
    np.testing.assert_array_equal(track[track > 0], expected((0, 1400)))
    assert 0.4 < (len(track) - 1400 * BLOCK) / RATE <= seconds(1400) * 0.02 + 0.001


# --- a reader that was held up: the sound server kept the audio --------------------------------


@ONE_SOURCE
@pytest.mark.parametrize("where", ["late_inside", "late_after"])
@pytest.mark.parametrize("held_up", [0.15, 1.0, 5.0, 20.0])
def test_audio_that_the_sound_server_kept_gets_no_silence(tmp_path, monkeypatch, source, where, held_up):
    parts = (0, 1200),
    track = record(tmp_path, monkeypatch, source, plays(*parts), **{where: {100: held_up}})
    np.testing.assert_array_equal(track, expected(*parts))


@ONE_SOURCE
@pytest.mark.parametrize("where", ["late_inside", "late_after"])
def test_a_reader_that_is_interrupted_while_it_catches_up_adds_no_silence(tmp_path, monkeypatch, source, where):
    """A busy computer: 3 seconds late, and 15 ms more at every tenth of the waiting blocks."""
    late = {100: 3.0, **{index: 0.015 for index in range(110, 300, 10)}}
    track = record(tmp_path, monkeypatch, source, plays((0, 600)), **{where: late})
    np.testing.assert_array_equal(track, expected((0, 600)))


@ONE_SOURCE
def test_a_reader_that_is_too_slow_for_a_while_adds_no_silence(tmp_path, monkeypatch, source):
    """Each of 60 blocks takes 90 ms to handle, so it falls 4 seconds behind without one late block."""
    track = record(tmp_path, monkeypatch, source, plays((0, 600)),
                   late_after={index: 0.09 for index in range(100, 160)})
    np.testing.assert_array_equal(track, expected((0, 600)))


@ONE_SOURCE
def test_a_gap_beside_a_hold_up_is_filled_with_its_own_length_only(tmp_path, monkeypatch, source):
    """The reader sleeps from block 100 for 6 seconds. The source is silent from block 150 to 250."""
    parts = (0, 150), (250, 700)
    track = record(tmp_path, monkeypatch, source, plays(*parts), late_inside={100: 6.0})
    np.testing.assert_array_equal(track[track > 0], np.concatenate(
        [numbered(0, 150 * BLOCK), numbered(250 * BLOCK, 450 * BLOCK)]))
    assert len(track) == 700 * BLOCK
    np.testing.assert_array_equal(track[-200 * BLOCK:], numbered(500 * BLOCK, 200 * BLOCK))


@ONE_SOURCE
def test_a_second_hold_up_before_the_first_is_over_adds_no_silence(tmp_path, monkeypatch, source):
    """The long call in the middle of the kept audio looks as if the source had been waited for."""
    track = record(tmp_path, monkeypatch, source, plays((0, 900)), late_inside={100: 5.0, 150: 2.0, 180: 1.0})
    np.testing.assert_array_equal(track, expected((0, 900)))


@ONE_SOURCE
def test_the_main_loop_does_not_take_a_hold_up_of_the_process_for_a_silent_source(tmp_path, monkeypatch, source):
    """The process stops twice, and the main loop is the first to go on after the second time."""
    def stopped_again(session, index):
        if index == 110:
            session.main_loop(session.clock())

    track = record(tmp_path, monkeypatch, source, plays((0, 900)), on_record=stopped_again,
                   late_inside={100: 5.0, 110: 3.0})
    np.testing.assert_array_equal(track, expected((0, 900)))


@ONE_SOURCE
@pytest.mark.parametrize("late_inside", [
    # A gap of 6 seconds ends at block 100, and two hold-ups follow within half a second.
    {122: 4.0, 131: 4.0},
    # Many short interruptions add up to the time that the kept audio takes to be heard.
    {100: 9.0, **{index: 0.2 for index in range(110, 200, 10)}},
    {100: 9.0, **{index: 0.026 for index in range(110, 200)}},
], ids=["two hold-ups after a gap", "long interruptions", "short interruptions"])
def test_kept_audio_is_never_taken_for_a_longer_gap(tmp_path, monkeypatch, source, late_inside):
    """Found by simulation: earlier rules for this put the source late by up to 13 seconds."""
    parts = (0, 100), (381, 1900)
    track = record(tmp_path, monkeypatch, source, plays(*parts), late_inside=late_inside)
    sound = np.flatnonzero(track)
    np.testing.assert_array_equal(track[sound], np.concatenate(
        [numbered(0, 100 * BLOCK), numbered(381 * BLOCK, 1519 * BLOCK)]))
    assert np.all(sound <= track[sound] - 1), "some audio is late"
    np.testing.assert_array_equal(track[-900 * BLOCK:], numbered(1000 * BLOCK, 900 * BLOCK))


@ONE_SOURCE
def test_a_short_gap_inside_kept_audio_is_filled_too(tmp_path, monkeypatch, source):
    """The reader is held up for 5 seconds. Meanwhile the source is silent for 0.3 seconds."""
    parts = (0, 200), (214, 700)
    track = record(tmp_path, monkeypatch, source, plays(*parts), late_inside={100: 5.0})
    np.testing.assert_array_equal(track[-300 * BLOCK:], numbered(400 * BLOCK, 300 * BLOCK))
    assert len(track) == 700 * BLOCK


@ONE_SOURCE
def test_a_stop_while_kept_audio_is_read_adds_no_silence(tmp_path, monkeypatch, source):
    def stop(session, index):
        if index == 130:
            session.recorder._set_running(False)
            session.devices[0].over.set()

    session = Session(tmp_path, monkeypatch, Device(
        SOURCES[source], plays((0, 600)), late_inside={100: 5.0}, on_record=stop))
    session.play()
    session.recorder._desktop_runtime_warning_sent = True
    session.recorder._set_running(True)  # stop_recording clears it again.
    np.testing.assert_array_equal(session.stop()[source], expected((0, 130)))


@ONE_SOURCE
def test_a_source_with_one_short_gap_after_another_is_never_late_and_right_once_it_plays_on(tmp_path, monkeypatch, source):
    """Every block comes alone, 0.15 seconds after the one before. A reader that is interrupted in every
    call sees the same, so the silence waits until the source plays for half a second."""
    parts = [(index * 8, index * 8 + 1) for index in range(300)] + [(2400, 2500)]
    track = record(tmp_path, monkeypatch, source, plays(*parts))
    sound = np.flatnonzero(track)
    np.testing.assert_array_equal(track[sound], np.concatenate(
        [numbered(start * BLOCK, (end - start) * BLOCK) for start, end in parts]))
    assert np.all(sound <= track[sound] - 1), "some audio is late"
    np.testing.assert_array_equal(track[2400 * BLOCK:], numbered(2400 * BLOCK, 100 * BLOCK))


# --- stop, discard and loss --------------------------------------------------------------------


def _wait_briefly_for_the_reader(session, monkeypatch, source):
    """Stop gives a capture thread 2 seconds to end. A stuck one never does, so the test waits less."""
    thread = getattr(session.recorder, f"{source}_thread")
    monkeypatch.setattr(thread, "join", lambda timeout=None: threading.Thread.join(thread, 0.05))


@ONE_SOURCE
@pytest.mark.parametrize("stuck", [False, True], ids=["device goes on", "device stalls again"])
def test_a_stop_right_after_a_gap_writes_what_waits(tmp_path, monkeypatch, source, stuck):
    parts = (0, 100), (400, 412)
    device = Device(SOURCES[source], plays(*parts), stuck=stuck)
    session = Session(tmp_path, monkeypatch, device)
    session.play()
    if stuck:
        _wait_briefly_for_the_reader(session, monkeypatch, source)
    track = session.stop()[source]
    device.stuck = False  # Lets the capture thread end.
    np.testing.assert_array_equal(track, expected(*parts))


@ONE_SOURCE
def test_a_few_blocks_between_a_gap_and_the_stop_are_kept_but_show_no_gap(tmp_path, monkeypatch, source):
    track = record(tmp_path, monkeypatch, source, plays((0, 100), (400, 403)))
    np.testing.assert_array_equal(
        track, np.concatenate([numbered(0, 100 * BLOCK), numbered(400 * BLOCK, 3 * BLOCK)]))


@ONE_SOURCE
def test_a_gap_that_never_ends_adds_nothing(tmp_path, monkeypatch, source):
    device = Device(SOURCES[source], plays((0, 100)), stuck=True)
    session = Session(tmp_path, monkeypatch, device)
    session.play()
    session.main_loop(OPENED + 3600)
    _wait_briefly_for_the_reader(session, monkeypatch, source)
    track = session.stop()[source]
    device.stuck = False  # Lets the capture thread end.
    np.testing.assert_array_equal(track, expected((0, 100)))


@ONE_SOURCE
def test_audio_after_a_gap_does_not_wait_in_memory_for_long(tmp_path, monkeypatch, source):
    """The source stalls again after 12 blocks. The main loop gets them to disk. They follow the audio
    before them, because a capture thread that is held up looks the same. What comes later is at its place."""
    def main_loop(session, index):
        if index != 112:
            return
        spool = getattr(session.recorder, f"_{source}_spool")
        assert _wait_until(lambda: spool.written_frames == 100 * BLOCK)
        session.main_loop(OPENED + seconds(412) + 0.5)
        assert spool._queue.empty() and spool.written_frames == 100 * BLOCK
        session.main_loop(OPENED + seconds(412) + 1.5)
        assert _wait_until(lambda: spool.written_frames == 112 * BLOCK)

    track = record(tmp_path, monkeypatch, source, plays((0, 100), (400, 412), (600, 700)), on_record=main_loop)
    np.testing.assert_array_equal(
        track[:112 * BLOCK], np.concatenate([numbered(0, 100 * BLOCK), numbered(400 * BLOCK, 12 * BLOCK)]))
    np.testing.assert_array_equal(track[112 * BLOCK:], expected((600, 700))[112 * BLOCK:])


def test_a_discard_writes_nothing_that_waits(tmp_path, monkeypatch):
    session = Session(
        tmp_path, monkeypatch, Device(MIC_NAME, plays((0, 100), (400, 403))),
        Device(MONITOR_NAME, plays((0, 100), (400, 403))))
    session.play()
    spools = [session.recorder._mic_spool, session.recorder._desktop_spool]
    capture = session.recorder._capture_manifest.session_dir
    session.recorder.cancel_recording()
    # A discard also stops the writer, so what was still on its way before the gap may be missing. What waits behind it never comes.
    assert all(spool.written_frames <= 100 * BLOCK for spool in spools)
    assert not capture.exists()


def test_a_monitor_that_is_lost_ends_at_its_last_real_frame(tmp_path, monkeypatch, capsys):
    """It comes back, and its stream fails 12 blocks later."""
    def fail(_session, index):
        if index == 112:
            raise RuntimeError("the stream failed")

    parts = (0, 100), (400, 412)
    session = Session(
        tmp_path, monkeypatch, Device(MIC_NAME, plays((0, 600))),
        Device(MONITOR_NAME, plays((0, 100), (400, 500)), on_record=fail))
    assert _wait_until(lambda: session.recorder._desktop_runtime_failure)
    session.devices[0].over.wait(20)
    session.recorder.stop_recording()
    np.testing.assert_array_equal(session.tracks["desktop"], expected(*parts))
    np.testing.assert_array_equal(session.tracks["mic"], expected((0, 600)))
    warnings = [item for item in _stdout_payloads(capsys) if item["type"] == "warning"]
    assert [item["code"] for item in warnings] == ["DESKTOP_RECORDING_FAILED"]
    assert "Desktop audio recorded before this point is kept." in warnings[0]["message"]


def test_a_vanished_monitor_gets_no_silence_for_the_time_after_its_loss(tmp_path, monkeypatch, capsys):
    """Its stream wakes up once more, after the monitor is gone. That audio is not the monitor's."""
    monkeypatch.setattr(linux_mod, "DESKTOP_MONITOR_POLL_SECONDS", 0.0)

    def vanish(session, index):
        if index == 100:
            session.pulse.remove_source(MONITOR_NAME)

    session = Session(
        tmp_path, monkeypatch, Device(MONITOR_NAME, plays((0, 100), (400, 500)), on_record=vanish))
    assert _wait_until(lambda: session.recorder._desktop_runtime_failure)
    session.recorder.stop_recording()
    np.testing.assert_array_equal(session.tracks["desktop"], expected((0, 100)))
    errors = [item["code"] for item in _stdout_payloads(capsys) if item["type"] == "error"]
    assert errors == ["DESKTOP_ONLY_SOURCE_LOST"]


# --- mute, countdown, a writer that fails --------------------------------------------------------


@ONE_SOURCE
def test_a_mute_during_a_gap_keeps_the_audio_after_it_out(tmp_path, monkeypatch, source):
    def mute(session, index):
        if index == 100:
            session.recorder.set_source_muted(source, True)

    session = Session(
        tmp_path, monkeypatch, Device(SOURCES[source], plays((0, 100), (400, 500)), on_record=mute))
    track = session.stop()[source]
    fade = round(0.005 * RATE)
    np.testing.assert_array_equal(track[:400 * BLOCK], expected((0, 100), (400, 401))[:400 * BLOCK])
    assert len(track) == 500 * BLOCK and not track[400 * BLOCK + fade:].any()
    assert session.recorder.get_audio_levels() == (0.0, 0.0)


@ONE_SOURCE
def test_the_first_block_after_the_countdown_is_kept_whole_and_a_later_gap_is_filled(tmp_path, monkeypatch, source):
    """The gap of the countdown itself, blocks 40 to 50, is before the opening and adds nothing."""
    hold = CaptureHold(True)

    def open_at_block_55(_session, index):
        if index == 45:
            hold.begin()

    session = Session(tmp_path, monkeypatch, Device(
        SOURCES[source], plays((0, 40), (50, 100), (300, 400)), on_record=open_at_block_55), hold=hold)
    np.testing.assert_array_equal(session.stop()[source], expected((0, 100), (300, 400))[55 * BLOCK:])


@ONE_SOURCE
def test_a_writer_that_fails_in_the_silence_ends_as_it_does_without_a_gap(tmp_path, monkeypatch, capsys, source):
    write = TrackSpool._write_silence

    def full_disk(self, frames):
        write(self, 1000)
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(TrackSpool, "_write_silence", full_disk)
    def wait_for_the_writer(session, index):
        if index == 150:
            spool = getattr(session.recorder, f"_{source}_spool")
            assert _wait_until(lambda: spool.fail_reason is not None)

    session = Session(
        tmp_path, monkeypatch, Device(SOURCES[source], plays((0, 100), (400, 700)), on_record=wait_for_the_writer))
    recorder = session.recorder
    assert _wait_until(lambda: not recorder._get_running())
    recorder.stop_recording()
    codes = [item.get("code") for item in _stdout_payloads(capsys) if item["type"] in ("error", "warning")]
    if source == "mic":
        assert recorder.recording_failure["code"] == "RECORDING_THREAD_FAILED"
        assert codes == []
    else:
        assert codes == ["DESKTOP_ONLY_SOURCE_LOST"]
        track = session.tracks["desktop"]
        np.testing.assert_array_equal(track[:100 * BLOCK], expected((0, 100)))
        assert len(track) <= 100 * BLOCK + 1000


# --- the saved file ----------------------------------------------------------------------------


def saved_audio(path):
    import wave

    with wave.open(str(path), "rb") as file:
        return np.frombuffer(file.readframes(file.getnframes()), dtype="<i2").reshape(-1, file.getnchannels())


@pytest.mark.parametrize("ends", [(400, 403), (400, 500)], ids=["just after the gap", "later"])
def test_a_capture_that_crashed_after_a_gap_is_recovered_as_the_stop_saves_it(tmp_path, monkeypatch, ends):
    _patch_finalize_io(monkeypatch)
    saved = {}
    for ending in ("stop", "crash"):
        folder = tmp_path / ending
        folder.mkdir()
        session = Session(
            folder, monkeypatch, Device(MIC_NAME, plays((0, 100), ends), level=0.2),
            Device(MONITOR_NAME, plays((0, ends[1])), level=0.1), finalize=True)
        session.play()
        recorder = session.recorder
        if ending == "stop":
            recorder.stop_recording()
            saved[ending] = saved_audio(recorder.final_output_path)
            continue
        session.main_loop(OPENED + seconds(ends[1]) + 2)  # It goes on for a moment before the crash.
        capture = recorder._capture_manifest.session_dir
        recorder._set_running(False)
        for thread in (recorder.mic_thread, recorder.desktop_thread):
            thread.join(5)
        recorder._release_capture_spools()
        saved[ending] = saved_audio(recover_capture(folder, capture, ffmpeg_path="ffmpeg")["audioPath"])
    np.testing.assert_array_equal(saved["stop"], saved["crash"])
    assert len(saved["stop"]) == ends[1] * BLOCK
