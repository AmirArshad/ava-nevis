"""Finishes or undoes what was cut off in Recently Deleted: a delete, a restore or a removal for good.

The list of recordings decides. See "Point of no return" in ``recently_deleted.py``. What a listed recording
refers to is never moved or removed here, whoever put it there: an earlier version may have listed the files
of a cut-off restore, and another restored recording may use the same transcript.
"""

from __future__ import annotations

import json
import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from audio.disk_sync import sync_folder
from . import recording_file_names as file_names
from . import store as meeting_store
from .leftovers import is_referenced, references_by_name
from .recently_deleted_io import (
    ENTRY_SCHEMA_VERSION,
    RESTORE_FILENAME,
    check_root_dir,
    copy_file_durable,
    is_link,
    is_removing_name,
    is_valid_token,
    mark_dir_removing,
    read_entry_file,
    recordings_root,
    remove_marked_dir,
    remove_unfinished_writes,
    rename_with_retry,
    safe_child_path,
    same_bytes,
    unlink_with_retry,
)

SETTLE_STEPS = (
    "put_back_file",
    "undo_restore_file",
    "entry_marked_removing",
    "entry_removed",
)

Step = Optional[Callable[[str], None]]


def emit(on_step: Step, step: str) -> None:
    if on_step is not None:
        on_step(step)


class Listed:
    """What the list of recordings says. The first of two rows with the same ID counts."""

    def __init__(self, rows: List[Dict[str, Any]]):
        self.rows = rows
        self._references: Optional[Dict[str, List[str]]] = None
        self.by_id: Dict[str, Dict[str, Any]] = {}
        for row in rows:
            if isinstance(row.get("id"), str):
                self.by_id.setdefault(row["id"], row)

    def refers_to(self, path: Path) -> bool:
        if self._references is None:
            self._references = references_by_name(self.rows)
        return is_referenced(self._references, path)

    def holds(self, entry: Dict[str, Any], rec_root: Path, entry_dir: Path) -> bool:
        """Whether the entry's own recording is listed, and not a new one that was given its ID."""
        row = self.by_id.get(entry["recordingId"])
        return row is not None and _is_same_recording_for_delete(row, entry, rec_root, entry_dir)

    def lacks_audio_of(self, entry: Dict[str, Any], rec_root: Path) -> bool:
        """Whether a listed recording with this ID and audio name has no audio. Then the entry may hold it."""
        row = self.by_id.get(entry["recordingId"])
        name, kept_name = (_audio_name(item) for item in (row or {}, entry["row"]))
        if not name or name != kept_name:
            return False
        return not os.path.lexists(rec_root / name) and not os.path.lexists(row["audioPath"])


def load_listed(manager) -> Optional[Listed]:
    """The list, or None when it is missing or damaged and so decides nothing."""
    try:
        library = meeting_store.read_library(manager)
    except (FileNotFoundError, OSError):
        return None
    return Listed(library.rows) if library.readable and not library.problem else None


def _audio_name(row: Dict[str, Any]) -> str:
    path = row.get("audioPath")
    return file_names.file_name_of(path).casefold() if isinstance(path, str) and path else ""


def same_recording(listed: Dict[str, Any], expected: Dict[str, Any]) -> bool:
    """Whether both rows describe the same recording, not a reused ID.

    A new recording cannot have the date and the audio name of an old one, so the length says nothing more.
    """
    if listed.get("id") != expected.get("id"):
        return False
    if _audio_name(expected) and _audio_name(listed) != _audio_name(expected):
        return False
    dates = [row.get("date") for row in (listed, expected)]
    return not all(isinstance(date, str) and date for date in dates) or dates[0] == dates[1]


def _is_same_recording_for_delete(
    listed: Dict[str, Any], entry: Dict[str, Any], recordings_dir: Path, entry_dir: Path,
) -> bool:
    if not same_recording(listed, entry["row"]):
        return False
    # If a non-shared audio file is present in BOTH places with different size, a new recording
    # took the same name after a downgrade.
    for item in entry["files"]:
        if item["shared"] or item["kind"] != "audio":
            continue
        target = safe_child_path(recordings_dir, item["relativePath"])
        stored = entry_dir / item["storedName"]
        if target is not None and os.path.lexists(target) and os.path.lexists(stored):
            try:
                if target.stat().st_size != stored.stat().st_size:
                    return False
            except OSError:
                return False
    return True


# --- ``restore.json`` -------------------------------------------------------------------------------


