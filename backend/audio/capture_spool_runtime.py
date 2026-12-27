"""What a recorder adds to its result."""

from __future__ import annotations

def with_transcription_selection(payload: dict, selection) -> dict:
    """Copy a recorder result and attach the capture-time selection when present."""
    if not selection:
        return payload
    copied = dict(payload)
    copied["transcriptionSelection"] = selection
    return copied
