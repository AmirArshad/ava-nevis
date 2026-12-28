"""Whether a capture's desktop track goes into the finished file, and where.

A recorder writes ``includeDesktop`` and ``alignment`` with its normal once-a-second commits, so
a crash leaves them behind. Captures of v0.5.2 and earlier have neither until Stop. For those a
missing ``includeDesktop`` means "not known", and the track's place is worked out from the times
of its segment files.
"""

from __future__ import annotations

import errno
from pathlib import Path
from typing import Any, Dict, Optional

import numpy as np

from .capture_alignment import compute_capture_alignment_frames
from .capture_tracks import (
    FinalizationError,
    LOST_TAIL_LIMIT_S,
    TARGET_RATE,
    damaged_earlier_segment,
    full_segment_bytes,
)

# Windows places desktop audio on the microphone timeline while it records.
_PROFILES_ALIGNED_AT_MIX = ("macos-v1", "linux-v1")
# A start that is further from the capture start, or from the other track, comes from file times
# that no longer say when the audio arrived, for example after a copy.
_MAX_START_OFFSET_S = 20.0
_CLOCK_TOLERANCE_S = 2.0


def live_mix_settings(recorder: Any) -> Dict[str, Any]:
    """Manifest values for the desktop track of a running recording. Empty: nothing new to say.

    Called on a spool's writer thread while the manifest is locked, so it only reads attributes.
    """
    spool = recorder._desktop_spool
    if not recorder.include_mic or spool is None or spool.written_frames <= 0:
        return {}
    if spool.fail_reason:
        return {"includeDesktop": False, "keepDesktopTrack": True}
    settings: Dict[str, Any] = {"includeDesktop": True}
    alignment = recorder._live_alignment_frames()
    if alignment is not None:
        settings["alignment"] = alignment
    return settings


def alignment_from_start_times(recorder: Any, desktop_start: Optional[float]) -> Optional[Dict[str, int]]:
    """The offset between the tracks once both have started, else None."""
    if recorder.mic_capture_start_time is None or desktop_start is None:
        return None
    return compute_capture_alignment_frames(
        recording_start_time=recorder.recording_start_time,
        mic_capture_start_time=recorder.mic_capture_start_time,
        desktop_capture_start_time=desktop_start,
        sample_rate=recorder.sample_rate,
        preroll_seconds=recorder.preroll_seconds,
    )


def _committed_desktop(data: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    track = (data.get("tracks") or {}).get("desktop")
    return track if isinstance(track, dict) and int(track.get("committedFrames") or 0) > 0 else None


def desktop_goes_into_mix(data: Dict[str, Any]) -> bool:
    """True unless the desktop track is the primary one, is empty or was left out explicitly."""
    return (
        (data.get("primaryTrack") or "mic") == "mic"
        and _committed_desktop(data) is not None
        and data.get("includeDesktop") is not False
    )


def desktop_choice_is_unknown(data: Dict[str, Any]) -> bool:
    """The capture of an earlier version stopped before it said what to do with its desktop audio."""
    return data.get("includeDesktop") is None and desktop_goes_into_mix(data)


def capture_must_be_kept(data: Dict[str, Any]) -> bool:
    """The capture holds desktop audio that is not in the finished file and not left out on purpose."""
    return data.get("keepDesktopTrack") is True and _committed_desktop(data) is not None


def _track_start(session_dir: Path, track: Dict[str, Any]) -> Optional[float]:
    """When a track's first audio arrived, by its first segment file."""
    try:
        info = (session_dir / track["segments"][0]).stat()
        created = getattr(info, "st_birthtime", None)
        if created is not None:
            return float(created)
        # The file was last written when its last audio arrived.
        frame_bytes = int(track["channels"]) * np.dtype(track["dtype"]).itemsize
        rate = int(track["sampleRate"])
        should_hold = min(int(track["committedFrames"]) * frame_bytes, full_segment_bytes(track))
        if should_hold - info.st_size > LOST_TAIL_LIMIT_S * rate * frame_bytes:
            return None  # A file that lost much of its end would seem to start later.
        return info.st_mtime - info.st_size / float(frame_bytes * rate)
    except (OSError, IndexError, KeyError, TypeError, ValueError):
        return None


def _estimated_alignment(session_dir: Path, data: Dict[str, Any]) -> Dict[str, int]:
    pads = {"desktopTrimFrames": 0, "desktopLeadingPadFrames": 0, "micLeadingPadFrames": 0}
    starts = [_track_start(session_dir, data["tracks"][name]) for name in ("mic", "desktop")]
    if None in starts:
        return pads
    earliest = data["startedAtMonotonicNs"] / 1e9 - _CLOCK_TOLERANCE_S
    offset = starts[1] - starts[0]
    if min(starts) < earliest or abs(offset) > _MAX_START_OFFSET_S:
        return pads
    pads["desktopLeadingPadFrames" if offset > 0 else "micLeadingPadFrames"] = round(abs(offset) * TARGET_RATE)
    return pads


def settle_recovered_mix(session_dir: Path, data: Dict[str, Any]) -> Dict[str, Any]:
    """What a recovery still has to write to the manifest before it can mix the tracks."""
    settled: Dict[str, Any] = {}
    if not desktop_goes_into_mix(data) or not isinstance(data["tracks"].get("mic"), dict):
        return settled
    if data.get("includeDesktop") is None:
        settled["includeDesktop"] = True
    if data.get("alignment") is None and data.get("processingProfile") in _PROFILES_ALIGNED_AT_MIX:
        settled["alignment"] = _estimated_alignment(session_dir, data)
    return settled


def segments_hold_committed_audio(session_dir: Path, data: Dict[str, Any]) -> bool:
    """True when every track still has all the audio its manifest promises."""
    try:
        for track in data["tracks"].values():
            if damaged_earlier_segment(session_dir, track):
                return False
            size = sum((session_dir / name).stat().st_size for name in track["segments"])
            if size < track["committedFrames"] * track["channels"] * np.dtype(track["dtype"]).itemsize:
                return False
    except OSError:
        return False
    return True


def track_is_unreadable(error: Exception) -> bool:
    """The track itself is damaged. A full disk or a locked file is not: a later try can work."""
    return isinstance(error, (FinalizationError, FileNotFoundError)) or (
        isinstance(error, OSError) and error.errno == errno.EIO
    )


def install_live_mix(recorder: Any) -> None:
    recorder._capture_manifest.set_live_settings_source(lambda: live_mix_settings(recorder))
