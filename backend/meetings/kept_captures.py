"""Capture folders that hold audio but no manifest, for the user to decide about. Read-only.

Nobody can tell whether such a folder is a recording that lost its manifest or the rest of a discarded
one. So the clean-up keeps it, and no recovery offers it.
"""

from __future__ import annotations

import os
import stat
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, Iterator, List, Optional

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


def is_held(lock_file: Path) -> bool:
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
    """Every file below the folder but the capture's own. A link counts as one file and is not followed."""
    own = [session_dir / name for name in (CAPTURE_LOCK, CAPTURE_MANIFEST, f"{CAPTURE_MANIFEST}.tmp")]
    for top, folders, files in os.walk(session_dir):
        links = [name for name in folders if is_link(Path(top) / name)]
        folders[:] = [name for name in folders if name not in links]  # os.walk goes into a junction.
        for name in (*files, *links):
            path = Path(top) / name
            if path not in own:
                yield path.lstat()


def iso_time(modified: float) -> Optional[str]:
    try:
        text = datetime.fromtimestamp(modified, timezone.utc).isoformat(timespec="milliseconds")
    except (OSError, OverflowError, ValueError):
        return None
    return text.replace("+00:00", "Z")


def describe_kept_files(session_dir: Path) -> Dict[str, Any]:
    files = list(_kept_files(session_dir))
    newest = max((info.st_mtime for info in files), default=None)
    return {
        "folderName": session_dir.name,
        "fileCount": len(files),
        "totalBytes": sum(info.st_size for info in files),
        "newestModifiedIso": iso_time(session_dir.lstat().st_mtime if newest is None else newest),
    }


def describe_capture_without_manifest(session_dir: Path) -> Optional[Dict[str, Any]]:
    """None when the folder has a manifest, holds no audio, is in use or is being deleted.

    The caller has made sure that no recorder is creating a capture.
    """
    try:
        if not may_hold_audio(session_dir):
            return None
        described = describe_kept_files(session_dir)
    except OSError:
        return None
    # The manifest is looked for last: a recorder writes it before it writes any audio.
    return described if not is_held(session_dir / CAPTURE_LOCK) and has_no_manifest(session_dir) else None


def capture_folders(entries: Iterable[Path]) -> List[Path]:
    """The ``*.capture`` folders among the entries, by name. A link is none."""
    return sorted(
        (entry for entry in entries
         if entry.name.lower().endswith(".capture") and not is_link(entry) and entry.is_dir()),
        key=lambda path: path.name,
    )


def list_captures_without_manifest(recordings_dir: Path) -> List[Dict[str, Any]]:
    """Describe every ``*.capture`` folder that may hold audio and has no manifest, by name.

    Changes nothing on disk. A capture that a process uses is not listed, and nothing is listed
    in the moment in which a recorder creates a capture.
    """
    root = Path(recordings_dir)
    try:
        folders = capture_folders(root.iterdir())
    except OSError:
        return []
    if is_held(root / CAPTURE_CREATION_LOCK):
        return []
    described = (describe_capture_without_manifest(folder) for folder in folders)
    return [item for item in described if item is not None]
