"""Forces a finished recording to disk, so the capture it was made from can be deleted."""

from __future__ import annotations

import errno
import os
import time
from pathlib import Path

# The file system has no such operation. Anything else is a disk that did not take the write.
_UNSUPPORTED = {errno.EINVAL, errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS}
_FOLDER_UNSUPPORTED = _UNSUPPORTED | {errno.EACCES, errno.EPERM}
_LOCKED_BACKOFF_S = (0.05, 0.1, 0.2, 0.4)


def sync_handle(descriptor: int) -> None:
    """Force an open file to disk. A file system that cannot do that must not stop every save."""
    try:
        os.fsync(descriptor)
    except OSError as exc:
        if exc.errno not in _UNSUPPORTED:
            raise


def _sync_file(path: Path) -> None:
    # Windows flushes only a file that is open for writing.
    with open(path, "r+b") as handle:
        sync_handle(handle.fileno())


def sync_saved_file(path: str | os.PathLike) -> None:
    """Force a file, and its name in the folder where the system allows. Raises when that fails."""
    path = Path(path)
    for delay in _LOCKED_BACKOFF_S:
        try:
            _sync_file(path)
            break
        except PermissionError:
            # A virus scanner can hold a new file for a moment.
            time.sleep(delay)
    else:
        _sync_file(path)
    sync_folder(path.parent)


def sync_folder(folder: str | os.PathLike) -> None:
    """Force the names in a folder to disk, where the system allows."""
    if os.name == "nt":
        return
    try:
        descriptor = os.open(folder, os.O_RDONLY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
    except OSError as exc:
        if exc.errno not in _FOLDER_UNSUPPORTED:
            raise
