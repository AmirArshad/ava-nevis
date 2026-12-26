"""Capture folders that hold audio but no manifest, for the user to decide about. Read-only.

Nobody can tell whether such a folder is a recording that lost its manifest or the rest of a discarded
one. So the clean-up keeps it, and no recovery offers it.
"""

from __future__ import annotations

import os
import stat
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional

from .capture_folders import (
    CAPTURE_CREATION_LOCK,
    CAPTURE_LOCK,
    CAPTURE_MANIFEST,
    has_no_manifest,
    is_link,
    may_hold_audio,
)

if os.name == "nt":
    import msvcrt
else:
    import fcntl


def _is_held(lock_file: Path) -> bool:
    """Whether a process holds this lock. ``FileLock`` would create the file, and delete it on Windows."""
    try:
        if not stat.S_ISREG(lock_file.lstat().st_mode):
            return False
        descriptor = os.open(lock_file, os.O_RDONLY)
    except FileNotFoundError:
        return False
    except OSError:
        return True
    try:
        # The byte and the call that ``FileLock`` uses. Closing the file gives the lock back.
        if os.name == "nt":
            msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
            msvcrt.locking(descriptor, msvcrt.LK_UNLCK, 1)
        else:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return False
    except OSError:
        return True
    finally:
        os.close(descriptor)


def _kept_files(session_dir: Path) -> Iterator[os.stat_result]:
    """Every file below the folder but the capture's own two. A link counts as one file and is not followed."""
    own = (session_dir / CAPTURE_LOCK, session_dir / f"{CAPTURE_MANIFEST}.tmp")
    for top, folders, files in os.walk(session_dir):
        links = [name for name in folders if is_link(Path(top) / name)]
        folders[:] = [name for name in folders if name not in links]  # os.walk goes into a junction.
        for name in (*files, *links):
            path = Path(top) / name
            if path not in own:
                yield path.lstat()


def _iso(modified: float) -> Optional[str]:
    try:
        text = datetime.fromtimestamp(modified, timezone.utc).isoformat(timespec="milliseconds")
    except (OSError, OverflowError, ValueError):
        return None
    return text.replace("+00:00", "Z")


def _describe(session_dir: Path) -> Dict[str, Any]:
    files = list(_kept_files(session_dir))
    newest = max((info.st_mtime for info in files), default=None)
    return {
        "folderName": session_dir.name,
        "fileCount": len(files),
        "totalBytes": sum(info.st_size for info in files),
        "newestModifiedIso": _iso(session_dir.lstat().st_mtime if newest is None else newest),
    }


def list_captures_without_manifest(recordings_dir: Path) -> List[Dict[str, Any]]:
    """Describe every ``*.capture`` folder that may hold audio and has no manifest, by name.

    Changes nothing on disk. A capture that a process uses is not listed, and nothing is listed
    in the moment in which a recorder creates a capture.
    """
    root = Path(recordings_dir)
    try:
        entries = sorted(root.iterdir(), key=lambda path: path.name)
    except OSError:
        return []
    if _is_held(root / CAPTURE_CREATION_LOCK):
        return []
    kept = []
    for entry in entries:
        try:
            if (not entry.name.lower().endswith(".capture") or is_link(entry) or not entry.is_dir()
                    or not may_hold_audio(entry)):
                continue
            described = _describe(entry)
        except OSError:
            continue  # It is being deleted.
        # The manifest is looked for last: a recorder writes it before it writes any audio.
        if not _is_held(entry / CAPTURE_LOCK) and has_no_manifest(entry):
            kept.append(described)
    return kept
