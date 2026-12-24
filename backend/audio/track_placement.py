"""Where the audio blocks of a source belong in their track.

A block ends when its callback runs, or a little earlier when the callback had to wait. Blocks
that follow each other are appended directly, so a late callback neither cuts nor shifts audio.
WASAPI loopback sends nothing while the computer plays nothing, and a device can pause. The first
block after a pause waits for the next one: when that arrives at its normal time, the length of
the pause is certain. Silence then fills the pause, and later audio keeps its place.

No block is ever cut, except for what the first one holds from before the opening. A timeline that
starts with its first block cuts nothing at all.
"""

from __future__ import annotations

import sys
import threading
import time
from typing import Callable, List, Optional

# A callback this much later than its block is long starts a pause.
PAUSE_SECONDS = 0.1
# Without a pause, the clocks of the devices drift apart slowly, or the system dropped audio.
# Silence is only added once the track is this far behind.
DRIFT_SECONDS = 0.5
# Blocks that waited for a busy process arrive together. The system keeps fewer than this.
MAX_WAITING_BLOCKS = 4
# When the next block is this much overdue, the waiting ones go to disk.
MAX_WAIT_SECONDS = 1.0


def _load_awake_seconds() -> Callable[[], float]:
    """Seconds that no change of the system clock moves and that stop while the computer sleeps."""
    if sys.platform != "win32":
        return time.monotonic
    import ctypes

    query = ctypes.WinDLL("kernelbase").QueryUnbiasedInterruptTimePrecise
    query.argtypes, query.restype = [ctypes.POINTER(ctypes.c_uint64)], None

    def awake_seconds() -> float:
        ticks = ctypes.c_uint64()
        query(ctypes.byref(ticks))
        return ticks.value / 1e7

    return awake_seconds


awake_seconds = _load_awake_seconds()


class TrackPlacement:
    """Puts one source on a timeline that starts at the opening of the recording or with its first block.

    ``write(pcm, frame_position)`` returns False when the track can take no more audio.
    ``max_waiting_blocks`` must be more than the system keeps for the source while its callbacks are
    held up. Kept audio that finds no room would have silence before it for time that it fills itself.
    ``pause_seconds`` can be less than ``PAUSE_SECONDS`` where callbacks are seldom late. More
    ``confirm_blocks`` then have to be late too before silence is added, because one late callback
    looks the same as a short pause.
    """

    def __init__(
        self,
        sample_rate: int,
        channels: int,
        write: Callable[[bytes, int], bool],
        *,
        sample_bytes: int = 2,
        max_waiting_blocks: int = MAX_WAITING_BLOCKS,
        pause_seconds: float = PAUSE_SECONDS,
        confirm_blocks: int = 1,
    ) -> None:
        self._rate = float(sample_rate)
        self._frame_bytes = channels * sample_bytes
        self._write = write
        self._max_waiting_blocks = max_waiting_blocks
        self._pause_seconds = pause_seconds
        self._confirm_blocks = confirm_blocks
        self._opened: Optional[float] = None
        self._lock = threading.Lock()
        self._frames = 0
        self._started = False
        self._last_arrival: Optional[float] = None
        self._waiting: List[bytes] = []
        self._waiting_frames = 0
        self._gap = 0.0
        self.pauses = 0
        self.silence_frames = 0

    def add(self, pcm: bytes, now: float, opened: Optional[float] = None) -> bool:
        """Take a block that arrived ``now``, on a timeline that started at ``opened``.

        Without ``opened`` the timeline starts with the first block, which is written whole at once.
        """
        with self._lock:
            block = len(pcm) / self._frame_bytes / self._rate
            if opened is None:
                if self._opened is None:
                    self._opened, self._started = now - block, True
                opened = self._opened
            since = None if self._last_arrival is None else now - self._last_arrival
            self._last_arrival = now
            behind = self._behind(now - opened - block)
            if self._waiting:
                # Two late callbacks in a row are no short pause, so only a second block confirms one.
                limit = self._pause_seconds if len(self._waiting) > 1 else PAUSE_SECONDS
                another_pause = behind - self._gap > limit
                if not another_pause:
                    # A late callback only makes a pause look longer.
                    self._gap = min(self._gap, behind)
                    in_a_rush = since < block / 2
                    unconfirmed = self._gap > 0 and len(self._waiting) < self._confirm_blocks
                    if unconfirmed or (in_a_rush and len(self._waiting) < self._max_waiting_blocks):
                        self._wait(pcm)
                        return True
                if not self._settle():
                    return False
                behind = self._behind(now - opened - block)
            paused = since is None or since - block > self._pause_seconds
            if not self._started or behind > (self._pause_seconds if paused else DRIFT_SECONDS):
                self._gap = behind
                self._wait(pcm)
                return True
            return self._put(pcm)

    def settle(self, now: Optional[float] = None) -> bool:
        """Write the waiting blocks: all of them, or with ``now`` only those that waited too long."""
        with self._lock:
            if now is not None and self._waiting:
                block = len(self._waiting[-1]) / self._frame_bytes / self._rate
                if now - self._last_arrival < block + MAX_WAIT_SECONDS:
                    return True
            return self._settle()

    @property
    def silence_seconds(self) -> float:
        return self.silence_frames / self._rate

    def _behind(self, block_start: float) -> float:
        """How far a block starts after the end of the audio that came before it, in seconds."""
        return block_start - (self._frames + self._waiting_frames) / self._rate

    def _wait(self, pcm: bytes) -> None:
        self._waiting.append(bytes(pcm))
        self._waiting_frames += len(pcm) // self._frame_bytes

    def _put(self, pcm: bytes) -> bool:
        if pcm and not self._write(pcm, self._frames):
            return False
        self._frames += len(pcm) // self._frame_bytes
        return True

    def _settle(self) -> bool:
        waiting, self._waiting, self._waiting_frames = self._waiting, [], 0
        if not waiting:
            return True
        gap = round(self._gap * self._rate)
        if gap > 0:
            self._frames += gap
            self.silence_frames += gap
            self.pauses += 1
        elif not self._started:
            if -gap > sum(len(pcm) for pcm in waiting) // self._frame_bytes:
                return True  # All of it is from the countdown, and so is the start of the next block.
            before_opening = -gap * self._frame_bytes
            for index, pcm in enumerate(waiting):
                waiting[index] = pcm[before_opening:]
                before_opening = max(0, before_opening - len(pcm))
        self._started = True
        return all([self._put(pcm) for pcm in waiting])
