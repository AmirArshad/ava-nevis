"""What a crashed capture lacks at its end when that is too much to save it without asking.

Up to 5 seconds are saved by every recovery (``capture_tracks.py``). More than that is measured here from
the manifest and the files, told to the person, and saved short only with their choice. Read-only.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .capture_alignment import finished_length
from .capture_desktop_mix import desktop_goes_into_mix, settle_recovered_mix
from .capture_tracks import TARGET_RATE, lost_end_frames, lost_end_needs_a_choice

# A complete capture is being deleted, so files that are gone say nothing about a loss.
_STATES_TO_SAVE = ("recording", "finalizing", "error")


@dataclass(frozen=True)
class MissingEnd:
    lost_frames: Dict[str, int]
    # For the page: `key` names exactly this loss, and a choice is only good for the loss it was made for.
    described: Dict[str, Any]

    @property
    def key(self) -> str:
        return self.described["key"]


def _heard_in_the_file(
    data: Dict[str, Any], primary: str, lost_by_track: Dict[str, Optional[int]]
) -> Dict[str, Tuple[float, float]]:
    """From where to where the finished file would hold audio of each track, in frames of TARGET_RATE.

    By the rules of the mix (``_align_capture_tracks``). Desktop audio before the recording began, or after
    the end of the file, is not in it and must not be offered.
    """
    # Desktop audio that cannot be read is left out, and the places with it.
    mixes_desktop = primary != "desktop" and lost_by_track.get("desktop") is not None
    alignment = (data.get("alignment") or {}) if mixes_desktop else {}
    trim = int(alignment.get("desktopTrimFrames") or 0)
    starts = {
        "mic": int(alignment.get("micLeadingPadFrames") or 0),
        "desktop": int(alignment.get("desktopLeadingPadFrames") or 0),
    }
    left: Dict[str, float] = {}
    ends = {"mic": 0.0, "desktop": 0.0}
    for name, lost in lost_by_track.items():
        track = data["tracks"][name]
        committed, rate = int(track["committedFrames"]), int(track["sampleRate"])
        trimmed = trim if name == "desktop" else 0
        left[name] = 0.0 if lost is None else max(0.0, (committed - lost) * TARGET_RATE / rate - trimmed)
        if lost is not None:
            ends[name] = starts[name] + max(0.0, committed * TARGET_RATE / rate - trimmed)
    file_end = finished_length(
        ends["mic"], ends["desktop"], TARGET_RATE, mic_end_is_lost=bool(lost_by_track.get("mic")))
    return {name: (starts[name], max(starts[name], min(starts[name] + frames, file_end)))
            for name, frames in left.items()}


def _length_together(spans: List[Tuple[float, float]]) -> float:
    """How much of the file has audio in it. What both tracks hold counts once."""
    length = reached = 0.0
    for start, end in sorted(spans):
        length += max(0.0, end - max(start, reached))
        reached = max(reached, end)
    return length


def find_missing_end(session_dir: Path, data: Dict[str, Any]) -> Optional[MissingEnd]:
    """The loss that needs a choice. None when there is none, or nothing that could be saved without it.

    A finished file beside the capture was made before the last step was cut off, so there is nothing to
    choose either: the recovery takes it, or keeps both.
    """
    if data.get("state") not in _STATES_TO_SAVE:
        return None
    if any((session_dir.parent / f"{data['outputStem']}{suffix}").is_file() for suffix in (".opus", ".wav")):
        return None
    # What the recovery would write first. A capture of v0.5.2 or earlier has no places of its own.
    data = {**data, **settle_recovered_mix(session_dir, data)}
    primary = data.get("primaryTrack") or "mic"
    names = [primary, *(["desktop"] if desktop_goes_into_mix(data) else [])]
    lost_by_track: Dict[str, Optional[int]] = {}
    for name in names:
        track = data["tracks"].get(name)
        if isinstance(track, dict) and int(track.get("committedFrames") or 0) > 0:
            lost_by_track[name] = lost_end_frames(session_dir, track)
    if lost_by_track.get(primary, 0) is None:
        return None  # As before: a microphone with a gap, or without its files, is never saved.
    heard = _heard_in_the_file(data, primary, lost_by_track)

    lost_frames: Dict[str, int] = {}
    tracks = []
    asks = False
    for name, lost in lost_by_track.items():
        if lost == 0:
            continue
        track = data["tracks"][name]
        committed = int(track["committedFrames"])
        left = 0 if lost is None else committed - lost
        lost_frames[name] = committed - left
        state = "unreadable" if lost is None else "short" if left else "empty"
        tracks.append({"track": name, "seconds": (committed - left) / int(track["sampleRate"]), "state": state})
        # A recovery saves the microphone without desktop audio that cannot be read, and keeps the capture.
        start, end = heard[name]
        asks = asks or (
            lost is not None and lost_end_needs_a_choice(track, lost) and (end > start or name == primary)
        )
    seconds_left = _length_together(list(heard.values())) / TARGET_RATE
    if not asks or seconds_left <= 0:
        return None
    return MissingEnd(lost_frames, {
        "key": ",".join(f"{name}:{frames}" for name, frames in lost_frames.items()),
        "tracks": tracks,
        "ofSeveralTracks": len(names) > 1,
        "secondsLeft": seconds_left,
    })
