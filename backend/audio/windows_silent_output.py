"""A silent output stream beside a Windows recording, and what its silence means for the track.

WASAPI loopback delivers nothing while no stream plays on its output device, and PortAudio hands over
full blocks only. The end of a sound that does not fill its block would wait inside PortAudio for the
next sound. The stream plays zeros on the recorded device, so the block is filled at once.

The stream is a helper. Without it the recording is the same as before, only without that end.
"""

from __future__ import annotations

import sys
from typing import Any, List, Optional, Tuple

import numpy as np
import pyaudiowpatch as pyaudio

from .track_placement import PAUSE_SECONDS, TrackPlacement

# PyAudioWPatch names the loopback of an output device after the device.
LOOPBACK_SUFFIX = " [Loopback]"
# A pause in which the track and the clock are this far apart is measured again.
REMEASURE_SECONDS = 0.05
# Silence arrives with noise of up to 2 steps (-84 dB) when Windows mixes in float and the recorder
# asks for 16 bits. Measured on eight outputs of one computer; which step adds the noise is not known.
SILENCE_PEAK = 2


def is_silence(pcm: bytes) -> bool:
    samples = np.frombuffer(pcm, dtype=np.int16)
    # Not abs(): -32768 has no positive counterpart in 16 bits.
    return not len(samples) or bool(samples.max() <= SILENCE_PEAK and samples.min() >= -SILENCE_PEAK)


def _output_of(pa: Any, loopback_index: int) -> Optional[dict]:
    """The device whose sound a loopback records. The loopbacks are in the order of their devices."""
    devices = [pa.get_device_info_by_index(index) for index in range(pa.get_device_count())]
    loopback = devices[loopback_index]
    alike = [item["index"] for item in devices
             if item["hostApi"] == loopback["hostApi"] and item["name"] == loopback["name"]]
    outputs = [item for item in devices
               if item["hostApi"] == loopback["hostApi"] and item["maxOutputChannels"] > 0
               and item["name"] + LOOPBACK_SUFFIX == loopback["name"]]
    return outputs[alike.index(loopback_index)] if len(outputs) == len(alike) else None


class SilentOutput:
    """Plays zeros on the output device of a loopback. No method raises, and no failure is a warning."""

    def __init__(self) -> None:
        self.started = False
        self._stream: Any = None

    def start(self, pa: Any, loopback_index: int, sample_rate: int, block_frames: int) -> None:
        try:
            output = _output_of(pa, loopback_index)
            if output is None:
                print("Silent output: no output device belongs to this loopback", file=sys.stderr)
                return
            channels = int(output["maxOutputChannels"])

            def silence(_in_data, frame_count, _time_info, _status):
                # An error here would be thrown into the main thread by PyAudio.
                return bytes(frame_count * channels * 2), pyaudio.paContinue

            # PortAudio passes 16-bit zeros on as they are. From other formats it can add dither.
            self._stream = pa.open(
                format=pyaudio.paInt16,
                channels=channels,
                rate=sample_rate,
                output=True,
                output_device_index=output["index"],
                frames_per_buffer=block_frames,
                stream_callback=silence,
                start=False,
            )
            self._stream.start_stream()
            self.started = True
            print(f"Silent output: playing on device {output['index']}", file=sys.stderr)
        except Exception as error:
            print(f"Silent output: not available ({error})", file=sys.stderr)
            self.close()

    def close(self) -> None:
        stream, self._stream = self._stream, None
        if stream is not None:
            try:
                stream.close()
            except Exception as error:
                print(f"Silent output: could not be closed ({error})", file=sys.stderr)


class LoopbackPlacement(TrackPlacement):
    """Places desktop audio when blocks also arrive while nothing plays.

    Until the first sound nothing is written, so a recording in which nothing played stays empty.
    In a pause, silent blocks are left out until the clock shows the gap they leave. It then measures
    the pause as it does when nothing arrives, which takes up the drift of the sample clock. If sound
    comes back before that, the silent blocks are written after all. A long pause is measured again
    whenever the clocks have drifted apart in it.
    """

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._heard = False
        self._pausing = False
        self._silent_blocks: List[Tuple[bytes, float, float]] = []

    def add(self, pcm: bytes, now: float, opened: Optional[float] = None) -> bool:
        self._heard, self._pausing = True, False
        return self._add_silent_blocks() and super().add(pcm, now, opened)

    def add_silence(self, pcm: bytes, now: float, opened: float) -> bool:
        """Take a block of zeros that arrived because the silent output plays."""
        if not self._heard:
            self._silent_blocks = [(pcm, now, opened)]
            return True
        if self._pausing and self._has_drifted(pcm, now, opened):
            self._pausing = False
        if not self._pausing:
            confirms, shows_gap = self._look(pcm, now, opened)
            if shows_gap:
                self._silent_blocks, self._pausing = [], True
            elif not confirms:
                self._silent_blocks.append((pcm, now, opened))
                return True
        return super().add(pcm, now, opened)

    def settle(self, now: Optional[float] = None) -> bool:
        """At the end, without ``now``, the track goes on to the last block, sound or silence."""
        if now is None and self._heard and not self._add_silent_blocks():
            return False
        return super().settle(now)

    def _has_drifted(self, pcm: bytes, now: float, opened: float) -> bool:
        with self._lock:
            block = len(pcm) / self._frame_bytes / self._rate
            return not self._waiting and abs(self._behind(now - opened - block)) > REMEASURE_SECONDS

    def _look(self, pcm: bytes, now: float, opened: float) -> Tuple[bool, bool]:
        """Does sound wait for this block to show if it was late? Would ``add`` see a pause before it?

        It asks what ``add`` asks. The length of the blocks does not tell: they can be shorter than
        ``PAUSE_SECONDS``, a late callback hides a part of the gap, and so does a track that runs ahead.
        """
        with self._lock:
            if self._waiting:
                return True, False
            block = len(pcm) / self._frame_bytes / self._rate
            since = now - self._last_arrival - block
            return False, min(since, self._behind(now - opened - block)) > PAUSE_SECONDS

    def _add_silent_blocks(self) -> bool:
        blocks, self._silent_blocks = self._silent_blocks, []
        for block in blocks:
            if not super().add(*block):
                return False
        return True
