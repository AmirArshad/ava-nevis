"""When the audio that ``record()`` returns on Linux was heard, so that ``TrackPlacement`` can place it.

A block that comes late has two causes. The source delivered nothing for a while: silence belongs in
the gap. Or this process was held up while the sound server kept the audio: nothing is missing, and
silence would put the rest of the track late. Pulse and PipeWire keep many seconds, which is hundreds
of these short blocks.

What follows tells the two apart. While kept audio is left, ``record()`` returns at once and each
block is less late than the one before. When none is left, ``record()`` waits and the delay stays the
same. So a late block and those behind it are held until then. The smallest delay from a block onwards
is the silence before it, because a held-up process only makes blocks look later than they were.
"""

from __future__ import annotations

import threading
from typing import Callable, List, NamedTuple, Optional

from .track_placement import DRIFT_SECONDS, MAX_WAIT_SECONDS, PAUSE_SECONDS, TrackPlacement

# ``record()`` waits only when it has used up what was there, so the block before a wait shows the true
# delay, unless this process was merely interrupted. No kept audio is left when those blocks agree
# over this much audio.
LEVEL_SECONDS = 0.5
LEVEL_TOLERANCE_SECONDS = 0.05
# Before another gap or a stop there can be less. This much still shows it, a few blocks do not.
SHORTEST_LEVEL_SECONDS = 0.2
# Sound servers deliver up to 0.17 seconds (8,192 frames) at once, so waits are no further apart.
DELIVERY_SECONDS = 0.2
# A call that took a smaller share of its block's length did not wait.
WAITED_SHARE = 0.25
# More audio than this is not held. It follows what came before it, and the silence comes when it is certain.
MAX_HELD_SECONDS = 2.0


class _Block(NamedTuple):
    pcm: bytes
    heard: float  # The audio of this track up to the end of this block, in seconds.
    delay: float  # How much later than that it arrived, counted from the start of the track.
    waited: bool


def _is_level(blocks: List[_Block]) -> bool:
    """These blocks came as fast as they were heard: the delay is the same whenever nothing was left."""
    before_waits = [block for block, following in zip(blocks, blocks[1:]) if following.waited] + blocks[-1:]
    times = [blocks[0].heard] + [block.heard for block in before_waits]
    delays = [block.delay for block in before_waits]
    return (len(before_waits) > 2  # Two can look the same after a single interruption.
            and blocks[-1].heard - blocks[0].heard >= SHORTEST_LEVEL_SECONDS
            and max(later - earlier for earlier, later in zip(times, times[1:])) <= DELIVERY_SECONDS
            and max(delays) - min(delays) <= LEVEL_TOLERANCE_SECONDS)


class LinuxTrackTiming:
    """One source. Its track starts with its first block, and no block is ever cut.

    ``write(pcm, frame_position)`` returns False when the track can take no more audio.
    """

    def __init__(self, sample_rate: int, channels: int, write: Callable[[bytes, int], bool]) -> None:
        self._placement = TrackPlacement(sample_rate, channels, write, sample_bytes=4)
        self._bytes_per_second = float(sample_rate * channels * 4)
        self._lock = threading.Lock()
        self._start: Optional[float] = None
        self._last_arrival = 0.0
        self._heard = 0.0
        self._held: List[_Block] = []
        # True from the first late block until its cause is known. All that arrives is held meanwhile.
        self._uncertain = False

    def add(self, pcm: bytes, now: float, waited: float) -> bool:
        """Take a block that arrived ``now``, after ``record()`` had taken ``waited`` seconds."""
        with self._lock:
            length = len(pcm) / self._bytes_per_second
            if self._start is None:
                self._start = self._last_arrival = now - length
            did_wait = waited >= length * WAITED_SHARE
            if did_wait and self._caught_up() and not self._place(level=True):
                return False
            late = now - self._last_arrival - length > PAUSE_SECONDS
            self._last_arrival = now
            self._heard += length
            delay = now - self._start - self._heard
            silence = self._placement.silence_seconds
            self._uncertain = self._uncertain or late or delay - silence > DRIFT_SECONDS
            self._held.append(_Block(pcm, self._heard, delay, did_wait))
            if self._uncertain and len(self._held) * length < MAX_HELD_SECONDS:
                return True
            return self._follow()

    def settle(self, now: Optional[float] = None) -> bool:
        """Write the blocks that are held: all at their place, or with ``now`` those that waited too long.

        The main loop cannot tell a silent source from a capture thread that is held up. What it writes
        follows the audio before it, and the silence comes when the source delivers again.
        """
        with self._lock:
            if now is None:
                return self._place(level=False)
            return now - self._last_arrival < MAX_WAIT_SECONDS or self._follow()

    def summary(self) -> str:
        return f"{self._placement.pauses} gaps filled with {self._placement.silence_seconds:.3f}s of silence"

    def _caught_up(self) -> bool:
        """No kept audio was left before the block that has just been waited for."""
        if not self._held:
            return False
        recent = [block for block in self._held if block.heard > self._held[-1].heard - LEVEL_SECONDS]
        return len(recent) < len(self._held) and _is_level(recent)

    def _silences(self, level: bool) -> List[float]:
        """How much silence the track has before each held block. ``level``: ``_caught_up`` said so.

        A block was never later than one after it. While the delay falls, kept audio is read, and a gap
        may be anywhere in it. Those blocks follow the audio before them, so they can be early, as they
        were before gaps were filled, but not late. The same holds for a few blocks between two gaps.
        """
        runs: List[List[_Block]] = []  # Split where a gap or a hold-up lets the delay jump up.
        for block in self._held:
            if not runs or block.delay - runs[-1][-1].delay > DELIVERY_SECONDS:
                runs.append([])
            runs[-1].append(block)
        known: List[Optional[float]] = []  # From the last block to the first.
        lowest = float("inf")
        for run in reversed(runs):
            smallest = min(block.delay for block in run)
            falls = run[0].delay - smallest > DELIVERY_SECONDS
            first = len(run)
            if level and run is runs[-1] or _is_level(run):
                # After kept audio, the level part begins once a block at that level was the last there was.
                # A block that was there already can be from before a gap.
                first = next((index for index, block in enumerate(run) if block.waited and (
                    not falls or index and run[index - 1].delay <= smallest + LEVEL_TOLERANCE_SECONDS)), first)
            for index, block in reversed(list(enumerate(run))):
                lowest = min(lowest, block.delay)
                known.append(lowest if index >= first else None)
        silence, silences = self._placement.silence_seconds, []
        for value in reversed(known):
            silence = silence if value is None else max(silence, value)
            silences.append(silence)
        return silences

    def _follow(self) -> bool:
        """Hand over what is held, right after the audio before it."""
        held, self._held = self._held, []
        return not held or self._hand_over(held, self._placement.silence_seconds)

    def _place(self, *, level: bool) -> bool:
        """Hand over what is held, each block at its place."""
        if not self._held:
            return True
        silences = self._silences(level)
        held, self._held, self._uncertain = self._held, [], not level
        first = 0
        for index in range(1, len(held) + 1):
            if index == len(held) or silences[index] - silences[first] > PAUSE_SECONDS:
                if not self._hand_over(held[first:index], silences[first]):
                    return False
                first = index
        return True

    def _hand_over(self, blocks: List[_Block], silence: float) -> bool:
        """``TrackPlacement`` adds the silence. The time of the audio is decided, so nothing waits there."""
        pcm = b"".join(block.pcm for block in blocks)
        return self._placement.add(pcm, self._start + blocks[-1].heard + silence) and self._placement.settle()
