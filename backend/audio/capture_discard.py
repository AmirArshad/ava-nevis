"""Throws a capture away when its "discarded" mark cannot be written, as on a full disk.

The user has confirmed the discard, so the audio goes first and the manifest last. Files of the
primary track go before the others: a recovery fails without them, while it would save a capture
that only misses its desktop audio. As soon as a deleted file has made room, the mark is tried again.
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import time
from pathlib import Path
from typing import TYPE_CHECKING, List

from .capture_manifest import (
    CAPTURE_DIR_SUFFIX,
    MANIFEST_FILENAME,
    SESSION_LOCK_FILENAME,
    discard_capture_session,
)
from .disk_sync import sync_handle

if TYPE_CHECKING:
    from .capture_manifest import CaptureManifestCoordinator

# Another program, such as a virus scanner, can hold a file for a moment.
_LOCKED_BACKOFF_S = (0.05, 0.1, 0.2)
_SAME_CAPTURE = ("outputStem", "startedAtMonotonicNs", "startedAtIso")


class CaptureDiscardError(RuntimeError):
    """Audio of a discarded recording is left. The message is shown to the user as it is.

    ``untouched``: the folder was not shown to be this capture, so nobody is told to delete it.
    """

    def __init__(self, folder_name: str, *, untouched: bool = False) -> None:
        super().__init__(
            f'The recording could not be fully deleted. "{folder_name}" in your recordings folder was left as it is.'
            if untouched else
            f'The recording could not be fully deleted. Delete "{folder_name}" from your recordings folder.'
        )


def cancel_failure_message(first: Exception, second: Exception) -> str:
    """What a recorder answers when a cancel failed and its second try failed too."""
    for error in (first, second):
        if isinstance(error, CaptureDiscardError):
            return str(error)
    return f"Recorder failed: {first}; cancel also failed: {second}"


def discard_unmarked_capture(coordinator: CaptureManifestCoordinator) -> None:
    """Delete a capture whose lock ``coordinator`` holds. Raises only when audio is left.

    The caller has closed the audio files: Windows does not delete an open one.
    """
    session_dir = Path(coordinator.session_dir)
    try:
        if not os.path.lexists(session_dir) and session_dir.parent.is_dir():
            return
        if not _is_this_capture(coordinator):
            raise CaptureDiscardError(session_dir.name, untouched=True)
        if not _delete_audio(coordinator):
            raise CaptureDiscardError(session_dir.name)
        if not _remove(session_dir / MANIFEST_FILENAME):
            _mark(coordinator)
            return
    finally:
        coordinator.close()
    # Only the lock file is left. Windows cannot delete it while it is held.
    discard_capture_session(session_dir)


def _is_this_capture(coordinator: CaptureManifestCoordinator) -> bool:
    """The folder has the name of this capture, holds its manifest and is no link to elsewhere."""
    session_dir = Path(coordinator.session_dir)
    data = coordinator.to_dict()
    try:
        if session_dir.name != f"{data['outputStem']}{CAPTURE_DIR_SUFFIX}":
            return False
        if session_dir.resolve(strict=True) != session_dir.parent.resolve(strict=True) / session_dir.name:
            return False
        manifest = session_dir / MANIFEST_FILENAME
        if manifest.is_symlink():
            return False
        saved = json.loads(_read_held_file(manifest))
        return all(saved[key] == data[key] for key in _SAME_CAPTURE)
    except (OSError, ValueError, KeyError, TypeError):
        return False


def _read_held_file(path: Path) -> str:
    """The text of a file that another program may hold for a moment."""
    for delay in _LOCKED_BACKOFF_S:
        try:
            return path.read_text(encoding="utf-8")
        except PermissionError:
            time.sleep(delay)
    return path.read_text(encoding="utf-8")


def _delete_audio(coordinator: CaptureManifestCoordinator) -> bool:
    """Delete everything but the manifest and the lock. False when something is left."""
    session_dir = Path(coordinator.session_dir)
    primary = coordinator.to_dict().get("primaryTrack") or "mic"
    kept = (MANIFEST_FILENAME, f"{MANIFEST_FILENAME}.tmp", SESSION_LOCK_FILENAME)
    try:
        audio = sorted(
            (path for path in session_dir.iterdir() if path.name not in kept),
            key=lambda path: (not path.name.startswith(f"{primary}_"), path.name),
        )
    except OSError as exc:
        print(f"Warning: Could not read the discarded capture: {exc}", file=sys.stderr)
        return False
    left: List[Path] = []
    marked = False
    for path in audio:
        if not _remove(path):
            left.append(path)
        elif not marked:
            marked = _mark_again(coordinator)
    if left and not marked:
        _mark(coordinator)
    return not left


def _remove(path: Path) -> bool:
    """Delete one entry of the capture folder. Of a link only the link itself goes."""
    for delay in (*_LOCKED_BACKOFF_S, None):
        try:
            if path.is_dir() and not path.is_symlink() and not path.is_junction():
                shutil.rmtree(path)
            else:
                os.unlink(path)
            return True
        except FileNotFoundError:
            return True
        except OSError as exc:
            if delay is None or not isinstance(exc, PermissionError):
                print(f"Warning: Could not delete {path.name}: {exc}", file=sys.stderr)
                return False
            time.sleep(delay)
    return False


def _mark_again(coordinator: CaptureManifestCoordinator) -> bool:
    try:
        coordinator.set_state("discarded")
        return True
    except Exception:  # noqa: BLE001 - the audio still has to go
        return False


def _mark(coordinator: CaptureManifestCoordinator) -> None:
    """Mark what is left, so that it is never offered and the next clean-up deletes it."""
    if _mark_again(coordinator):
        return
    try:
        _mark_in_place(coordinator)
    except OSError as exc:
        print(f"Warning: Could not mark the rest of the capture as discarded: {exc}", file=sys.stderr)


def _mark_in_place(coordinator: CaptureManifestCoordinator) -> None:
    """Overwrite the manifest where it is. A crash can damage it, but it describes no recording any more.

    This needs no new file, and works on Windows while another program reads the manifest.
    """
    payload = json.dumps({**coordinator.to_dict(), "state": "discarded"}, indent=2, sort_keys=True) + "\n"
    with open(Path(coordinator.session_dir) / MANIFEST_FILENAME, "r+b") as handle:
        handle.write(payload.encode("utf-8"))
        handle.truncate()
        handle.flush()
        sync_handle(handle.fileno())
