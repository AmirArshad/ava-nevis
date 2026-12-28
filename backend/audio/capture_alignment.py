"""Shared macOS/Linux capture start-alignment frame geometry.

Timestamp math for spool manifests and the legacy in-memory aligner lives
here so both platforms persist the same trim/pad counts, and the rule for the
length of the finished file.
"""

from __future__ import annotations

from typing import Optional

# Desktop audio that runs further than this past the end of the microphone is kept, and the
# microphone is filled with silence. Less is cut. It has to exceed what a normal recording shows:
# the last blocks of two devices (under a second), and two sample clocks that drift apart by
# 100 ppm over a whole working day (three seconds).
DESKTOP_OVERRUN_LIMIT_SECONDS = 5.0


def finished_length(
    mic_end: float, desktop_end: float, rate: float = 1.0, *, mic_end_is_lost: bool = False
) -> float:
    """Where the finished file ends, in frames of ``rate``, or in seconds.

    A microphone whose end is lost is only silence there, so nothing of the desktop audio is cut for it.
    """
    if mic_end_is_lost:
        return max(mic_end, desktop_end)
    if mic_end <= 0 or desktop_end - mic_end > DESKTOP_OVERRUN_LIMIT_SECONDS * rate:
        return desktop_end
    return mic_end


def compute_capture_alignment_frames(
    *,
    recording_start_time: Optional[float],
    mic_capture_start_time: Optional[float],
    desktop_capture_start_time: Optional[float],
    sample_rate: int,
    preroll_seconds: float = 0.0,
) -> dict[str, int]:
    """Return spool alignment pads/trims without loading PCM.

    ``desktopTrimFrames`` are samples captured before the microphone preroll
    reference. A positive ``desktopLeadingPadFrames`` means desktop started
    later than the microphone; ``micLeadingPadFrames`` is the opposite.
    """
    empty = {
        "desktopTrimFrames": 0,
        "desktopLeadingPadFrames": 0,
        "micLeadingPadFrames": 0,
    }
    if (
        recording_start_time is None
        or mic_capture_start_time is None
        or desktop_capture_start_time is None
        or sample_rate <= 0
    ):
        return empty

    reference_start = float(recording_start_time) + max(float(preroll_seconds), 0.0)
    desktop_trim = 0
    desktop_capture_start = float(desktop_capture_start_time)
    if desktop_capture_start < reference_start:
        desktop_trim = int(round((reference_start - desktop_capture_start) * sample_rate))
        desktop_capture_start = reference_start

    mic_reference = max(float(mic_capture_start_time), reference_start)
    desktop_reference = max(desktop_capture_start, reference_start)
    offset_samples = int(round((desktop_reference - mic_reference) * sample_rate))
    if offset_samples > 0:
        return {
            "desktopTrimFrames": max(0, desktop_trim),
            "desktopLeadingPadFrames": offset_samples,
            "micLeadingPadFrames": 0,
        }
    if offset_samples < 0:
        return {
            "desktopTrimFrames": max(0, desktop_trim),
            "desktopLeadingPadFrames": 0,
            "micLeadingPadFrames": abs(offset_samples),
        }
    return {
        "desktopTrimFrames": max(0, desktop_trim),
        "desktopLeadingPadFrames": 0,
        "micLeadingPadFrames": 0,
    }
