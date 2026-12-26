"""The files of a ``*.capture`` folder, and the one order in which such a folder is deleted.

The manifest says what a folder is: an interrupted recording, a saved one or a discarded one. So it is
always deleted last. A clean-up that is cut off, or that meets a file in use, then leaves a folder that
the next one still understands.
"""

from __future__ import annotations

import shutil
import stat
from pathlib import Path

CAPTURE_MANIFEST = "manifest.json"
CAPTURE_LOCK = "session.lock"
# Beside the captures. Held while a recorder makes a capture folder, its lock and its manifest.
CAPTURE_CREATION_LOCK = "capture_create.lock"


def is_link(path: Path) -> bool:
    """A symbolic link, or a junction on Windows."""
    return path.is_symlink() or path.is_junction()


def has_no_manifest(session_dir: Path) -> bool:
    return not (session_dir / CAPTURE_MANIFEST).is_file()


def may_hold_audio(session_dir: Path) -> bool:
    """False only when nothing but the capture's own lock, an unfinished manifest and files without bytes is there.

    Anything that is not understood counts as audio.
    """
    try:
        for path in session_dir.iterdir():
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode):
                return True
            if info.st_size and path.name not in (CAPTURE_LOCK, f"{CAPTURE_MANIFEST}.tmp"):
                return True
    except OSError:
        return True
    return False


def delete_entry(path: Path) -> None:
    """Delete one entry of a capture folder. Of a link only the link itself goes."""
    if path.is_dir() and not is_link(path):
        shutil.rmtree(path)
    else:
        path.unlink()


def empty_capture_folder(session_dir: Path) -> bool:
    """Delete everything but the lock file, the manifest last. A link to a folder is left alone.

    False when something is left. The manifest is then still there.
    """
    if is_link(session_dir):
        return False
    everything_went = True
    try:
        for path in session_dir.iterdir():
            if path.name in (CAPTURE_MANIFEST, CAPTURE_LOCK):
                continue
            try:
                delete_entry(path)
            except FileNotFoundError:
                pass
            except OSError:
                everything_went = False
        if everything_went:
            (session_dir / CAPTURE_MANIFEST).unlink(missing_ok=True)
    except OSError:
        return False
    return everything_went


def remove_emptied_capture_folder(session_dir: Path) -> bool:
    """Delete the folder and its lock file. Windows cannot do that while the lock is held."""
    shutil.rmtree(session_dir, ignore_errors=True)
    return not session_dir.exists()
