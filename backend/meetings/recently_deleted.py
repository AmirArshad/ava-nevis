"""Recently Deleted storage for AvaNevis desktop (30-day retention).

Storage layout
--------------
``recently-deleted/`` lives beside ``recordings/`` (never inside it). Each deleted recording has one
sub-folder named by a random 12-character ``[a-z0-9]`` token (never derived from the title or ID):

    recently-deleted/
        clock.json                # latestSeenAt, earlierSince, dueFirstSeen, clockStart
        <token>/
            entry.json            # schemaVersion: 1, record word-for-word, file map, deletedAt (UTC)
            restore.json          # present only while a restore is in flight
            1.opus                # short stored file names (Windows MAX_PATH safety)
            2.md
        .<token>.removing/        # renamed entry being permanently deleted (never listed again)

Entry format (``entry.json``, ``schemaVersion = 1``)
----------------------------------------------------
- ``schemaVersion``: integer ``1``. Higher integers are treated as ``newer-version`` and left alone.
- ``token``: folder name (8..12 chars of ``[a-z0-9]``).
- ``recordingId``: the recording's ``id`` at deletion time.
- ``deletedAt``: UTC ISO-8601 timestamp with millisecond precision and ``Z`` suffix.
- ``files``: list of ``{realName, relativePath, storedName, kind, sizeBytes, shared, sha256?}``.
  ``sha256`` is stored for ``shared`` files so restore reuses the original only when bytes still match.
- ``row``: the ``meetings.json`` record word-for-word, including unknown keys.
- ``rowFingerprint``: ``sha256:<hex>`` of canonical JSON of ``row``.

All JSON writes use a temporary file in the same folder, ``os.fsync``, ``flush_drive_cache``
(``F_FULLFSYNC`` on macOS), atomic rename and parent-directory sync.

Point of no return and crash settlement
---------------------------------------
- **Delete (move in):** ``entry.json`` is flushed, shared files are copied and flushed, owned files
  are moved by rename, and then ``meetings.json`` is saved without the row. That save is the point
  of no return. Before it, ``settle`` sees the row still listed in ``meetings.json`` (with no
  ``restore.json``) and puts the files back; after it, the entry stays in Recently Deleted.
- **Restore:** ``restore.json`` is flushed with the planned ``restoredRow`` and ``fileMap``, files
  are moved/copied into ``recordings/`` (never overwriting), and then ``meetings.json`` is saved
  with ``restoredRow``. That save is the point of no return. ``restore.json`` distinguishes a
  cut-off restore from a cut-off delete: if ``restoredRow`` is listed, ``settle`` finishes removing
  the entry; if not, ``settle`` moves the files back into the entry and removes ``restore.json``.
- **Reused IDs:** after a downgrade, a new recording may reuse an entry's ``recordingId``. A listed
  row counts as the entry's own recording only when ``id``, ``date``, audio filename and ``duration``
  match and (for a delete) ``recordings/`` does not already hold a different audio file of that name.
- **Damaged or empty ``meetings.json``:** decides nothing during ``settle``; nothing moves or goes.
"""

from __future__ import annotations

import copy
import errno
import hashlib
import json
import math
import os
import re
import sys
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from audio.disk_sync import sync_folder
from . import recording_file_names as file_names
from . import store as meeting_store
from .owned_files import owned_files
from .recently_deleted_clock import (
    RETENTION_DAYS,
    compute_retention,
    evaluate_purge_clock,
    format_utc_iso,
    parse_utc_iso,
    read_clock_state,
    record_delete_clock_start,
    utc_now,
)
from .recently_deleted_io import (
    CLOCK_FILENAME,
    ENTRY_FILENAME,
    ENTRY_SCHEMA_VERSION,
    RESTORE_FILENAME,
    atomic_write_json,
    check_root_dir,
    copy_file_durable,
    dir_size_bytes,
    generate_token,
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
    safe_entry_dir,
    same_bytes,
    sha256_file,
    stored_name_for,
    unlink_with_retry,
)

MOVE_STEPS = (
    "entry_written",
    "shared_copied",
    "file_moved",
    "files_moved",
    "metadata_saved",
)
RESTORE_STEPS = (
    "restore_planned",
    "file_restored",
    "files_restored",
    "metadata_saved",
    "entry_marked_removing",
    "entry_removed",
)
REMOVE_STEPS = (
    "entry_marked_removing",
    "file_removed",
    "entry_removed",
)
SETTLE_STEPS = (
    "put_back_file",
    "undo_restore_file",
    "entry_marked_removing",
    "entry_removed",
)

_ID_SUFFIX_RE = re.compile(r"^(.*)_(\d+)$")
_STANDARD_ID_RE = re.compile(r"^(\d{8}_\d{6})(?:_(\d+))?$")


def folder_beside(recordings_dir: Path) -> Path:
    """Where the deleted recordings of a library are kept."""
    return Path(recordings_dir).absolute().parent / "recently-deleted"


def _emit(on_step: Optional[Callable[[str], None]], step: str) -> None:
    if on_step is not None:
        on_step(step)