def _is_marker_item(item: Any, stored_names: Optional[Set[str]]) -> bool:
    if not isinstance(item, dict):
        return False
    stored, target = item.get("storedName"), item.get("targetRelativePath")
    return (
        isinstance(stored, str)
        and (stored_names is None or stored in stored_names)
        and isinstance(target, str) and target.casefold() != "meetings.json"
        and isinstance(item.get("shared"), bool)
        and isinstance(item.get("reusedExisting", False), bool)
    )


def read_restore_marker(
    entry_dir: Path, entry: Optional[Dict[str, Any]] = None,
) -> Tuple[Optional[Dict[str, Any]], bool]:
    """Return ``(marker, exists)``. ``(None, True)`` means damaged or unreadable. Then nothing is done with it.

    With ``entry``, each file in it must be one of the entry's own, whose names were checked with it. Needed
    before any file of the entry is touched.
    """
    marker_path = entry_dir / RESTORE_FILENAME
    if not os.path.lexists(marker_path):
        return None, False
    if is_link(marker_path):
        return None, True
    try:
        parsed = json.loads(marker_path.read_bytes().decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError, RecursionError):
        return None, True
    stored_names = {item["storedName"] for item in entry["files"]} if entry else None
    if (
        not isinstance(parsed, dict)
        or parsed.get("schemaVersion") != ENTRY_SCHEMA_VERSION
        or not isinstance(parsed.get("restoredRow"), dict)
        or not isinstance(parsed["restoredRow"].get("id"), str)
        or not isinstance(parsed.get("fileMap"), list)
        or not all(_is_marker_item(item, stored_names) for item in parsed["fileMap"])
    ):
        return None, True
    return parsed, True


# --- One entry --------------------------------------------------------------------------------------


def _remove_entry(entry_dir: Path, on_step: Step) -> None:
    removing = mark_dir_removing(entry_dir)
    emit(on_step, "entry_marked_removing")
    remove_marked_dir(removing)
    emit(on_step, "entry_removed")


def _finish_restore(entry_dir: Path, rec_root: Path, marker: Dict[str, Any], on_step: Step) -> str:
    for item in marker["fileMap"]:
        if item.get("reusedExisting"):
            continue
        stored = entry_dir / item["storedName"]
        target = safe_child_path(rec_root, item["targetRelativePath"])
        if not os.path.lexists(stored):
            continue
        if target is None or os.path.lexists(target):
            if item["shared"] or (target is not None and same_bytes(stored, target)):
                continue
            return "kept_restore"  # Another file is in the way. This one is not removed for it.
        target.parent.mkdir(parents=True, exist_ok=True)
        if item["shared"]:
            copy_file_durable(stored, target)
        else:
            rename_with_retry(stored, target, allow_overwrite=False)
    sync_folder(rec_root)
    _remove_entry(entry_dir, on_step)
    return "finished_restore"


def _undo_restore(
    entry_dir: Path, rec_root: Path, entry: Dict[str, Any], marker: Dict[str, Any], listed: Listed, on_step: Step,
) -> str:
    elsewhere = False
    for item in marker["fileMap"]:
        if item.get("reusedExisting"):
            continue
        stored = entry_dir / item["storedName"]
        target = safe_child_path(rec_root, item["targetRelativePath"])
        if target is None or not os.path.lexists(target):
            elsewhere = elsewhere or target is None
            continue
        elsewhere = True
        if not os.path.lexists(stored):
            if item["shared"]:
                continue
            if listed.refers_to(target):
                copy_file_durable(target, stored)
            else:
                rename_with_retry(target, stored, allow_overwrite=False)
        elif same_bytes(stored, target) and not listed.refers_to(target):
            unlink_with_retry(target)  # A copy that the restore made.
        else:
            continue
        emit(on_step, "undo_restore_file")
    sync_folder(entry_dir)
    sync_folder(rec_root)
    if entry["files"] and not elsewhere and not any(
        os.path.lexists(entry_dir / item["storedName"]) for item in entry["files"]
    ):
        # The restore had been finished, and the recording was deleted again since. Nothing is kept here.
        _remove_entry(entry_dir, on_step)
        return "emptied"
    unlink_with_retry(entry_dir / RESTORE_FILENAME)
    sync_folder(entry_dir)
    return "undone_restore"


