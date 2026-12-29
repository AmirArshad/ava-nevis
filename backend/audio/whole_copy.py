"""Copies finished audio so that half a file never stands under the name of a recording.

The library takes every ``.wav`` in the recordings folder for a recording. The copy is therefore
written under the staging name of a recovery, which the scan never imports and the next recovery of
the same capture removes, and it gets its final name only when it is whole and on the disk.
"""

from __future__ import annotations

import os
import shutil
import stat
import sys
from pathlib import Path
from typing import Optional, Tuple

from .capture_manifest import _replace_manifest_with_retry
from .disk_sync import sync_saved_file

# The staging names of a recovery, as in meetings.scan_import.
STAGING_SUFFIX = ".recovering.wav"
STAGING_SUFFIXES = (".recovering.opus", STAGING_SUFFIX)


def _size_of(path: Path) -> int:
    return os.stat(path).st_size


def clear_staging_name(path: Path) -> None:
    """Take away what an earlier try left under a name that only the app writes under.

    Writing over it instead would go through a link into another file, also through a hard link. Of a link
    only the link goes. Raises when the name cannot be freed.
    """
    if os.path.lexists(path):
        path.unlink()


FileIdentity = Tuple[int, int, int, int]


def file_identity(path: Path) -> Optional[FileIdentity]:
    """What tells this very file from any other that gets its name, or None when the disk cannot tell.

    A number is given again after its file is gone, so the size and the time of the last write count too.
    """
    info = os.lstat(path)
    if not stat.S_ISREG(info.st_mode) or not info.st_ino:
        return None
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def remove_own_file(path: Path, made: Optional[FileIdentity]) -> None:
    """Take back the file that was made here. Another one under its name stays, and so does it in any doubt.

    shortcut: a file that is swapped between the look and the delete goes, delete through a handle if that is ever seen.
    """
    try:
        if made is not None and file_identity(path) == made:
            path.unlink()
            return
    except FileNotFoundError:
        return
    except OSError as exc:
        print(f"WARNING: {path.name} could not be removed: {exc}", file=sys.stderr)
        return
    print(f"WARNING: {path.name} is not certainly the file that was made here, so it stays", file=sys.stderr)


def require_free_name(target: Path) -> None:
    """Raise FileExistsError when a recording has this name. It has one name in two formats, so both count."""
    for suffix in (".opus", ".wav"):
        other = target.with_suffix(suffix)
        if os.path.lexists(other):
            raise FileExistsError(f"{other.name} already exists")


def move_to_free_name(source: Path, target: Path) -> None:
    """Give a finished file its name, and raise FileExistsError rather than replace a recording."""
    require_free_name(target)
    if os.name == "nt":
        os.rename(source, target)  # Never replaces a file there.
        return
    try:
        os.link(source, target)
    except FileExistsError:
        raise
    except OSError:
        os.replace(source, target)  # A disk without links. The look above has to do.
        return
    source.unlink()


def copy_whole_wav(source: str | os.PathLike, target: str | os.PathLike) -> str:
    """Copy ``source`` to ``target`` and return its path. Raises when the copy is not whole.

    A file that is already there stays as it is. After a failure nothing of the copy is left; a copy
    that cannot be removed is named in the error.
    """
    source, target = Path(source), Path(target)
    # A recovery already writes under a staging name, and moves the file itself. What an earlier crash
    # left under that name goes first.
    is_staged = target.name.endswith(STAGING_SUFFIX)
    staging = target if is_staged else target.with_name(f"{target.stem}{STAGING_SUFFIX}")
    if not is_staged and os.path.lexists(target):
        raise FileExistsError(f"{target.name} already exists")
    try:
        clear_staging_name(staging)
        shutil.copy(source, staging)
        if _size_of(staging) != _size_of(source):
            raise OSError(f"The audio copy {target.name} is incomplete")
        sync_saved_file(staging)
        if not is_staged:
            _replace_manifest_with_retry(staging, target)
    except Exception as error:
        try:
            staging.unlink(missing_ok=True)
        except OSError:
            raise OSError(f"{error}. {staging.name} could not be removed.") from error
        raise
    return str(target)
