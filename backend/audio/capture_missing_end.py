"""What a crashed capture lacks at its end when that is too much to save it without asking.

Up to 5 seconds are saved by every recovery (``capture_tracks.py``). More than that is measured here from
the manifest and the files, told to the person, and saved short only with their choice. Read-only.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Optional

from .capture_desktop_mix import desktop_goes_into_mix
from .capture_tracks import lost_end_frames, lost_end_needs_a_choice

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


def find_missing_end(session_dir: Path, data: Dict[str, Any]) -> Optional[MissingEnd]:
    """The loss that needs a choice. None when there is none, or nothing that could be saved without it.

    A finished file beside the capture was made before the last step was cut off, so there is nothing to
    choose either: the recovery takes it, or keeps both.
    """
    if data.get("state") not in _STATES_TO_SAVE:
        return None
    if any((session_dir.parent / f"{data['outputStem']}{suffix}").is_file() for suffix in (".opus", ".wav")):
        return None
    primary = data.get("primaryTrack") or "mic"
    lost_frames: Dict[str, int] = {}
    tracks = []
    seconds_left = 0.0
    asks = False
    names = [primary, *(["desktop"] if desktop_goes_into_mix(data) else [])]
    for name in names:
        track = data["tracks"].get(name)
        committed = int(track.get("committedFrames") or 0) if isinstance(track, dict) else 0
        if committed <= 0:
            continue
        lost = lost_end_frames(session_dir, track)
        if lost is None and name == primary:
            return None  # As before: a microphone with a gap, or without its files, is never saved.
        left = 0 if lost is None else committed - lost
        rate = int(track["sampleRate"])
        seconds_left = max(seconds_left, left / rate)
        if lost == 0:
            continue
        lost_frames[name] = committed - left
        state = "unreadable" if lost is None else "short" if left else "empty"
        tracks.append({"track": name, "seconds": (committed - left) / rate, "state": state})
        # A recovery saves the microphone without desktop audio that cannot be read, and keeps the capture.
        asks = asks or (lost is not None and lost_end_needs_a_choice(track, lost) and (left > 0 or name == primary))
    if not asks or seconds_left <= 0:
        return None
    return MissingEnd(lost_frames, {
        "key": ",".join(f"{name}:{frames}" for name, frames in lost_frames.items()),
        "tracks": tracks,
        "ofSeveralTracks": len(names) > 1,
        "secondsLeft": seconds_left,
    })
