"""Forces a finished recording to disk, so the capture it was made from can be deleted."""

from __future__ import annotations

import errno
import os
import time
from pathlib import Path

# The file system has no such operation. Anything else is a disk that did not take the write.
_UNSUPPORTED = {errno.EINVAL, errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS, errno.EACCES, errno.EPERM}
_LOCKED_BACKOFF_S = (0.05, 0.1, 0.2, 0.4)


def _sync_file(path: Path) -> None:
    # Windows flushes only a file that is open for writing.
    with open(path, "r+b") as handle:
        os.fsync(handle.fileno())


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
    if os.name == "nt":
        return
    try:
        folder = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(folder)
        finally:
            os.close(folder)
    except OSError as exc:
        if exc.errno not in _UNSUPPORTED:
            raise