def _undo_delete(entry_dir: Path, rec_root: Path, entry: Dict[str, Any], on_step: Step) -> str:
    """Put back every non-shared file that is missing from the recordings folder, never overwriting."""
    all_own_back = True
    for item in entry["files"]:
        if item["shared"]:
            continue
        stored = entry_dir / item["storedName"]
        if not os.path.lexists(stored):
            continue
        target = safe_child_path(rec_root, item["relativePath"])
        if target is None:
            all_own_back = False
            continue
        if os.path.lexists(target):
            # Between two disks both are there when a move is cut off. Any other file in the way stays,
            # and this one is kept in the entry.
            if not same_bytes(stored, target):
                all_own_back = False
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        rename_with_retry(stored, target, allow_overwrite=False)
        emit(on_step, "put_back_file")

    sync_folder(rec_root)
    if all_own_back:
        _remove_entry(entry_dir, on_step)
        return "undone_delete"
    return "partial_put_back"


def _holds_only_an_unfinished_entry(entry_dir: Path) -> bool:
    return all(re.fullmatch(r"\.rd\..+\.tmp", child.name) for child in entry_dir.iterdir())


def settle_entry(entry_dir: Path, rec_root: Path, listed: Listed, *, on_step: Step = None) -> Optional[str]:
    """Finish or undo what was cut off in one entry. None when nothing was, or when it cannot be judged."""
    if not is_valid_token(entry_dir.name) or is_link(entry_dir) or not entry_dir.is_dir():
        return None
    if _holds_only_an_unfinished_entry(entry_dir):
        remove_marked_dir(entry_dir)  # Cut off before any file moved.
        return None
    entry, reason = read_entry_file(entry_dir, entry_dir.name)
    if entry is None or reason is not None:
        return None
    marker, marker_exists = read_restore_marker(entry_dir, entry)
    if marker_exists:
        if marker is None:
            return None  # Damaged restore marker: leave untouched.
        row = listed.by_id.get(marker["restoredRow"]["id"])
        if row is not None and same_recording(row, marker["restoredRow"]):
            return _finish_restore(entry_dir, rec_root, marker, on_step)
        return _undo_restore(entry_dir, rec_root, entry, marker, listed, on_step)
    if listed.holds(entry, rec_root, entry_dir):
        return _undo_delete(entry_dir, rec_root, entry, on_step)
    return None


# --- What an entry holds ----------------------------------------------------------------------------


@dataclass
class KeptFiles:
    """The files of an entry that exist: in the entry, or in the recordings folder during a cut-off restore."""

    count: int
    kinds: Set[str]


def kept_files(entry_dir: Path, entry: Dict[str, Any], rec_root: Optional[Path]) -> KeptFiles:
    marker, _exists = read_restore_marker(entry_dir, entry)
    targets = {item["storedName"]: item["targetRelativePath"] for item in marker["fileMap"]} if marker and rec_root else {}
    kinds = []
    for item in entry["files"]:
        places = [entry_dir / item["storedName"]]
        if item["storedName"] in targets:
            places.append(safe_child_path(rec_root, targets[item["storedName"]]))
        if any(place is not None and place.is_file() and not is_link(place) for place in places):
            kinds.append(item["kind"])
    return KeptFiles(len(kinds), set(kinds))


def goes_back_to_history(entry_dir: Path, entry: Dict[str, Any], rec_root: Path, listed: Listed) -> bool:
    """Whether the next settling ends this entry, because History has the recording. Changes nothing."""
    marker, marker_exists = read_restore_marker(entry_dir, entry)
    if marker_exists:
        return marker is not None and any(same_recording(row, marker["restoredRow"]) for row in listed.rows)
    if not listed.holds(entry, rec_root, entry_dir):
        return False
    for item in entry["files"]:
        stored = entry_dir / item["storedName"]
        if item["shared"] or not os.path.lexists(stored):
            continue
        target = safe_child_path(rec_root, item["relativePath"])
        try:
            if target is None or (os.path.lexists(target) and not same_bytes(stored, target)):
                return False  # Another file is in its place.
        except OSError:
            return False
    return True


def _splits_a_recording(entry_dir: Path, rec_root: Path) -> bool:
    """Whether the entry holds a file that is missing where it belongs in the recordings folder."""
    entry, _reason = read_entry_file(entry_dir, entry_dir.name)
    if entry is None:
        return False
    marker, _exists = read_restore_marker(entry_dir, entry)
    places = (
        [(item["storedName"], item["targetRelativePath"]) for item in marker["fileMap"]] if marker
        else [(item["storedName"], item["relativePath"]) for item in entry["files"]]
    )
    for stored_name, relative_path in places:
        target = safe_child_path(rec_root, relative_path)
        if os.path.lexists(entry_dir / stored_name) and (target is None or not os.path.lexists(target)):
            return True
    return False