def _row_fingerprint(row: Dict[str, Any]) -> str:
    canonical = json.dumps(row, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return f"sha256:{hashlib.sha256(canonical).hexdigest()}"


def _error_reply(code: str, message: str) -> Dict[str, Any]:
    return {"success": False, "code": code, "message": message}


def _errno_to_restore_code(exc: BaseException) -> str:
    if isinstance(exc, PermissionError):
        return "FILE_IN_USE"
    err_no = getattr(exc, "errno", None)
    if err_no == errno.ENOSPC:
        return "STORAGE_FULL"
    if err_no in (errno.EACCES, errno.EPERM, errno.EBUSY):
        return "FILE_IN_USE"
    return "RESTORE_FAILED"


def _same_recording_fields(listed: Dict[str, Any], expected: Dict[str, Any]) -> bool:
    """True when ``listed`` and ``expected`` describe the same recording, not a reused ID."""
    if listed.get("id") != expected.get("id"):
        return False

    exp_audio = expected.get("audioPath")
    lst_audio = listed.get("audioPath")
    if isinstance(exp_audio, str) and exp_audio:
        if not isinstance(lst_audio, str) or not lst_audio:
            return False
        if file_names.file_name_of(lst_audio).casefold() != file_names.file_name_of(exp_audio).casefold():
            return False

    exp_date = expected.get("date")
    lst_date = listed.get("date")
    if isinstance(exp_date, str) and exp_date and isinstance(lst_date, str) and lst_date:
        if lst_date != exp_date:
            return False

    exp_dur = expected.get("duration")
    lst_dur = listed.get("duration")
    if (
        isinstance(exp_dur, (int, float)) and not isinstance(exp_dur, bool)
        and isinstance(lst_dur, (int, float)) and not isinstance(lst_dur, bool)
        and math.isfinite(exp_dur) and math.isfinite(lst_dur)
    ):
        if abs(float(lst_dur) - float(exp_dur)) > 1e-6:
            return False

    return True


def _is_same_recording_for_delete(
    listed: Dict[str, Any],
    entry: Dict[str, Any],
    recordings_dir: Path,
    entry_dir: Path,
) -> bool:
    """Check whether ``listed`` is the entry's own recording (not a new recording that reused its ID)."""
    if not _same_recording_fields(listed, entry["row"]):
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


@dataclass
class PreparedMove:
    """Result of preparing a move into Recently Deleted before saving ``meetings.json``.

    The caller's save of ``meetings.json`` without the recording is the point of no return.
    If that save raises, call ``rollback()`` to move every file back and remove the entry folder.
    """

    token: str
    entry_dir: Path
    recordings_dir: Path
    moved_pairs: List[Tuple[Path, Path]]  # (stored_path, original_path)
    entry_data: Dict[str, Any]

    def rollback(self) -> None:
        """Move every moved file back to ``recordings_dir`` and remove the entry folder.

        A file that cannot go back stays in the entry, and the entry stays: its recording is still listed,
        so the next scan puts the file back.
        """
        all_back = True
        for stored_path, original_path in reversed(self.moved_pairs):
            try:
                if os.path.lexists(stored_path):
                    rename_with_retry(stored_path, original_path, allow_overwrite=False)
            except OSError as error:
                print(f"Warning: Could not put {original_path.name} back yet: {error}", file=sys.stderr)
                all_back = False
        sync_folder(self.recordings_dir)
        if all_back and os.path.lexists(self.entry_dir):
            try:
                removing = mark_dir_removing(self.entry_dir)
                remove_marked_dir(removing)
            except OSError:
                remove_marked_dir(self.entry_dir)


def prepare_move_to_recently_deleted(
    recordings_dir: Path,
    recently_deleted_dir: Path,
    meeting: Dict[str, Any],
    own_files: List[Tuple[str, Path]],
    shared_files: List[Tuple[str, Path]],
    *,
    clock: Optional[Callable[[], datetime]] = None,
    on_step: Optional[Callable[[str], None]] = None,
) -> PreparedMove:
    """Prepare a Recently Deleted entry and move/copy the recording's files into it.

    Does NOT save ``meetings.json``. The caller saves ``meetings.json`` without ``meeting``
    (the point of no return) and calls ``prepared.rollback()`` if that save fails.
    """
    rec_root = recordings_root(recordings_dir)
    rd_dir = Path(recently_deleted_dir)
    if os.path.lexists(rd_dir):
        rd_root = check_root_dir(rd_dir, must_exist=True)
    else:
        rd_dir.mkdir(parents=True, exist_ok=True)
        rd_root = check_root_dir(rd_dir, must_exist=True)
        sync_folder(rd_root.parent)

    now = (clock or utc_now)()
    token = generate_token(rd_root)
    entry_dir = rd_root / token

    file_records: List[Dict[str, Any]] = []
    planned_copies: List[Tuple[Path, Path]] = []
    planned_moves: List[Tuple[Path, Path]] = []
    seen_paths: Set[Path] = set()
    index = 1

    for is_shared, file_list in ((False, own_files), (True, shared_files)):
        for kind, raw_path in file_list:
            candidate = Path(raw_path)
            if is_link(candidate):
                continue
            resolved = candidate.resolve(strict=False)
            try:
                rel = resolved.relative_to(rec_root).as_posix()
            except ValueError:
                continue
            safe_src = safe_child_path(rec_root, rel)
            if safe_src is None or safe_src in seen_paths or not safe_src.is_file():
                continue
            seen_paths.add(safe_src)
            size_bytes = safe_src.stat().st_size
            stored_name = stored_name_for(index, safe_src.name)
            index += 1
            record: Dict[str, Any] = {
                "realName": safe_src.name,
                "relativePath": rel,
                "storedName": stored_name,
                "kind": kind,
                "sizeBytes": size_bytes,
                "shared": is_shared,
            }
            if is_shared:
                record["sha256"] = sha256_file(safe_src)
                planned_copies.append((safe_src, entry_dir / stored_name))
            else:
                planned_moves.append((safe_src, entry_dir / stored_name))
            file_records.append(record)

    entry_data: Dict[str, Any] = {
        "schemaVersion": ENTRY_SCHEMA_VERSION,
        "token": token,
        "recordingId": meeting["id"],
        "deletedAt": format_utc_iso(now),
        "files": file_records,
        "row": copy.deepcopy(meeting),
        "rowFingerprint": _row_fingerprint(meeting),
    }

    moved_pairs: List[Tuple[Path, Path]] = []
    entry_dir.mkdir(parents=False, exist_ok=False)
    sync_folder(rd_root)

    prepared = PreparedMove(
        token=token,
        entry_dir=entry_dir,
        recordings_dir=rec_root,
        moved_pairs=moved_pairs,
        entry_data=entry_data,
    )

    try:
        atomic_write_json(entry_dir, entry_dir / ENTRY_FILENAME, entry_data)
        _emit(on_step, "entry_written")

        for src, dst in planned_copies:
            copy_file_durable(src, dst)
            _emit(on_step, "shared_copied")

        for src, dst in planned_moves:
            rename_with_retry(src, dst, allow_overwrite=False)
            moved_pairs.append((dst, src))
            _emit(on_step, "file_moved")

        sync_folder(entry_dir)
        sync_folder(rec_root)
        _emit(on_step, "files_moved")
        record_delete_clock_start(rd_root, token, now)
    except Exception:
        prepared.rollback()
        raise

    return prepared


def move_recording_to_recently_deleted(
    manager,
    recently_deleted_dir: Path,
    meeting_id: str,
    *,
    clock: Optional[Callable[[], datetime]] = None,
    on_step: Optional[Callable[[str], None]] = None,
) -> Optional[Dict[str, Any]]:
    """Move a listed recording into Recently Deleted under the library lock.

    Returns ``None`` if ``meeting_id`` is not listed. Raises if the library is damaged or a file
    is locked/cannot be moved (in which case everything is rolled back and the recording stays).
    """
    with manager._metadata_guard():
        try:
            library = meeting_store.read_library(manager)
        except FileNotFoundError:
            return None
        meetings = manager._list_meetings_locked()
        meeting = next((item for item in meetings if item.get("id") == meeting_id), None)
        if meeting is None:
            return None
        if library.problem:
            # A damaged list could not settle a delete that is cut off. This keeps a copy of it first.
            manager._save_meetings_unlocked(meetings)

        others = [item for item in meetings if item.get("id") != meeting_id]
        own, shared = owned_files(manager, meeting, others)

        prepared = prepare_move_to_recently_deleted(
            manager.recordings_dir,
            recently_deleted_dir,
            meeting,
            own,
            shared,
            clock=clock,
            on_step=on_step,
        )
        try:
            # Point of no return: saving meetings.json without the row commits the move.
            manager._save_meetings_unlocked(others)
        except Exception:
            prepared.rollback()
            raise

        _emit(on_step, "metadata_saved")
        return {
            "deleted": True,
            "token": prepared.token,
        }


def _read_restore_marker(entry_dir: Path) -> Tuple[Optional[Dict[str, Any]], bool]:
    """Return ``(marker_dict, exists)``. ``(None, True)`` means present but damaged/unreadable."""
    marker_path = entry_dir / RESTORE_FILENAME
    if not os.path.lexists(marker_path):
        return None, False
    if is_link(marker_path):
        return None, True
    try:
        parsed = json.loads(marker_path.read_bytes().decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError, RecursionError):
        return None, True
    if (
        not isinstance(parsed, dict)
        or parsed.get("schemaVersion") != ENTRY_SCHEMA_VERSION
        or not isinstance(parsed.get("restoredRow"), dict)
        or not isinstance(parsed.get("fileMap"), list)
    ):
        return None, True
    return parsed, True


def _settle_cut_off_restore(
    entry_dir: Path,
    recordings_dir: Path,
    marker: Dict[str, Any],
    listed_by_id: Dict[str, Dict[str, Any]],
    *,
    on_step: Optional[Callable[[str], None]] = None,
) -> str:
    """Finish a committed restore or roll back an uncommitted restore."""
    restored_row = marker["restoredRow"]
    target_id = restored_row.get("id")
    listed = listed_by_id.get(target_id) if isinstance(target_id, str) else None
    committed = listed is not None and _same_recording_fields(listed, restored_row)

    if committed:
        for item in marker["fileMap"]:
            if item.get("reusedExisting"):
                continue
            stored = entry_dir / item["storedName"]
            target = safe_child_path(recordings_dir, item["targetRelativePath"])
            if not os.path.lexists(stored):
                continue
            if target is None or os.path.lexists(target):
                if item.get("shared") or (target is not None and same_bytes(stored, target)):
                    continue
                return "kept_restore"  # Another file is in the way. This one is not removed for it.
            target.parent.mkdir(parents=True, exist_ok=True)
            if item.get("shared"):
                copy_file_durable(stored, target)
            else:
                rename_with_retry(stored, target, allow_overwrite=False)
        sync_folder(recordings_dir)
        removing = mark_dir_removing(entry_dir)
        _emit(on_step, "entry_marked_removing")
        remove_marked_dir(removing)
        _emit(on_step, "entry_removed")
        return "finished_restore"

    # Uncommitted restore: move files back to entry_dir and remove restore.json.
    for item in marker["fileMap"]:
        if item.get("reusedExisting"):
            continue
        stored = entry_dir / item["storedName"]
        target = safe_child_path(recordings_dir, item["targetRelativePath"])
        if target is None or not os.path.lexists(target):
            continue
        if not os.path.lexists(stored):
            if item.get("shared"):
                continue
            rename_with_retry(target, stored, allow_overwrite=False)
        elif same_bytes(stored, target):
            unlink_with_retry(target)  # A copy that the restore made.
        else:
            continue
        _emit(on_step, "undo_restore_file")
    sync_folder(entry_dir)
    sync_folder(recordings_dir)
    unlink_with_retry(entry_dir / RESTORE_FILENAME)
    sync_folder(entry_dir)
    return "undone_restore"


def _settle_cut_off_delete(
    entry_dir: Path,
    recordings_dir: Path,
    entry: Dict[str, Any],
    *,
    on_step: Optional[Callable[[str], None]] = None,
) -> str:
    """Put back every non-shared file that is missing from ``recordings_dir``, never overwriting."""
    all_own_back = True
    for item in entry["files"]:
        if item["shared"]:
            continue
        stored = entry_dir / item["storedName"]
        if not os.path.lexists(stored):
            continue
        target = safe_child_path(recordings_dir, item["relativePath"])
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
        _emit(on_step, "put_back_file")

    sync_folder(recordings_dir)
    if all_own_back:
        removing = mark_dir_removing(entry_dir)
        _emit(on_step, "entry_marked_removing")
        remove_marked_dir(removing)
        _emit(on_step, "entry_removed")
        return "undone_delete"
    return "partial_put_back"


def _cleanup_removing_dirs(rd_root: Path) -> int:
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


def settle_recently_deleted(
    manager,
    recently_deleted_dir: Path,
    *,
    on_step: Optional[Callable[[str], None]] = None,
) -> Dict[str, int]:
    """Reconcile any interrupted delete, restore or permanent removal under the library lock.

    A damaged or empty ``meetings.json`` decides nothing and moves nothing.
    Safe to run repeatedly and safe to be cut off at any step.
    """
    counts = {
        "undoneDeletes": 0,
        "finishedRestores": 0,
        "undoneRestores": 0,
        "removingFilesLeft": 0,
    }
    rd_dir = Path(recently_deleted_dir)
    if not os.path.lexists(rd_dir):
        return counts
    with manager._metadata_guard():
        try:
            rd_root = check_root_dir(rd_dir, must_exist=True)
            rec_root = recordings_root(manager.recordings_dir)
        except OSError:
            return counts

        counts["removingFilesLeft"] = _cleanup_removing_dirs(rd_root)
        remove_unfinished_writes(rec_root, rd_root)

        try:
            library = meeting_store.read_library(manager)
        except FileNotFoundError:
            return counts
        # A damaged or empty list decides nothing.
        if not library.readable or library.problem or not library.rows:
            return counts

        listed_by_id: Dict[str, Dict[str, Any]] = {}
        for row in library.rows:
            rid = row.get("id")
            if isinstance(rid, str) and rid not in listed_by_id:
                listed_by_id[rid] = row

        try:
            children = sorted(rd_root.iterdir(), key=lambda p: p.name)
        except OSError:
            return counts

        names = {
            "undone_delete": "undoneDeletes", "finished_restore": "finishedRestores",
            "undone_restore": "undoneRestores",
        }
        for child in children:
            try:
                outcome = _settle_entry(child, rec_root, listed_by_id, on_step=on_step)
            except OSError as error:
                # One file in use stops neither the others nor the scan. The next scan tries again.
                print(f"Warning: Could not settle a recording in Recently Deleted yet: {error}", file=sys.stderr)
                continue
            if outcome in names:
                counts[names[outcome]] += 1

    return counts


def _holds_only_an_unfinished_entry(entry_dir: Path) -> bool:
    return all(re.fullmatch(r"\.rd\..+\.tmp", child.name) for child in entry_dir.iterdir())


def _settle_entry(
    entry_dir: Path,
    rec_root: Path,
    listed_by_id: Dict[str, Dict[str, Any]],
    *,
    on_step: Optional[Callable[[str], None]] = None,
) -> Optional[str]:
    """Finish or undo what was cut off in one entry. None when nothing was."""
    if not is_valid_token(entry_dir.name) or is_link(entry_dir) or not entry_dir.is_dir():
        return None
    if _holds_only_an_unfinished_entry(entry_dir):
        remove_marked_dir(entry_dir)  # Cut off before any file moved.
        return None
    entry, reason = read_entry_file(entry_dir, entry_dir.name)
    if entry is None or reason is not None:
        return None
    marker, marker_exists = _read_restore_marker(entry_dir)
    if marker_exists:
        if marker is None:
            return None  # Damaged restore marker: leave untouched.
        return _settle_cut_off_restore(entry_dir, rec_root, marker, listed_by_id, on_step=on_step)
    listed = listed_by_id.get(entry["recordingId"])
    if listed is not None and _is_same_recording_for_delete(listed, entry, rec_root, entry_dir):
        return _settle_cut_off_delete(entry_dir, rec_root, entry, on_step=on_step)
    return None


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
        marker, _exists = _read_restore_marker(child)
        for item in marker["fileMap"] if marker else ():
            if not item.get("reusedExisting"):
                names.add(Path(item["targetRelativePath"]).name.casefold())
    return names


def reserved_recording_ids(recently_deleted_dir: Path) -> Set[str]:
    """Read-only set of ``recordingId`` values held by readable entries in Recently Deleted."""
    rd_dir = Path(recently_deleted_dir)
    if not os.path.lexists(rd_dir):
        return set()
    try:
        rd_root = check_root_dir(rd_dir, must_exist=True)
        children = list(rd_root.iterdir())
    except OSError:
        return set()
    ids: Set[str] = set()
    for child in children:
        if not is_valid_token(child.name) or is_link(child) or not child.is_dir():
            continue
        entry, _reason = read_entry_file(child, child.name)
        if entry is not None:
            ids.add(entry["recordingId"])
    return ids


def _existing_names_casefolded(folder: Path) -> Set[str]:
    try:
        return {entry.name.casefold() for entry in folder.iterdir()}
    except OSError:
        return set()


def _next_free_id(
    old_id: str,
    taken_ids: Set[str],
    existing_names_cf: Set[str],
) -> str:
    match = _STANDARD_ID_RE.fullmatch(old_id)
    if match:
        base = match.group(1)
        counter = int(match.group(2)) + 1 if match.group(2) else 1
    else:
        suffix_match = _ID_SUFFIX_RE.fullmatch(old_id)
        if suffix_match:
            base = suffix_match.group(1)
            counter = int(suffix_match.group(2)) + 1
        else:
            base = old_id
            counter = 1

    while True:
        candidate = f"{base}_{counter}"
        prefix = f"meeting_{candidate}."
        if candidate not in taken_ids and not any(
            name.startswith(prefix.casefold()) for name in existing_names_cf
        ):
            return candidate
        counter += 1


def _next_free_stem(base_stem: str, existing_names_cf: Set[str]) -> str:
    counter = 1
    while True:
        candidate = f"{base_stem}_{counter}"
        prefix = f"{candidate}.".casefold()
        if not any(name.startswith(prefix) or name == candidate.casefold() for name in existing_names_cf):
            return candidate
        counter += 1


def _rename_filename_for_stem(real_name: str, old_stem: Optional[str], new_stem: str) -> str:
    if old_stem:
        if real_name.casefold().startswith(old_stem.casefold()):
            return f"{new_stem}{real_name[len(old_stem):]}"
        if real_name.startswith(".") and real_name[1:].casefold().startswith(old_stem.casefold()):
            return f".{new_stem}{real_name[1 + len(old_stem):]}"
    path = Path(real_name)
    return f"{new_stem}{path.suffix}"


def _rewrite_row_paths(
    row: Dict[str, Any],
    recordings_dir: Path,
    name_map: Dict[str, str],
    old_stem: Optional[str],
    new_stem: Optional[str],
) -> Dict[str, Any]:
    """Rewrite every path string in ``row`` (including nested dicts/lists) while preserving all keys."""
    updated = copy.deepcopy(row)
    cf_name_map = {old.casefold(): new for old, new in name_map.items()}

    def rewrite_str(raw: str) -> str:
        base = file_names.file_name_of(raw)
        if base.casefold() in cf_name_map:
            return str(recordings_dir / cf_name_map[base.casefold()])
        if old_stem and new_stem and base.casefold().startswith(old_stem.casefold()):
            renamed = f"{new_stem}{base[len(old_stem):]}"
            return str(recordings_dir / renamed)
        return raw

    def walk(obj: Any) -> Any:
        if isinstance(obj, dict):
            result = {}
            for key, value in obj.items():
                if isinstance(value, str) and key.endswith("Path") and value:
                    result[key] = rewrite_str(value)
                else:
                    result[key] = walk(value)
            return result
        if isinstance(obj, list):
            return [walk(item) for item in obj]
        return obj

    return walk(updated)


def _plan_restore(
    entry: Dict[str, Any],
    entry_dir: Path,
    recordings_dir: Path,
    meetings: List[Dict[str, Any]],
    reserved_ids: Set[str],
) -> Tuple[str, bool, bool, Dict[str, Any], List[Dict[str, Any]]]:
    """Plan target ID, file destinations and rewritten row without touching disk."""
    old_id = entry["recordingId"]
    existing_ids = {m["id"] for m in meetings if isinstance(m.get("id"), str)}
    taken_ids = existing_ids | (reserved_ids - {old_id})
    existing_names_cf = _existing_names_casefolded(recordings_dir)

    # Check which files can be reused in place (exact byte match) before checking ID collision,
    # so a recording's own identical shared file does not falsely mark its ID as taken.
    reusable_stored: Set[str] = set()
    reusable_names_cf: Set[str] = set()
    any_file_collision = False
    for item in entry["files"]:
        target = safe_child_path(recordings_dir, item["relativePath"])
        if target is None:
            any_file_collision = True
            continue
        target_exists = os.path.lexists(target) or (
            "/" not in item["relativePath"] and item["realName"].casefold() in existing_names_cf
        )
        if not target_exists:
            continue
        if target.is_file() and not is_link(target):
            try:
                if item["shared"] and isinstance(item.get("sha256"), str):
                    if sha256_file(target) == item["sha256"]:
                        reusable_stored.add(item["storedName"])
                        reusable_names_cf.add(item["realName"].casefold())
                        continue
                else:
                    stored = entry_dir / item["storedName"]
                    if (
                        stored.is_file()
                        and not is_link(stored)
                        and target.stat().st_size == stored.stat().st_size
                        and sha256_file(target) == sha256_file(stored)
                    ):
                        reusable_stored.add(item["storedName"])
                        reusable_names_cf.add(item["realName"].casefold())
                        continue
            except OSError:
                pass
        any_file_collision = True

    non_reusable_existing_cf = existing_names_cf - reusable_names_cf
    id_in_use = old_id in existing_ids or any(
        name.startswith(f"meeting_{old_id}.".casefold()) for name in non_reusable_existing_cf
    )

    old_stem = file_names.audio_stem(entry["row"])
    if id_in_use:
        target_id = _next_free_id(old_id, taken_ids, existing_names_cf)
        id_changed = True
        files_renamed = True
        new_stem = f"meeting_{target_id}"
    elif any_file_collision:
        target_id = old_id
        id_changed = False
        files_renamed = True
        new_stem = _next_free_stem(old_stem or f"meeting_{old_id}", existing_names_cf)
    else:
        target_id = old_id
        id_changed = False
        files_renamed = False
        new_stem = None

    file_map: List[Dict[str, Any]] = []
    name_map: Dict[str, str] = {}
    planned_targets_cf: Set[str] = set(existing_names_cf)

    for item in entry["files"]:
        stored_name = item["storedName"]
        if not files_renamed and stored_name in reusable_stored:
            file_map.append({
                "storedName": stored_name,
                "targetRelativePath": item["relativePath"],
                "shared": True,
                "reusedExisting": True,
            })
            name_map[item["realName"]] = item["relativePath"]
            continue

        if files_renamed:
            assert new_stem is not None
            candidate_name = _rename_filename_for_stem(item["realName"], old_stem, new_stem)
            base_path = Path(candidate_name)
            counter = 1
            while candidate_name.casefold() in planned_targets_cf:
                candidate_name = f"{base_path.stem}_{counter}{base_path.suffix}"
                counter += 1
            target_rel = candidate_name
        else:
            target_rel = item["relativePath"]

        planned_targets_cf.add(Path(target_rel).name.casefold())
        file_map.append({
            "storedName": stored_name,
            "targetRelativePath": target_rel,
            "shared": item["shared"],
            "reusedExisting": False,
        })
        name_map[item["realName"]] = target_rel

    restored_row = _rewrite_row_paths(
        entry["row"],
        recordings_dir,
        name_map,
        old_stem if files_renamed else None,
        new_stem if files_renamed else None,
    )
    restored_row["id"] = target_id
    return target_id, id_changed, files_renamed, restored_row, file_map


def restore_recently_deleted(
    manager,
    recently_deleted_dir: Path,
    token: str,
    *,
    on_step: Optional[Callable[[str], None]] = None,
) -> Dict[str, Any]:
    """Restore one entry from Recently Deleted back into History under the library lock."""
    if not is_valid_token(token):
        return _error_reply("INVALID_REQUEST", f"Invalid Recently Deleted token: {token!r}")

    with manager._metadata_guard():
        try:
            rd_root = check_root_dir(Path(recently_deleted_dir), must_exist=True)
            rec_root = recordings_root(manager.recordings_dir)
        except FileNotFoundError:
            return _error_reply("ENTRY_NOT_FOUND", f"Recently Deleted entry not found: {token}")
        except OSError as exc:
            return _error_reply("RECENTLY_DELETED_UNAVAILABLE", str(exc))

        entry_dir = safe_entry_dir(rd_root, token)
        if entry_dir is None or not os.path.lexists(entry_dir) or not entry_dir.is_dir():
            return _error_reply("ENTRY_NOT_FOUND", f"Recently Deleted entry not found: {token}")

        entry, reason = read_entry_file(entry_dir, token)
        if entry is None or reason is not None:
            return _error_reply("ENTRY_UNREADABLE", f"Entry {token} is unreadable ({reason})")

        try:
            library = meeting_store.read_library(manager)
        except (FileNotFoundError, OSError) as exc:
            return _error_reply("LIBRARY_UNREADABLE", str(exc))
        if library.problem and not library.rows:
            return _error_reply("LIBRARY_UNREADABLE", f"Library metadata is damaged: {library.problem}")
        if library.problem:
            # What can be read of the list is saved first, beside a copy of the damaged one: a restore
            # that is cut off needs a list that settles it.
            try:
                manager._save_meetings_unlocked(manager._list_meetings_locked())
            except OSError as exc:
                return _error_reply("LIBRARY_UNREADABLE", str(exc))

        marker, marker_exists = _read_restore_marker(entry_dir)
        if marker_exists:
            if marker is None:
                return _error_reply("ENTRY_UNREADABLE", f"Entry {token} has a damaged restore marker")
            listed_by_id = {
                row["id"]: row for row in library.rows if isinstance(row.get("id"), str)
            }
            try:
                outcome = _settle_cut_off_restore(entry_dir, rec_root, marker, listed_by_id)
            except OSError as exc:
                return _error_reply(_errno_to_restore_code(exc), str(exc))
            if outcome != "undone_restore":
                return _error_reply("ENTRY_NOT_FOUND", f"Recently Deleted entry already restored: {token}")

        meetings = manager._list_meetings_locked()
        reserved = reserved_recording_ids(rd_root)
        target_id, id_changed, files_renamed, restored_row, file_map = _plan_restore(
            entry, entry_dir, rec_root, meetings, reserved
        )

        marker = {
            "schemaVersion": ENTRY_SCHEMA_VERSION,
            "targetId": target_id,
            "idChanged": id_changed,
            "filesRenamed": files_renamed,
            "restoredRow": restored_row,
            "fileMap": file_map,
        }

        moved_back: List[Tuple[Path, Path]] = []  # (target_in_recordings, stored_in_entry)
        copied_targets: List[Path] = []

        try:
            atomic_write_json(entry_dir, entry_dir / RESTORE_FILENAME, marker)
            _emit(on_step, "restore_planned")

            for item in file_map:
                if item["reusedExisting"]:
                    continue
                stored = entry_dir / item["storedName"]
                if not os.path.lexists(stored):
                    continue  # Entry had a missing file; restore what exists.
                target = safe_child_path(rec_root, item["targetRelativePath"])
                if target is None:
                    raise ValueError(f"Unsafe restore target path: {item['targetRelativePath']}")
                if os.path.lexists(target):
                    raise FileExistsError(f"Restore target already exists: {target.name}")
                target.parent.mkdir(parents=True, exist_ok=True)
                if item["shared"]:
                    copy_file_durable(stored, target)
                    copied_targets.append(target)
                else:
                    rename_with_retry(stored, target, allow_overwrite=False)
                    moved_back.append((target, stored))
                _emit(on_step, "file_restored")

            sync_folder(rec_root)
            _emit(on_step, "files_restored")

            updated_meetings = [restored_row, *meetings]
            # Point of no return: saving meetings.json with the restored row commits the restore.
            manager._save_meetings_unlocked(updated_meetings)
        except Exception as exc:
            all_undone = True
            for target_path, stored_path in reversed(moved_back):
                try:
                    rename_with_retry(target_path, stored_path, allow_overwrite=False)
                except OSError:
                    all_undone = False
            for target_path in reversed(copied_targets):
                try:
                    unlink_with_retry(target_path)
                except OSError:
                    all_undone = False
            # The marker stays with a file that could not go back yet: the next scan finishes that.
            if all_undone:
                try:
                    unlink_with_retry(entry_dir / RESTORE_FILENAME)
                except OSError:
                    pass
            sync_folder(entry_dir)
            sync_folder(rec_root)
            return _error_reply(_errno_to_restore_code(exc), str(exc))

        _emit(on_step, "metadata_saved")

        # Post-commit cleanup: best-effort; settle finishes any leftover if cut off here.
        try:
            removing = mark_dir_removing(entry_dir)
            _emit(on_step, "entry_marked_removing")
            remove_marked_dir(removing)
            _emit(on_step, "entry_removed")
        except OSError:
            pass

        title = restored_row.get("title")
        return {
            "success": True,
            "token": token,
            "meetingId": target_id,
            "idChanged": id_changed,
            "filesRenamed": files_renamed,
            "title": title if isinstance(title, str) and title else None,
        }


def _delete_entry_locked(
    rd_root: Path,
    rec_root: Path,
    token: str,
    listed_by_id: Optional[Dict[str, Dict[str, Any]]],
    *,
    on_step: Optional[Callable[[str], None]] = None,
) -> Dict[str, Any]:
    entry_dir = safe_entry_dir(rd_root, token)
    if entry_dir is None or not os.path.lexists(entry_dir) or not entry_dir.is_dir():
        return _error_reply("ENTRY_NOT_FOUND", f"Recently Deleted entry not found: {token}")

    entry, reason = read_entry_file(entry_dir, token)
    if entry is None or reason is not None:
        return _error_reply("ENTRY_UNREADABLE", f"Entry {token} is unreadable ({reason})")

    if os.path.lexists(entry_dir / RESTORE_FILENAME):
        return _error_reply("DELETE_FAILED", f"Refusing to delete entry {token}: restore is in progress")

    if listed_by_id is not None:
        listed = listed_by_id.get(entry["recordingId"])
        if listed is not None and _is_same_recording_for_delete(listed, entry, rec_root, entry_dir):
            return _error_reply(
                "DELETE_FAILED",
                f"Refusing to permanently delete entry {token}: recording is still listed in History",
            )

    try:
        removing = mark_dir_removing(entry_dir)
    except OSError as exc:
        return _error_reply("DELETE_FAILED", str(exc))

    _emit(on_step, "entry_marked_removing")
    files_left = remove_marked_dir(
        removing,
        on_file_removed=lambda: _emit(on_step, "file_removed"),
    )
    _emit(on_step, "entry_removed")
    return {
        "success": True,
        "token": token,
        "filesLeft": files_left,
    }


def _load_listed_by_id(manager) -> Optional[Dict[str, Dict[str, Any]]]:
    try:
        library = meeting_store.read_library(manager)
    except (FileNotFoundError, OSError):
        return None
    if not library.readable or library.problem:
        return None
    listed: Dict[str, Dict[str, Any]] = {}
    for row in library.rows:
        rid = row.get("id")
        if isinstance(rid, str) and rid not in listed:
            listed[rid] = row
    return listed


def delete_permanently(
    manager,
    recently_deleted_dir: Path,
    token: str,
    *,
    on_step: Optional[Callable[[str], None]] = None,
) -> Dict[str, Any]:
    """Permanently delete one entry from Recently Deleted under the library lock."""
    if not is_valid_token(token):
        return _error_reply("INVALID_REQUEST", f"Invalid Recently Deleted token: {token!r}")

    with manager._metadata_guard():
        try:
            rd_root = check_root_dir(Path(recently_deleted_dir), must_exist=True)
            rec_root = recordings_root(manager.recordings_dir)
        except FileNotFoundError:
            return _error_reply("ENTRY_NOT_FOUND", f"Recently Deleted entry not found: {token}")
        except OSError as exc:
            return _error_reply("RECENTLY_DELETED_UNAVAILABLE", str(exc))

        listed_by_id = _load_listed_by_id(manager)
        return _delete_entry_locked(rd_root, rec_root, token, listed_by_id, on_step=on_step)


def delete_many_permanently(
    manager,
    recently_deleted_dir: Path,
    tokens: List[str],
    *,
    on_step: Optional[Callable[[str], None]] = None,
) -> Dict[str, Any]:
    """Permanently delete exactly the named ``tokens`` (1 or more, no duplicates)."""
    if (
        not isinstance(tokens, list)
        or not tokens
        or len(set(tokens)) != len(tokens)
        or any(not is_valid_token(t) for t in tokens)
    ):
        return _error_reply("INVALID_REQUEST", "tokens must be a non-empty list of unique valid tokens")

    with manager._metadata_guard():
        rd_dir = Path(recently_deleted_dir)
        if not os.path.lexists(rd_dir):
            return {
                "success": True,
                "deleted": [],
                "missing": list(tokens),
                "failed": [],
                "filesLeft": 0,
            }
        try:
            rd_root = check_root_dir(rd_dir, must_exist=True)
            rec_root = recordings_root(manager.recordings_dir)
        except OSError as exc:
            return _error_reply("RECENTLY_DELETED_UNAVAILABLE", str(exc))

        listed_by_id = _load_listed_by_id(manager)
        deleted: List[str] = []
        missing: List[str] = []
        failed: List[Dict[str, str]] = []
        total_files_left = 0

        for token in tokens:
            reply = _delete_entry_locked(rd_root, rec_root, token, listed_by_id, on_step=on_step)
            if reply.get("success"):
                deleted.append(token)
                total_files_left += int(reply.get("filesLeft", 0))
            elif reply.get("code") == "ENTRY_NOT_FOUND":
                missing.append(token)
            else:
                failed.append({
                    "token": token,
                    "code": str(reply.get("code", "DELETE_FAILED")),
                    "message": str(reply.get("message", "Delete failed")),
                })

        return {
            "success": True,
            "deleted": deleted,
            "missing": missing,
            "failed": failed,
            "filesLeft": total_files_left,
        }


def _row_has_transcript(row: Dict[str, Any]) -> bool:
    status = str(row.get("transcriptionStatus") or "completed").strip().lower()
    if status == "completed":
        return bool(row.get("transcriptPath"))
    return isinstance(row.get("transcriptionResult"), dict) and bool(row.get("transcriptPath"))


def _row_has_summary(row: Dict[str, Any]) -> bool:
    ai = row.get("ai")
    if not isinstance(ai, dict):
        return False
    summary = ai.get("summary")
    return isinstance(summary, dict) and summary.get("status") == "completed"


def _is_restored(entry_dir: Path, rows: List[Dict[str, Any]]) -> bool:
    """Whether History has the recording again and only the clean-up of its entry is left to the next scan."""
    marker, _exists = _read_restore_marker(entry_dir)
    return marker is not None and any(_same_recording_fields(row, marker["restoredRow"]) for row in rows)


def list_recently_deleted(
    recently_deleted_dir: Path,
    recordings_dir: Optional[Path] = None,
    *,
    clock: Optional[Callable[[], datetime]] = None,
) -> Dict[str, Any]:
    """Read-only listing of Recently Deleted entries, unreadable folders and total bytes.

    ``recordings_dir`` is asked for the list of recordings, to leave out what was restored already.
    Creates, changes and removes nothing on disk and runs no clock purge.
    """
    rd_dir = Path(recently_deleted_dir)
    if not os.path.lexists(rd_dir):
        return {
            "success": True,
            "retentionDays": RETENTION_DAYS,
            "totalBytes": 0,
            "entries": [],
            "unreadable": [],
        }

    try:
        rd_root = check_root_dir(rd_dir, must_exist=True)
        children = list(rd_root.iterdir())
    except OSError as exc:
        return _error_reply("RECENTLY_DELETED_UNAVAILABLE", str(exc))

    now = (clock or utc_now)()
    clock_state = read_clock_state(rd_root)
    try:
        rows = meeting_store.parse_library((recordings_dir / "meetings.json").read_bytes()).rows if recordings_dir else []
    except OSError:
        rows = []

    entries: List[Tuple[datetime, str, Dict[str, Any]]] = []
    unreadable: List[Dict[str, Any]] = []
    total_bytes = 0

    for child in sorted(children, key=lambda p: p.name):
        name = child.name
        if name == CLOCK_FILENAME or name.startswith(".rd."):
            continue
        if is_removing_name(name):
            if not is_link(child) and child.is_dir():
                rem_bytes = dir_size_bytes(child)
                if rem_bytes is not None:
                    total_bytes += rem_bytes
            continue
        if is_link(child):
            unreadable.append({"token": name, "reason": "damaged", "sizeBytes": None})
            continue
        try:
            is_dir = child.is_dir()
        except OSError:
            unreadable.append({"token": name, "reason": "no-access", "sizeBytes": None})
            continue
        if not is_dir:
            try:
                total_bytes += child.stat().st_size
            except OSError:
                pass
            continue

        folder_bytes = dir_size_bytes(child)
        if folder_bytes is not None:
            total_bytes += folder_bytes

        if not is_valid_token(name):
            unreadable.append({"token": name, "reason": "damaged", "sizeBytes": folder_bytes})
            continue

        entry, reason = read_entry_file(child, name)
        if entry is None or reason is not None:
            unreadable.append({
                "token": name,
                "reason": reason or "damaged",
                "sizeBytes": folder_bytes,
            })
            continue

        if _is_restored(child, rows):
            continue

        deleted_at = parse_utc_iso(entry["deletedAt"])
        if deleted_at is None:
            unreadable.append({"token": name, "reason": "damaged", "sizeBytes": folder_bytes})
            continue

        days_left, due = compute_retention(deleted_at, now, clock_state, name)
        row = entry["row"]
        title = row.get("title")
        recorded_at = row.get("date")
        duration = row.get("duration")
        duration_val = (
            duration
            if isinstance(duration, (int, float)) and not isinstance(duration, bool) and math.isfinite(duration)
            else None
        )
        file_count = sum(
            1 for item in entry["files"]
            if (child / item["storedName"]).is_file() and not is_link(child / item["storedName"])
        )

        entries.append((
            deleted_at,
            name,
            {
                "token": name,
                "recordingId": entry["recordingId"],
                "title": title if isinstance(title, str) and title else None,
                "recordedAtIso": recorded_at if isinstance(recorded_at, str) and recorded_at else None,
                "durationSeconds": duration_val,
                "deletedAtIso": format_utc_iso(deleted_at),
                "daysLeft": days_left,
                "due": due,
                "sizeBytes": folder_bytes if folder_bytes is not None else 0,
                "fileCount": file_count,
                "hasTranscript": _row_has_transcript(row),
                "hasSummary": _row_has_summary(row),
            },
        ))

    # Newest delete first; tie-break by token descending for determinism.
    entries.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return {
        "success": True,
        "retentionDays": RETENTION_DAYS,
        "totalBytes": total_bytes,
        "entries": [item[2] for item in entries],
        "unreadable": unreadable,
    }


def purge_due_entries(
    manager,
    recently_deleted_dir: Path,
    *,
    clock: Optional[Callable[[], datetime]] = None,
    recording_active: bool = False,
    on_step: Optional[Callable[[str], None]] = None,
) -> Dict[str, Any]:
    """Run the 30-day + 24-hour retention purge under the library lock.

    Does nothing when ``recording_active`` is True. Never removes unreadable entries, entries of
    newer schema versions, or entries whose recording is still listed in History.
    """
    if recording_active:
        return {"ran": False, "purged": [], "filesLeft": 0}

    with manager._metadata_guard():
        rd_dir = Path(recently_deleted_dir)
        if not os.path.lexists(rd_dir):
            return {"ran": True, "purged": [], "filesLeft": 0}
        try:
            rd_root = check_root_dir(rd_dir, must_exist=True)
            rec_root = recordings_root(manager.recordings_dir)
        except OSError:
            return {"ran": False, "purged": [], "filesLeft": 0}

        total_files_left = _cleanup_removing_dirs(rd_root)

        listed_by_id = _load_listed_by_id(manager)
        if listed_by_id is None:
            # Library is missing or damaged: cannot verify whether an entry holds a listed recording's files.
            return {"ran": False, "purged": [], "filesLeft": total_files_left}

        valid_entries: Dict[str, datetime] = {}
        try:
            children = sorted(rd_root.iterdir(), key=lambda p: p.name)
        except OSError:
            return {"ran": False, "purged": [], "filesLeft": total_files_left}

        for child in children:
            if not is_valid_token(child.name) or is_link(child) or not child.is_dir():
                continue
            entry, reason = read_entry_file(child, child.name)
            if entry is None or reason is not None:
                continue
            if os.path.lexists(child / RESTORE_FILENAME):
                continue
            deleted_at = parse_utc_iso(entry["deletedAt"])
            if deleted_at is None:
                continue
            # Never purge an entry whose recording is still listed in History.
            listed = listed_by_id.get(entry["recordingId"])
            if listed is not None and _is_same_recording_for_delete(listed, entry, rec_root, child):
                continue
            valid_entries[child.name] = deleted_at

        now = (clock or utc_now)()
        tokens_to_remove, state_written = evaluate_purge_clock(rd_root, valid_entries, now)
        if not state_written:
            return {"ran": True, "purged": [], "filesLeft": total_files_left}

        purged: List[str] = []
        for token in tokens_to_remove:
            reply = _delete_entry_locked(rd_root, rec_root, token, listed_by_id, on_step=on_step)
            if reply.get("success"):
                purged.append(token)
                total_files_left += int(reply.get("filesLeft", 0))

        return {"ran": True, "purged": purged, "filesLeft": total_files_left}
