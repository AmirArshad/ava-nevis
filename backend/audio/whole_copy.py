"""Copies finished audio so that half a file never stands under the name of a recording.

The library takes every ``.wav`` in the recordings folder for a recording. The copy is therefore
written under the staging name of a recovery, which the scan never imports and the next recovery of
the same capture removes, and it gets its final name only when it is whole and on the disk.
"""

from __future__ import annotations

import os
import shutil
from pathlib import Path

from .capture_manifest import _replace_manifest_with_retry
from .disk_sync import sync_saved_file

# One of the staging names in meetings.scan_import and capture_recovery.
STAGING_SUFFIX = ".recovering.wav"


def _size_of(path: Path) -> int:
    return os.stat(path).st_size


def copy_whole_wav(source: str | os.PathLike, target: str | os.PathLike) -> str:
    """Copy ``source`` to ``target`` and return its path. Raises when the copy is not whole.

    A file that is already there stays as it is. After a failure nothing of the copy is left; a copy
    that cannot be removed is named in the error.
    """
    source, target = Path(source), Path(target)
    # A recovery already writes under a staging name, and moves the file itself. What an earlier crash
    # left under that name is written over.
    is_staged = target.name.endswith(STAGING_SUFFIX)
    staging = target if is_staged else target.with_name(f"{target.stem}{STAGING_SUFFIX}")
    if not is_staged and os.path.lexists(target):
        raise FileExistsError(f"{target.name} is already there")
    try:
        shutil.copy(source, staging)
        if _size_of(staging) != _size_of(source):
            raise OSError(f"The copy of the audio as {target.name} is not whole")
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
