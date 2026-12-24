"""Where a microphone block of the macOS recorder belongs in its track.

macOS needs only some 60 ms to move a stream to another device, and a callback that is late by that
much looks the same at first. So a block that comes late waits. Of the blocks behind it, the least
late one tells how much audio is really missing: a late callback only makes a gap look longer.
"""

from __future__ import annotations

from typing import Callable, List

from .track_placement import DRIFT_SECONDS, TrackPlacement

# Less than this is never filled. The ear does not notice it between two tracks.
SHORT_PAUSE_SECONDS = 0.03
# So many later blocks have to be late too. The recorder asks for blocks of 4,096 frames, so these
# are 2 seconds at 48 kHz. On a busy computer every callback of a whole second can be late.
CONFIRMING_BLOCKS = 24
# A longer hold-up can leave many blocks to arrive at once. These are 10 seconds of audio, which
# fill half of the spool's queue in stereo.
MAX_WAITING_MIC_BLOCKS = 120


class MicrophonePlacement(TrackPlacement):
    """The timeline starts with the first block, and no block is ever cut."""

    def __init__(self, sample_rate: int, channels: int, write: Callable[[bytes, int], bool]) -> None:
        super().__init__(
            sample_rate, channels, write, sample_bytes=4, max_waiting_blocks=MAX_WAITING_MIC_BLOCKS)
        # For each waiting block: how far it is behind the end of the audio before it, and from how
        # much on that counts.
        self._waiting_behind: List[float] = []
        self._waiting_limit: List[float] = []

    def add(self, pcm: bytes, now: float) -> bool:
        """Take a block that arrived ``now``."""
        with self._lock:
            block = len(pcm) / self._frame_bytes / self._rate
            if self._opened is None:
                self._opened, self._started = now - block, True
            since = block if self._last_arrival is None else now - self._last_arrival
            self._last_arrival = now
            behind = self._behind(now - self._opened - block)
            limit = SHORT_PAUSE_SECONDS if since - block > SHORT_PAUSE_SECONDS else DRIFT_SECONDS
            if not self._waiting and behind <= limit:
                return self._put(pcm)
            self._wait(pcm)
            self._waiting_behind.append(behind)
            self._waiting_limit.append(limit)
            in_a_rush = since < block / 2
            if in_a_rush and len(self._waiting) < self._max_waiting_blocks:
                return True
            return self._release(until_confirmed=True)

    def _settle(self) -> bool:
        return self._release(until_confirmed=False)

    def _release(self, *, until_confirmed: bool) -> bool:
        """Write waiting blocks in their order, up to the first late one that is not confirmed yet."""
        while self._waiting:
            if self._waiting_behind[0] > self._waiting_limit[0]:
                confirmed = len(self._waiting) > CONFIRMING_BLOCKS
                missing = min(self._waiting_behind)
                if missing > SHORT_PAUSE_SECONDS and not confirmed and until_confirmed:
                    return True
                # Nothing more comes, and a callback can be a few tenths of a second late.
                if missing > (SHORT_PAUSE_SECONDS if confirmed else DRIFT_SECONDS):
                    self._add_silence(missing)
            pcm = self._waiting.pop(0)
            del self._waiting_behind[0], self._waiting_limit[0]
            self._waiting_frames -= len(pcm) // self._frame_bytes
            if not self._put(pcm):
                return False
        return True

    def _add_silence(self, seconds: float) -> None:
        frames = round(seconds * self._rate)
        self._frames += frames
        self.silence_frames += frames
        self.pauses += 1
        self._waiting_behind = [behind - seconds for behind in self._waiting_behind]
