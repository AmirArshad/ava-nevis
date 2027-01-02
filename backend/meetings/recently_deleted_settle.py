"""Finishes or undoes what was cut off in Recently Deleted: a delete, a restore or a removal for good.

The list of recordings decides. See "Point of no return" in ``recently_deleted.py``. What a listed recording
refers to is never moved or removed here, whoever put it there: an earlier version may have listed the files
of a cut-off restore, and another restored recording may use the same transcript. And an entry goes only
when all it holds lies in the recordings folder, byte for byte.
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
from .leftovers import is_used, references_by_name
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

    def refers_to(self, rec_root: Path, path: Path) -> bool:
        if self._references is None:
            self._references = references_by_name(self.rows)
        return is_used(self._references, rec_root, path)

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
    if is_link(manager.metadata_file):
        return None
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


def _stored_names(items: List[Dict[str, Any]]) -> List[str]:
    return sorted(item["storedName"] for item in items)


def _is_valid_target_rel(target: Any) -> bool:
    if not isinstance(target, str) or not target or "\x00" in target or target.startswith("/"):
        return False
    if target.casefold() == "meetings.json":
        return False
    return not any(part in ("", ".", "..") for part in target.split("/"))


def _is_marker_item(item: Any) -> bool:
    if not isinstance(item, dict):
        return False
    stored, target = item.get("storedName"), item.get("targetRelativePath")
    return (
        isinstance(stored, str) and bool(stored)
        and _is_valid_target_rel(target)
        and isinstance(item.get("shared"), bool)
        and isinstance(item.get("reusedExisting", False), bool)
    )


def read_restore_marker(
    entry_dir: Path, entry: Optional[Dict[str, Any]] = None,
) -> Tuple[Optional[Dict[str, Any]], bool]:
    """Return ``(marker, exists)``. ``(None, True)`` means damaged or unreadable. Then nothing is done with it.

    With ``entry``, it must name each of the entry's own files once and no other, for their names were
    checked with it. Needed before any file of the entry is touched.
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
    if not isinstance(parsed, dict):
        return None, True
    version = parsed.get("schemaVersion")
    file_map = parsed.get("fileMap")
    if (
        isinstance(version, bool)
        or not isinstance(version, int)
        or version != ENTRY_SCHEMA_VERSION
        or not isinstance(parsed.get("restoredRow"), dict)
        or not isinstance(parsed["restoredRow"].get("id"), str)
        or not isinstance(file_map, list)
        or not all(_is_marker_item(item) for item in file_map)
        or len({item["storedName"] for item in file_map}) != len(file_map)
        or len({item["targetRelativePath"] for item in file_map}) != len(file_map)
        or entry is not None and _stored_names(file_map) != _stored_names(entry["files"])
    ):
        return None, True
    return parsed, True


# --- One entry --------------------------------------------------------------------------------------


def _remove_entry(entry_dir: Path, on_step: Step) -> None:
    removing = mark_dir_removing(entry_dir)
    emit(on_step, "entry_marked_removing")
    remove_marked_dir(removing)
    emit(on_step, "entry_removed")


Places = List[Tuple[Path, Optional[Path]]]  # (in the entry, in the recordings folder)


def _places(entry_dir: Path, rec_root: Path, items: List[Dict[str, Any]]) -> Places:
    """Where the files of an entry (``files``) or of a restore (``fileMap``) are and where they belong."""
    return [
        (
            entry_dir / item["storedName"],
            safe_child_path(rec_root, item["targetRelativePath"] if "targetRelativePath" in item else item["relativePath"]),
        )
        for item in items
    ]


def _is_blocked(places: Places) -> bool:
    """Whether another file is in the place of one that the entry holds."""
    return any(
        os.path.lexists(stored) and (target is None or os.path.lexists(target) and not same_bytes(stored, target))
        for stored, target in places
    )


def _put_in_place(places: Places, on_step: Step, *, copy: bool = False) -> None:
    for stored, target in places:
        if target is None or not os.path.lexists(stored) or os.path.lexists(target):
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        if copy:
            copy_file_durable(stored, target)
        else:
            rename_with_retry(stored, target)
        emit(on_step, "put_back_file")


