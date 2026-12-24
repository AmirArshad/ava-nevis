"""Where a microphone block of the macOS recorder belongs in its track.

macOS needs only some 60 ms to move a stream to another device, and a callback that is late by that
much looks the same at first. So a block that comes late waits. Of the blocks behind it, the least
late one tells how much audio is really missing: a late callback only makes a gap look longer.

Only what a gap adds is filled. The sample clock of the microphone also drifts against the clock of
the recorder, but the macOS helper does not correct that for desktop audio, and both can come from
the same device. So the drift stays in both tracks.
"""

from __future__ import annotations

from typing import Callable, List

from .track_placement import TrackPlacement

# Less than this is never filled. The ear does not notice it between two tracks.
SHORT_PAUSE_SECONDS = 0.03
# Late blocks just before a gap hide a part of it. That rest is filled behind them, from here on.
SHORT_REST_SECONDS = 0.005
# So many later blocks have to be late too. The recorder asks for blocks of 4,096 frames, so these
# are 2 seconds at 48 kHz. On a busy computer every callback of a whole second can be late.
CONFIRMING_BLOCKS = 24
# When no more blocks come to confirm it, a delay has to be longer than any late callback.
UNCONFIRMED_PAUSE_SECONDS = 0.5
# A longer hold-up can leave many blocks to arrive at once. These are 10 seconds of audio, which
# fill half of the spool's queue in stereo.
MAX_WAITING_MIC_BLOCKS = 120
# A sample clock is off by 0.01 percent or so. This is ten times that, and far less than any gap.
MAX_CLOCK_DRIFT = 0.001
# If the level falls within so many blocks after silence was filled, the silence was too long: the
# callbacks had only been late. That is 20 seconds, in which a clock drifts by some 2 milliseconds.
DOUBTFUL_BLOCKS = 240
# After that only a block that comes this much too early proves it. No clock drifts that fast.
CATCH_UP_SECONDS = 0.01


class MicrophonePlacement(TrackPlacement):
    """The timeline starts with the first block, and no block is ever cut."""

    def __init__(self, sample_rate: int, channels: int, write: Callable[[bytes, int], bool]) -> None:
        super().__init__(
            sample_rate, channels, write, sample_bytes=4, max_waiting_blocks=MAX_WAITING_MIC_BLOCKS)
        # How far each waiting block is behind the end of the audio before it, by the clock.
        self._waiting_behind: List[float] = []
        # The same for a block that comes on time: the drift so far. Only more than this is a gap.
        self._level = 0.0
        # Silence that later blocks proved wrong. It is on disk, so the next gap gets less.
        self._surplus = 0.0
        # The level when silence was filled, and how many of the next blocks can still prove it wrong.
        self._level_at_fill, self._doubtful_blocks = 0.0, 0
        # So many of the next blocks waited when a gap was filled, so its rest may be behind them.
        self._rest_blocks = 0

    def add(self, pcm: bytes, now: float) -> bool:
        """Take a block that arrived ``now``."""
        with self._lock:
            block = len(pcm) / self._frame_bytes / self._rate
            if self._opened is None:
                self._opened, self._started = now - block, True
            since = block if self._last_arrival is None else now - self._last_arrival
            self._last_arrival = now
            behind = self._behind(now - self._opened - block)
            if not self._waiting and behind - self._level <= SHORT_PAUSE_SECONDS:
                return self._put_placed(pcm, behind)
            self._wait(pcm)
            self._waiting_behind.append(behind)
            in_a_rush = since < block / 2
            if in_a_rush and len(self._waiting) < self._max_waiting_blocks:
                return True
            return self._release(until_confirmed=True)

    def _settle(self) -> bool:
        return self._release(until_confirmed=False)

    def _release(self, *, until_confirmed: bool) -> bool:
        """Write waiting blocks in their order, up to the first late one that is not confirmed yet."""
        while self._waiting:
            shortest = SHORT_REST_SECONDS if self._rest_blocks else SHORT_PAUSE_SECONDS
            gap = min(self._waiting_behind) - self._level
            confirmed = len(self._waiting) > CONFIRMING_BLOCKS
            if gap > shortest and not confirmed and until_confirmed:
                return True
            if gap > (shortest if confirmed else UNCONFIRMED_PAUSE_SECONDS):
                if gap > SHORT_PAUSE_SECONDS:
                    self._rest_blocks = len(self._waiting)
                self._fill(gap)
            self._rest_blocks = max(0, self._rest_blocks - 1)
            pcm = self._waiting.pop(0)
            self._waiting_frames -= len(pcm) // self._frame_bytes
            if not self._put_placed(pcm, self._waiting_behind.pop(0)):
                return False
        return True

    def _put_placed(self, pcm: bytes, behind: float) -> bool:
        drift = len(pcm) / self._frame_bytes / self._rate * MAX_CLOCK_DRIFT
        if self._doubtful_blocks:
            self._doubtful_blocks -= 1
            early = self._level_at_fill - behind
        else:
            early = self._level_at_fill - behind
            if early <= CATCH_UP_SECONDS:
                self._level_at_fill, early = min(self._level_at_fill, behind), 0.0
        if early > 0:
            self._surplus = min(self._surplus + early, self.silence_seconds)
            self._level_at_fill = behind
        self._level = min(behind, self._level + drift)
        return self._put(pcm)

    def _fill(self, gap: float) -> None:
        silence = max(0.0, gap - self._surplus)
        self._surplus -= gap - silence
        self._level += gap - silence
        self._level_at_fill, self._doubtful_blocks = self._level, DOUBTFUL_BLOCKS
        frames = round(silence * self._rate)
        if frames > 0:
            self._frames += frames
            self.silence_frames += frames
            self.pauses += 1
            self._waiting_behind = [behind - silence for behind in self._waiting_behind]
