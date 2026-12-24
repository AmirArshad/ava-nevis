"""What ``TrackPlacement`` offers beyond the Windows recorder: other sample sizes, a longer rush, short
pauses, and a timeline that starts with the first block. ``test_windows_track_timing.py`` covers the rest.
"""

from __future__ import annotations

import numpy as np
import pytest

from backend.audio.track_placement import TrackPlacement

RATE = 1000
BLOCK = 100
STARTED = 5000.0


class Track:
    """A placed stereo track of 32-bit numbers. Each frame holds its own number."""

    def __init__(self, **options):
        self.frames = np.zeros(0)
        self.placement = TrackPlacement(RATE, 2, self.write, sample_bytes=4, **options)

    def write(self, pcm, position):
        frames = np.frombuffer(pcm, dtype="<f4").reshape(-1, 2)
        assert (frames[:, 0] == frames[:, 1]).all() and position >= len(self.frames)
        self.frames = np.concatenate([self.frames, np.zeros(position - len(self.frames)), frames[:, 0]])
        return True

    def add(self, start, *, late=0.0, **options):
        """A block whose first frame was played ``start`` seconds after the track started."""
        first = round(start * RATE) + 1
        pcm = np.repeat(np.arange(first, first + BLOCK, dtype="<f4"), 2).tobytes()
        return self.placement.add(pcm, STARTED + start + BLOCK / RATE + late, **options)

    def hold_up(self, blocks):
        """The callbacks stop for this many blocks. The system keeps the audio and hands it over at once."""
        for index in range(10):
            self.add(index * BLOCK / RATE)
        for index in range(blocks):
            self.add(1 + index * BLOCK / RATE, late=(blocks - 1 - index) * BLOCK / RATE)
        for index in range(blocks, blocks + 10):
            self.add(1 + index * BLOCK / RATE)
        self.placement.settle()


def played(start, end):
    return np.arange(round(start * RATE) + 1, round(end * RATE) + 1)


@pytest.mark.parametrize("first_late", [0.0, 0.09, 0.3])
def test_a_timeline_that_starts_with_its_first_block_keeps_it_whole(first_late):
    track = Track()
    track.add(0.0, late=first_late)
    assert len(track.frames) == BLOCK  # It does not wait for the next one either.
    for index in range(1, 10):
        track.add(index * BLOCK / RATE, late=max(0.0, first_late - index * BLOCK / RATE))
    track.placement.settle()
    np.testing.assert_array_equal(track.frames, played(0, 1))
    assert track.placement.pauses == 0


def test_a_pause_in_such_a_timeline_becomes_silence_of_its_length():
    track = Track()
    for start in (0.0, 0.1, 5.0, 5.1):
        track.add(start)
    np.testing.assert_array_equal(track.frames[:200], played(0, 0.2))
    assert not track.frames[200:5000].any()
    np.testing.assert_array_equal(track.frames[5000:], played(5, 5.2))
    assert (track.placement.pauses, track.placement.silence_seconds) == (1, 4.8)


def test_four_byte_samples_are_cut_at_whole_frames_when_the_opening_is_given():
    track = Track()
    track.add(-0.03, opened=STARTED)
    track.add(0.07, opened=STARTED)
    np.testing.assert_array_equal(track.frames, played(0, 0.17))


def test_audio_that_the_system_kept_gets_no_silence_when_all_of_it_may_wait():
    track = Track(max_waiting_blocks=30)
    track.hold_up(30)
    np.testing.assert_array_equal(track.frames, played(0, 5))
    assert track.placement.pauses == 0


def test_the_normal_limit_still_covers_four_blocks():
    track = Track()
    track.hold_up(5)
    np.testing.assert_array_equal(track.frames, played(0, 2.5))


SHORT = {"pause_seconds": 0.03, "confirm_blocks": 4}


@pytest.mark.parametrize("options, filled, late", [
    ({}, False, ()), (SHORT, True, ()), (SHORT, True, (0.05, 0.02)), (SHORT, True, (0.02, 0.05, 0.01)),
])
def test_a_pause_of_60_ms_is_only_filled_where_short_pauses_count(options, filled, late):
    track = Track(**options)
    for index in range(10):
        track.add(index * BLOCK / RATE)
    for index in range(10):
        track.add(1.06 + index * BLOCK / RATE, late=late[index] if index < len(late) else 0.0)
    track.placement.settle()
    silence = 60 if filled else 0
    assert not track.frames[RATE:RATE + silence].any()
    np.testing.assert_array_equal(track.frames[:RATE], played(0, 1))
    np.testing.assert_array_equal(track.frames[RATE + silence:], played(1.06, 2.06))


@pytest.mark.parametrize("late", [
    (0.05,), (0.05, 0.09), (0.05, 0.04, 0.05), (0.09, 0.05, 0.05, 0.04), (0.04, 0.0, 0.08, 0.0, 0.06)])
def test_callbacks_that_are_only_late_are_no_short_pause(late):
    track = Track(**SHORT)
    for index in range(30):
        track.add(index * BLOCK / RATE, late=late[index - 10] if 0 <= index - 10 < len(late) else 0.0)
    track.placement.settle()
    np.testing.assert_array_equal(track.frames, played(0, 3))
    assert track.placement.pauses == 0


def test_two_short_pauses_close_together_are_both_filled():
    track = Track(**SHORT)
    starts = [0.0, 0.1, 0.26, 0.36, 0.52, 0.62, 0.72, 0.82, 0.92]
    for start in starts:
        track.add(start)
    track.placement.settle()
    expected = np.zeros(1020)
    for start in starts:
        expected[round(start * RATE):round(start * RATE) + BLOCK] = played(start, start + 0.1)
    np.testing.assert_array_equal(track.frames, expected)
    assert track.placement.pauses == 2
