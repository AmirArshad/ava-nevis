"""Forces a finished recording to disk, so the capture it was made from can be deleted.

On macOS fsync can leave data in the cache of the drive, where a power cut loses it. A finished file
is therefore also flushed out of that cache. The flush of a running recording stays plain.
"""

from __future__ import annotations

import errno
import os
import sys
import time
from pathlib import Path

# The file system has no such operation. Anything else is a disk that did not take the write.
_UNSUPPORTED = {errno.EINVAL, errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS}
_FOLDER_UNSUPPORTED = _UNSUPPORTED | {errno.EACCES, errno.EPERM}
# fcntl(2) of macOS names only HFS, FAT, UDF and APFS. ENOTTY is the answer to an unknown request.
_FULL_FLUSH_UNSUPPORTED = _UNSUPPORTED | {errno.ENOTTY}
_LOCKED_BACKOFF_S = (0.05, 0.1, 0.2, 0.4)


def sync_handle(descriptor: int) -> None:
    """Force an open file to disk. A file system that cannot do that must not stop every save."""
    try:
        os.fsync(descriptor)
    except OSError as exc:
        if exc.errno not in _UNSUPPORTED:
            raise


def flush_drive_cache(descriptor: int) -> None:
    """After a plain flush: on macOS, force the data out of the cache of the drive as well.

    A disk or file system without that operation keeps the plain flush. A lost write raises.
    """
    if sys.platform != "darwin":
        return
    import fcntl  # Windows has no such module.

    try:
        fcntl.fcntl(descriptor, fcntl.F_FULLFSYNC)
    except OSError as exc:
        if exc.errno not in _FULL_FLUSH_UNSUPPORTED:
            raise


def sync_finished_handle(descriptor: int) -> None:
    """Like ``sync_handle``, for a file that replaces what is deleted next."""
    sync_handle(descriptor)
    flush_drive_cache(descriptor)


def _sync_file(path: Path) -> None:
    # Windows flushes only a file that is open for writing.
    with open(path, "r+b") as handle:
        sync_finished_handle(handle.fileno())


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
            flush_drive_cache(descriptor)
        finally:
            os.close(descriptor)
    except OSError as exc:
        if exc.errno not in _FOLDER_UNSUPPORTED:
            raise
