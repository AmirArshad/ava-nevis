"""What each track of a capture writes, for the recording time left that Electron shows."""

from __future__ import annotations

from typing import Any, Dict

from .track_spool import frame_byte_size


def track_bytes_per_second(manifest: Any) -> Dict[str, int]:
    """The raw bytes per second of each track. Empty when unknown: a recording never fails for it."""
    try:
        return {
            name: int(track["sampleRate"]) * frame_byte_size(int(track["channels"]), track["dtype"])
            for name, track in manifest.to_dict()["tracks"].items()
        }
    except Exception:
        return {}
