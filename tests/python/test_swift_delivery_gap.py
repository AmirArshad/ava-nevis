"""Where the macOS helper puts silence in a ScreenCaptureKit stream.

The rule is Swift code that sees only numbers, so it is compiled here by itself and the buffers of a
recording are replayed through it, one by one: when each starts, and when it reached the helper.
"""

import shutil
import subprocess
import sys
from pathlib import Path

import pytest

SOURCE = Path(__file__).resolve().parents[2] / "swift/AudioCaptureHelper/Sources/DeliveryGap.swift"
BLOCK = 0.02
# From the end of a buffer to its delivery, when nothing is held up. It varies, and the first buffer
# of a recording takes longest, as measured on a Mac.
FIRST_LATENCY = 0.058
LATENCIES = (0.026, 0.035, 0.047, 0.031, 0.029, 0.044)
# What the system keeps for a helper that takes nothing.
KEPT = 1.24
UPTIME = 5000.0

DRIVER = """
import Foundation

var timeline = DeliveryTimeline(sampleRate: 48000)
while let line = readLine() {
    let parts = line.split(separator: " ")
    print(timeline.silence(before: Int(parts[0])!, stamp: Double(parts[1]), arrived: Double(parts[2])!))
}
"""


@pytest.fixture(scope="module")
def helper_rule(tmp_path_factory):
    if sys.platform != "darwin" or shutil.which("swiftc") is None:
        pytest.skip("needs macOS with a Swift compiler")
    folder = tmp_path_factory.mktemp("delivery-gap")
    (folder / "main.swift").write_text(DRIVER)
    program = folder / "replay"
    subprocess.run(["swiftc", str(SOURCE), str(folder / "main.swift"), "-o", str(program)],
                   check=True, capture_output=True, text=True)
    return program


def sound(begin, end, held_until=None):
    """Buffers of (start, arrival) for sound that plays from ``begin`` to ``end``."""
    buffers, arrived = [], held_until or 0.0
    for index in range(round((end - begin) / BLOCK)):
        start = begin + BLOCK * index
        latency = LATENCIES[index % len(LATENCIES)] if start else FIRST_LATENCY
        arrived = max(arrived, start + BLOCK + latency)
        buffers.append((start, arrived))
    return buffers


class Track:
    """What the helper wrote: the silence before each buffer, and where the buffer landed."""

    def __init__(self, program, buffers):
        lines = [f"{round(BLOCK * 48000)} {'-' if start is None else UPTIME + start} {UPTIME + arrived}"
                 for start, arrived in buffers]
        done = subprocess.run([str(program)], input="\n".join(lines) + "\n", check=True,
                              capture_output=True, text=True)
        self.silence = [float(line) for line in done.stdout.split()]
        assert len(self.silence) == len(buffers)
        self.starts, end = [], 0.0
        for silence in self.silence:
            self.starts.append(end + silence)
            end = self.starts[-1] + BLOCK

    def late_by(self, buffers):
        """How far each buffer is behind its own time, counted from the first one."""
        return [placed - (start - buffers[0][0]) for placed, (start, _arrived) in zip(self.starts, buffers)]


def assert_in_time(program, buffers):
    track = Track(program, buffers)
    assert track.late_by(buffers) == pytest.approx([0.0] * len(buffers), abs=0.001)
    return track


def test_audio_kept_from_the_end_of_a_hold_up_is_not_late(helper_rule):
    # Held from 2 to 7 while sound plays. The system hands over only the last part of that time.
    buffers = sound(0, 2) + sound(7 - KEPT, 7, held_until=7) + sound(7, 9)
    track = assert_in_time(helper_rule, buffers)
    assert sum(track.silence) == pytest.approx(5 - KEPT, abs=0.001)


def test_audio_kept_from_the_start_of_a_hold_up_is_not_late(helper_rule):
    # The same, but the system hands over the first part. The hole is behind the kept audio.
    buffers = sound(0, 2) + sound(2, 2 + KEPT, held_until=7) + sound(7, 9)
    track = assert_in_time(helper_rule, buffers)
    assert sum(track.silence) == pytest.approx(5 - KEPT, abs=0.001)


def test_a_hold_up_in_which_nothing_was_lost_adds_no_silence(helper_rule):
    buffers = sound(0, 2) + sound(2, 3, held_until=3) + sound(3, 5)
    assert sum(assert_in_time(helper_rule, buffers).silence) == 0


