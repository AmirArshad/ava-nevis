"""Old transcripts that could not be removed when a new one replaced them.

On Windows another program can hold the file. Its name and the hash of its bytes then wait in the record of the
recording (``replacedTranscripts``), and a later scan removes it. Only the file that the user agreed to lose goes:
one that was changed since, that any recording refers to, or that a file waiting to be added would take, stays for
good. So does every one of them once the list was found damaged, because it can have lost the recording that uses it.
"""

from __future__ import annotations

import stat
import sys
from pathlib import Path
from typing import Dict, List, Optional

from . import leftovers as meeting_leftovers
from .transcript_replacement import hash_bytes

FIELD = 'replacedTranscripts'


def remember(manager, meeting_id: str, path: Path, content_hash: Optional[str]) -> None:
    """Note a file that is still held. The new transcript is saved already, so a failure here only leaves the file."""
    if content_hash is None or path.parent != manager.recordings_dir.resolve(strict=False):
        return
    try:
        with manager._metadata_guard():
            meetings = manager._list_meetings_locked()
            meeting = next((item for item in meetings if item['id'] == meeting_id), None)
            if meeting is None:
                return
            known = meeting.get(FIELD) if isinstance(meeting.get(FIELD), list) else []
            meeting[FIELD] = [*known, {'name': path.name, 'sha256': content_hash}]
            manager._save_meetings_unlocked(meetings)
    except Exception as exc:
        print(f"Warning: Could not note the obsolete transcript: {exc}", file=sys.stderr)


def _would_be_taken(manager, folder: Path, path: Path, references: Dict[str, List[str]]) -> bool:
    """Whether a scan would give this text to an audio file of the same name that no recording lists yet."""
    return any(
        audio.stem.casefold() == path.stem.casefold() and not meeting_leftovers.is_used(references, folder, audio)
        for audio in manager._select_scannable_audio_files(folder)
    )


def _is_settled(manager, folder: Path, entry: object, references: Dict[str, List[str]]) -> bool:
    """Removes the file when that is safe. False when it has to wait for another scan."""
    name, content_hash = (entry.get(key) for key in ('name', 'sha256')) if isinstance(entry, dict) else (None, None)
    if not isinstance(name, str) or not name.lower().endswith('.md') or Path(name).name != name:
        return True
    path = folder / name
    try:
        if not stat.S_ISREG(path.lstat().st_mode) or meeting_leftovers.is_used(references, folder, path):
            return True
        if _would_be_taken(manager, folder, path, references):
            return True
        if hash_bytes(path.read_bytes()) == content_hash:
            path.unlink()
            print(f"Removed {name}, which a new transcript had replaced", file=sys.stderr)
    except (FileNotFoundError, ValueError):  # ValueError: a name that no system accepts
        return True
    except OSError:
        return False
    return True


def remove_left(manager, meetings: List[Dict], *, was_damaged: bool) -> None:
    """Remove what a commit had to leave. ``meetings`` is the list as it is now. Needs the metadata guard.

    Nobody waits for this, so a failure never ends the scan.
    """
    try:
        _remove_left(manager, meetings, was_damaged)
    except Exception as exc:
        print(f"Warning: Could not settle obsolete transcripts: {exc}", file=sys.stderr)


def _remove_left(manager, meetings: List[Dict], was_damaged: bool) -> None:
    waiting = [meeting for meeting in meetings if FIELD in meeting]
    if not waiting:
        return
    references = meeting_leftovers.references_by_name(meetings)
    folder = manager.recordings_dir.resolve(strict=False)
    has_changed = False
    for meeting in waiting:
        entries = meeting[FIELD] if isinstance(meeting[FIELD], list) and not was_damaged else []
        left = [entry for entry in entries if not _is_settled(manager, folder, entry, references)]
        if left and len(left) == len(entries):
            continue
        has_changed = True
        if left:
            meeting[FIELD] = left
        else:
            del meeting[FIELD]
    if has_changed:
        manager._save_meetings_unlocked(meetings)
