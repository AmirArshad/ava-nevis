"""Delete one recording: rename its files, save the list without it, then remove the renamed files.

The save is the point of no return. What fails before it is undone, and the recording stays in History.
After it the recording is gone, also when a file could not be removed yet.
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from . import delete_tx, leftovers
from .owned_files import owned_files

# On Windows a virus scanner, an editor or a player can hold a file for a moment.
_RETRIES = {"max_retries": 3, "retry_delay": 0.5}


def _remove(moved_files: List[Tuple[Path, Path, str]]) -> List[Path]:
    """Remove the renamed files. Returns those that are still there."""
    left = []
    for tombstone, _original, kind in moved_files:
        try:
            delete_tx.delete_file_with_retry(tombstone, kind, **_RETRIES)
        except RuntimeError as error:
            print(f"Warning: {error}", file=sys.stderr)
            left.append(tombstone)
    return left


def delete_recording(manager, meeting_id: str) -> Optional[Dict]:
    """None when the recording is not in the list. Raises when it could not be deleted.

    ``filesLeft`` counts the files that are still there and that a later scan removes, ``filesKept`` those
    that no scan removes, and ``filesShared`` those that stay because another recording uses them.
    """
    with manager._metadata_guard():
        meetings = manager._list_meetings_locked()
        meeting = next((item for item in meetings if item["id"] == meeting_id), None)
        if not meeting:
            return None

        # Before the first file moves, so that a scan can tell these files from older leftovers.
        leftovers.names_in_doubt(manager)
        others = [item for item in meetings if item["id"] != meeting_id]
        own, shared = owned_files(manager, meeting, others)

        moved_files: List[Tuple[Path, Path, str]] = []
        try:
            for kind, path in own:
                tombstone = delete_tx.move_file_to_tombstone(path, kind, **_RETRIES)
                if tombstone is not None:
                    moved_files.append((tombstone, path, kind))
            manager._sync_recordings_dir()
            manager._save_meetings_unlocked(others)
        except Exception:
            delete_tx.restore_moved_files(moved_files)
            raise

        left = _remove(moved_files)
        for_later = leftovers.next_scan_removes(manager, left) if left else 0
        print(f"Meeting deleted: {meeting_id}", file=sys.stderr)
        return {
            "deleted": True,
            "filesLeft": for_later,
            "filesKept": len(left) - for_later,
            "filesShared": len(shared),
        }
