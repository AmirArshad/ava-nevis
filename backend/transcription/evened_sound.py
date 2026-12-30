"""Raises quiet speech in the sound that an engine hears. The recording itself is never changed.

Engines leave out quiet speech, above all beside loud speech. Every eighth of a second, counted from the start of the
recording, gets its own gain from the sound within five seconds on each side. So the result for a sample is the same
whatever window is asked for, and no sample is added or left out: the times of the words stay those of the recording.
"""
from __future__ import annotations

import os
import wave
from pathlib import Path
from typing import Callable

import numpy as np

RATE = 16000
FRAME = RATE // 8
# How far a frame looks for loud and quiet sound: 5 seconds on each side.
AROUND = 40
# A level counts when it lasts a second in all, so that one click or one short gap decides nothing.
LASTS = 8
# The gain is smoothed over so many frames before and after its own.
SMOOTH = 3
# The peak each frame is raised towards, of full scale, and the most it is raised: 21.6 dB.
TARGET = .9
MOST = 12.0
# The peak that the background may be raised to. A voice detection takes louder noise for noise, and the speech in it too.
BACKGROUND = .03
# Enough sound before and after a window for the same result as from the whole recording: 5.5 s.
AROUND_SAMPLES = (AROUND + SMOOTH + 1) * FRAME
# How much of a file is evened out at once.
BLOCK = 60 * RATE


def _frame_gains(peaks: np.ndarray) -> np.ndarray:
    """The most that each frame may be raised. Digital silence sets no limit (inf): speech beside it would get less."""
    def around(fill):
        return np.lib.stride_tricks.sliding_window_view(np.pad(peaks, AROUND, constant_values=fill), 2 * AROUND + 1)

    quiet = np.partition(around(np.inf), LASTS - 1, axis=1)[:, LASTS - 1]
    loud = np.partition(around(-np.inf), -LASTS, axis=1)[:, -LASTS]
    # Steady sound, such as a hum or a fan, has no quiet and no loud parts and stays as it is.
    with np.errstate(divide='ignore', invalid='ignore'):
        limit = np.fmin(loud / quiet / 2, BACKGROUND * 32768 / quiet)
        gains = np.clip(np.fmin(TARGET * 32768 / peaks, limit), 1, MOST)
    return np.where(peaks > 0, gains, np.inf)


def _border_gains(gains: np.ndarray) -> np.ndarray:
    """The gain at the start of each frame and at the end of the last one.

    The smallest of 4 frames, then the mean of 3 borders. All of them hold the frames on both sides of the border, so
    no frame is raised above its own gain and nothing is clipped.
    """
    padded = np.pad(gains, SMOOTH, constant_values=np.inf)
    smallest = np.lib.stride_tricks.sliding_window_view(padded, SMOOTH + 1).min(axis=1)
    smallest = np.where(np.isfinite(smallest), smallest, 1)
    return (smallest[:-2] + smallest[1:-1] + smallest[2:]) / 3


def evened(read: Callable[[int, int], np.ndarray], total: int, start: int, end: int) -> np.ndarray:
    """Return the samples `start` to `end` of a recording of `total` samples, with quiet speech raised.

    `read(first, last)` returns samples of the recording as int16. It is asked once, for a little more on both sides.
    """
    if start >= end:
        return np.zeros(0, np.int16)
    first_frame = max(0, start // FRAME - AROUND - SMOOTH)
    first = first_frame * FRAME
    last = min(total, ((end - 1) // FRAME + 1 + AROUND + SMOOTH) * FRAME)
    sound = np.asarray(read(first, last), dtype=np.int16)
    if len(sound) != last - first:
        raise ValueError('The sound around a window is not complete.')
    starts = np.arange(0, len(sound), FRAME)
    if len(starts) < LASTS:
        return sound[start - first:end - first]
    peaks = np.maximum.reduceat(np.abs(sound.astype(np.float64)), starts)
    borders = _border_gains(_frame_gains(peaks))
    used = slice((start - first) // FRAME, (end - 1 - first) // FRAME + 1)
    low, high = borders[:-1][used, None], borders[1:][used, None]
    gains = (low + (high - low) * (np.arange(FRAME) / FRAME)).reshape(-1)
    gains = gains[start - first - used.start * FRAME:][:end - start]
    return np.clip(np.rint(sound[start - first:end - first] * gains), -32768, 32767).astype(np.int16)


class PartlyEvenedError(RuntimeError):
    """Evening out stopped in the middle of the file. What it holds now is no sound for an engine."""


def even_out_wav(path: str | Path, cancel_check: Callable[[], None] | None = None) -> None:
    """Even out a temporary 16 kHz mono 16-bit WAV file in its place, so that a long recording needs no second file.

    The sound as it was recorded, which the next block still needs, stays in memory. An error before the first write
    leaves the file as it was. A later one is a ``PartlyEvenedError``; a cancel leaves a file that is of no use either.
    """
    with open(path, 'r+b') as file, wave.open(file, 'rb') as source:
        if (source.getnchannels(), source.getsampwidth(), source.getframerate()) != (1, 2, RATE):
            raise ValueError('Expected a mono 16 kHz 16-bit WAV file.')
        # `wave` stops where the samples begin.
        begin, total = file.tell(), source.getnframes()
        if os.fstat(file.fileno()).st_size < begin + 2 * total:
            raise ValueError('The WAV file is not complete.')
        held, held_from = np.zeros(0, '<i2'), 0

        def read(first: int, last: int) -> np.ndarray:
            # A window never begins or ends before the one of the block before, so nothing that was written is read.
            nonlocal held, held_from
            held_to = held_from + len(held)
            source.setpos(held_to)
            new = np.frombuffer(source.readframes(last - held_to), dtype='<i2')
            held, held_from = np.concatenate([held[first - held_from:], new]), first
            return held

        begun = False
        for start in range(0, total, BLOCK):
            if cancel_check is not None:
                cancel_check()
            try:
                samples = evened(read, total, start, min(total, start + BLOCK)).astype('<i2').tobytes()
                begun = True
                file.seek(begin + 2 * start)
                file.write(samples)
                file.flush()
            except Exception as exc:
                if not begun:
                    raise
                raise PartlyEvenedError(f'Quiet speech is raised only in a part of the sound: {exc}') from exc