def test_hold_ups_do_not_add_up(helper_rule):
    buffers = []
    for begin in range(0, 50, 5):
        buffers += sound(begin, begin + 2) + sound(begin + 5 - KEPT, begin + 5, held_until=begin + 5)
    assert_in_time(helper_rule, buffers)


def test_a_pause_is_filled_with_its_own_length(helper_rule):
    track = assert_in_time(helper_rule, sound(0, 2) + sound(32, 33))
    assert sum(track.silence) == pytest.approx(30, abs=0.001)


def test_a_pause_that_ends_in_a_hold_up_is_filled_up_to_the_sound(helper_rule):
    # Nothing plays from 2 to 6. The helper is held from 4 to 7, and all sound from 6 on is kept.
    buffers = sound(0, 2) + sound(6, 7, held_until=7) + sound(7, 8)
    assert sum(assert_in_time(helper_rule, buffers).silence) == pytest.approx(4, abs=0.001)


def test_a_pause_past_the_limit_is_cut_and_the_next_one_is_whole(helper_rule):
    track = Track(helper_rule, sound(0, 1) + sound(301, 302) + sound(312, 313))
    assert [round(silence, 3) for silence in track.silence if silence] == [180, 10]


def test_late_callbacks_and_short_holes_add_nothing(helper_rule):
    # Every second the callback waits for 0.2 seconds, and the buffers behind it wait too.
    buffers = [(start, arrived + max(0.0, 0.2 - start % 1)) for start, arrived in sound(0, 4)]
    del buffers[70:72]
    assert sum(Track(helper_rule, buffers).silence) == 0


def test_without_time_stamps_the_time_of_arrival_counts(helper_rule):
    buffers = [(None, arrived) for _start, arrived in sound(0, 2) + sound(12, 13)]
    assert sum(Track(helper_rule, buffers).silence) == pytest.approx(10, abs=0.06)


@pytest.mark.parametrize("step", [-6000.0, -30.0, 30.0, 6000.0])
def test_time_stamps_that_jump_never_add_more_silence_than_time_passed(helper_rule, step):
    # A pause of 5 seconds, a jump of the stamps in running sound, and another pause of 5 seconds.
    before = sound(0, 2) + sound(7, 9)
    after = [(start + step, arrived) for start, arrived in sound(9, 11) + sound(16, 18)]
    buffers = before + after
    track = Track(helper_rule, buffers)
    assert sum(track.silence) == pytest.approx(10, abs=0.06)
    for silence, placed, (_start, arrived) in zip(track.silence, track.starts, buffers):
        assert not silence or placed + BLOCK <= arrived - buffers[0][0] + 0.001


@pytest.mark.parametrize("stamp", [-1.0, -5.0, -UPTIME])
def test_a_first_time_stamp_that_is_too_old_adds_no_silence(helper_rule, stamp):
    sent = sound(0, 2)
    assert sum(Track(helper_rule, [(stamp, sent[0][1])] + sent[1:]).silence) < 0.05


def test_a_hold_up_before_the_first_buffer_makes_the_track_no_longer_than_its_time(helper_rule):
    # The recorder puts the first buffer where it arrives, here at 5. The kept audio is then ahead by
    # its own length, and the next pause takes that up.
    buffers = sound(0, KEPT, held_until=5) + sound(5, 7) + sound(12, 13)
    track = Track(helper_rule, buffers)
    assert sum(track.silence[:-50]) == 0
    assert track.starts[-50] == pytest.approx(12 - 5, abs=0.08)


def test_time_stamps_that_are_all_old_by_the_same_time_still_show_the_gaps(helper_rule):
    # A hold-up from 2 to 7, and a pause from 9 to 14.
    buffers = [(start - 5, arrived) for start, arrived in
               sound(0, 2) + sound(2, 2 + KEPT, held_until=7) + sound(7, 9) + sound(14, 15)]
    assert Track(helper_rule, buffers).late_by(buffers) == pytest.approx([0.0] * len(buffers), abs=0.05)


def test_silence_takes_up_what_a_track_is_ahead(helper_rule):
    # Audio that comes without a gap in the stamps, but faster than time: a device clock that runs fast.
    fast = [(start * 0.999, arrived * 0.999) for start, arrived in sound(0, 100)]
    track = Track(helper_rule, fast + sound(110, 111))
    assert track.starts[len(fast)] == pytest.approx(110, abs=0.05)
    assert track.starts[len(fast) - 1] == pytest.approx(99.98, abs=0.001)