# --- All entries ------------------------------------------------------------------------------------


def settle_entries(
    rd_root: Path, rec_root: Path, listed: Listed, *, on_step: Step = None, counts: Optional[Dict[str, int]] = None,
) -> Dict[str, Exception]:
    """Settle every entry under the library lock. Returns what went wrong, by token. An empty list decides nothing."""
    failed: Dict[str, Exception] = {}
    if not listed.rows:
        return failed
    names = {
        "undone_delete": "undoneDeletes", "finished_restore": "finishedRestores", "undone_restore": "undoneRestores",
    }
    try:
        children = sorted(rd_root.iterdir(), key=lambda path: path.name)
    except OSError:
        return failed
    for child in children:
        try:
            outcome = settle_entry(child, rec_root, listed, on_step=on_step)
        except Exception as error:
            # One file in use, or one entry that is not as it should be, stops neither the others nor the
            # scan. The next scan tries again.
            print(f"Warning: Could not settle a recording in Recently Deleted yet: {error}", file=sys.stderr)
            failed[child.name] = error
            continue
        if counts is not None and outcome in names:
            counts[names[outcome]] += 1
    return failed


def settle_before_delete(rd_dir: Path, rec_root: Path, listed: Optional[Listed], meeting_id: str) -> None:
    """Joins a recording that an earlier delete or restore left in two places, before it is deleted.

    Raises what stands in the way when a part of it cannot come back yet.
    """
    if listed is None or not os.path.lexists(rd_dir):
        return
    rd_root = check_root_dir(rd_dir, must_exist=True)
    for token, error in settle_entries(rd_root, rec_root, listed).items():
        entry, _reason = read_entry_file(rd_root / token, token)
        marker, _exists = read_restore_marker(rd_root / token, entry) if entry else (None, False)
        ids = {entry["recordingId"] if entry else None, marker["restoredRow"]["id"] if marker else None}
        if meeting_id in ids and _splits_a_recording(rd_root / token, rec_root):
            raise error


def cleanup_removing_dirs(rd_root: Path) -> int:
    """Finish deleting any ``.<token>.removing`` folders. Returns total files still left."""
    files_left = 0
    try:
        children = sorted(rd_root.iterdir(), key=lambda p: p.name)
    except OSError:
        return 0
    for child in children:
        if is_removing_name(child.name) and not is_link(child) and child.is_dir():
            files_left += remove_marked_dir(child)
    return files_left


def settle_recently_deleted(manager, recently_deleted_dir: Path, *, on_step: Step = None) -> Dict[str, int]:
    """Reconcile any interrupted delete, restore or permanent removal under the library lock.

    A damaged or empty ``meetings.json`` decides nothing and moves nothing.
    Safe to run repeatedly and safe to be cut off at any step.
    """
    counts = {"undoneDeletes": 0, "finishedRestores": 0, "undoneRestores": 0, "removingFilesLeft": 0}
    rd_dir = Path(recently_deleted_dir)
    if not os.path.lexists(rd_dir):
        return counts
    with manager._metadata_guard():
        try:
            rd_root = check_root_dir(rd_dir, must_exist=True)
            rec_root = recordings_root(manager.recordings_dir)
        except OSError:
            return counts
        counts["removingFilesLeft"] = cleanup_removing_dirs(rd_root)
        remove_unfinished_writes(rec_root, rd_root)
        listed = load_listed(manager)
        if listed is not None:
            settle_entries(rd_root, rec_root, listed, on_step=on_step, counts=counts)
    return counts


def names_of_unsettled_restores(recently_deleted_dir: Path) -> Set[str]:
    """The names in the recordings folder that a cut-off restore has put there or will put there, in lower case.

    While the list is empty nothing settles such a restore. Its files are no new recordings.
    """
    names: Set[str] = set()
    try:
        children = list(Path(recently_deleted_dir).iterdir())
    except OSError:
        return names
    for child in children:
        if not is_valid_token(child.name) or is_link(child):
            continue
        marker, _exists = read_restore_marker(child)
        for item in marker["fileMap"] if marker else ():
            if not item.get("reusedExisting"):
                names.add(Path(item["targetRelativePath"]).name.casefold())
    return names