def _can_finish_restore(entry_dir: Path, rec_root: Path, marker: Dict[str, Any], listed: Listed) -> bool:
    """History has the recording, and no other file is in the way of one of its own.

    An earlier version lists the audio of a cut-off restore as the same recording, and writes a transcript of
    its own that says "pending".
    """
    row = listed.by_id.get(marker["restoredRow"]["id"])
    return (
        row is not None and same_recording(row, marker["restoredRow"])
        and not _is_blocked(_places(entry_dir, rec_root, marker["fileMap"]))
    )


def _finish_restore(entry_dir: Path, rec_root: Path, marker: Dict[str, Any], on_step: Step) -> str:
    places = _places(entry_dir, rec_root, marker["fileMap"])
    _put_in_place(places, on_step)
    sync_folder(rec_root)
    if _is_blocked(places):
        return "partial_put_back"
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
            if listed.refers_to(rec_root, target):
                copy_file_durable(target, stored)
            else:
                rename_with_retry(target, stored)
        elif same_bytes(stored, target) and not listed.refers_to(rec_root, target):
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
    """Put back every file that is missing from the recordings folder, never overwriting.

    Between two disks both are there when a move is cut off. When any other file is in the way, the entry
    stays, and stays whole: then what is missing is copied.
    """
    places = _places(entry_dir, rec_root, entry["files"])
    blocked = _is_blocked(places)
    _put_in_place(places, on_step, copy=blocked)
    sync_folder(rec_root)
    if blocked:
        return "partial_put_back"
    _remove_entry(entry_dir, on_step)
    return "undone_delete"


def _holds_only_an_unfinished_entry(entry_dir: Path) -> bool:
    return all(re.fullmatch(r"\.rd\..+\.tmp", child.name) for child in entry_dir.iterdir())


def settle_entry(entry_dir: Path, rec_root: Path, listed: Listed, *, on_step: Step = None) -> Optional[str]:
    """Finish or undo what was cut off in one entry. None when nothing was, or when it is damaged.

    Raises when it cannot be read now.
    """
    if not is_valid_token(entry_dir.name) or is_link(entry_dir) or not entry_dir.is_dir():
        return None
    if _holds_only_an_unfinished_entry(entry_dir):
        remove_marked_dir(entry_dir)  # Cut off before any file moved.
        return None
    entry, reason = read_entry_file(entry_dir, entry_dir.name)
    if reason == "no-access":
        raise PermissionError(f"The entry {entry_dir.name} is in use")
    if entry is None or reason is not None:
        return None
    marker, marker_exists = read_restore_marker(entry_dir, entry)
    if marker_exists:
        if marker is None:
            if not is_link(entry_dir / RESTORE_FILENAME):
                (entry_dir / RESTORE_FILENAME).read_bytes()  # Raises when it is only in use.
            return None  # Damaged restore marker: leave untouched.
        if _can_finish_restore(entry_dir, rec_root, marker, listed):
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
    try:
        if marker_exists:
            return marker is not None and _can_finish_restore(entry_dir, rec_root, marker, listed)
        return listed.holds(entry, rec_root, entry_dir) and not _is_blocked(
            _places(entry_dir, rec_root, entry["files"]))
    except OSError:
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


def _lacks_a_file(row: Dict[str, Any]) -> bool:
    return any(
        isinstance(row.get(key), str) and row[key] and not os.path.lexists(row[key])
        for key in ("audioPath", "transcriptPath")
    )


def settle_before_delete(rd_dir: Path, rec_root: Path, listed: Listed, meeting_id: str) -> None:
    """Joins a recording that an earlier delete or restore left in two places, before it is deleted.

    Raises what stands in the way when a part of it cannot come back yet.
    """
    if not os.path.lexists(rd_dir):
        return
    rd_root = check_root_dir(rd_dir, must_exist=True)
    for token, error in settle_entries(rd_root, rec_root, listed).items():
        entry_dir = rd_root / token
        entry, _reason = read_entry_file(entry_dir, token)
        if entry is None:
            # Whose entry it is cannot be told now. It is of this recording at most when a file is missing.
            if _lacks_a_file(listed.by_id.get(meeting_id, {})):
                raise error
            continue
        marker, _exists = read_restore_marker(entry_dir, entry)
        ids = {entry["recordingId"], marker["restoredRow"]["id"] if marker else None}
        if meeting_id in ids and any(os.path.lexists(entry_dir / item["storedName"]) for item in entry["files"]):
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
