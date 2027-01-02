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
  row counts as the entry's own recording only when ``id``, ``date`` and audio filename match and (for a
  delete) ``recordings/`` does not already hold an audio file of that name with another size.
- **Before a delete or a restore** the entries are settled first, under the same lock, so that no recording
  ends up in two entries. See ``recently_deleted_settle.py``.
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
from .leftovers import is_in, references_by_name
from .owned_files import owned_files
from .recently_deleted_clock import (
    RETENTION_DAYS,
    compute_retention,
    evaluate_purge_clock,
    format_utc_iso,
    parse_utc_iso,
    read_clock_state,
    record_delete,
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
from .recently_deleted_settle import (  # noqa: F401 - the scan and the tests reach the settling through here
    SETTLE_STEPS,
    Listed,
    cleanup_removing_dirs,
    emit,
    goes_back_to_history,
    kept_files,
    load_listed,
    names_of_unsettled_restores,
    read_restore_marker,
    settle_before_delete,
    settle_entries,
    settle_entry,
    settle_recently_deleted,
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
_ID_SUFFIX_RE = re.compile(r"^(.*)_(\d+)$")
_STANDARD_ID_RE = re.compile(r"^(\d{8}_\d{6})(?:_(\d+))?$")


def folder_beside(recordings_dir: Path) -> Path:
    """Where the deleted recordings of a library are kept."""
    return Path(recordings_dir).absolute().parent / "recently-deleted"


def _row_fingerprint(row: Dict[str, Any]) -> str:
    canonical = json.dumps(row, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8", "surrogatepass")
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
                    rename_with_retry(stored_path, original_path)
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


def _file_to_take(rec_root: Path, path: Path) -> Tuple[Path, str]:
    """The file and its place in the recordings folder. Raises when it cannot be taken.

    A file that is left out in silence stays behind while the reply says that the recording was deleted.
    """
    resolved = path.resolve(strict=False)
    if not is_link(path) and resolved.is_relative_to(rec_root):
        rel = resolved.relative_to(rec_root).as_posix()
        safe = safe_child_path(rec_root, rel)
        if safe is not None and safe.is_file():
            return safe, rel
    raise OSError(f"Cannot move this file to Recently Deleted: {path.name}")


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
            try:
                os.lstat(candidate)
            except FileNotFoundError:
                continue  # It went since the files were looked up.
            safe_src, rel = _file_to_take(rec_root, candidate)
            if safe_src in seen_paths:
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
        emit(on_step, "entry_written")

        for src, dst in planned_copies:
            copy_file_durable(src, dst)
            emit(on_step, "shared_copied")

        for src, dst in planned_moves:
            rename_with_retry(src, dst)
            moved_pairs.append((dst, src))
            emit(on_step, "file_moved")

        sync_folder(entry_dir)
        sync_folder(rec_root)
        emit(on_step, "files_moved")
        record_delete(rd_root, token, now)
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
        settle_before_delete(
            Path(recently_deleted_dir), recordings_root(manager.recordings_dir),
            Listed(meetings if library.problem else library.rows), meeting_id,
        )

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

        emit(on_step, "metadata_saved")
        return {
            "deleted": True,
            "token": prepared.token,
        }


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


def _next_free_stem(base_stem: str, longest_rest: str, existing_names_cf: Set[str]) -> str:
    counter = 1
    while True:
        candidate = file_names.numbered(base_stem, counter, longest_rest)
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
    listed_dir: Path,
    name_map: Dict[str, str],
    old_stem: Optional[str],
    new_stem: Optional[str],
) -> Dict[str, Any]:
    """Rewrite every path string in ``row`` (including nested dicts/lists) while preserving all keys.

    ``listed_dir`` is the recordings folder as the app names it. It may be a link to ``recordings_dir``, and
    the new paths go through the link, so that they still hold when the folder behind it moves.
    """
    updated = copy.deepcopy(row)
    taken = {new.casefold() for new in name_map.values()}

    def look_up(place: str) -> Optional[str]:
        """The new place of a file. In another case only when one file alone can be meant."""
        if place in name_map:
            return name_map[place]
        same = [new for old, new in name_map.items() if old.casefold() == place.casefold()]
        return same[0] if len(same) == 1 else None

    def new_place(raw: str) -> Optional[str]:
        """Where the file of this path goes. Two files may have the same name in different folders."""
        try:
            inside = Path(raw).resolve(strict=False).relative_to(recordings_dir).as_posix()
        except (OSError, ValueError, RuntimeError):
            inside = None
        if inside is not None:
            return look_up(inside)
        # The path of a library that was somewhere else: its longest end that names one of the files.
        parts = [part for part in file_names.path_parts(raw) if part]
        for start in range(len(parts)):
            place = look_up("/".join(parts[start:]))
            if place is not None:
                return place
        for spell in (str, str.casefold):
            same_name = [new for old, new in name_map.items() if parts and spell(old.rpartition("/")[2]) == spell(parts[-1])]
            if len(same_name) == 1:
                return same_name[0]
        return None

    def rewrite_str(raw: str) -> str:
        base = file_names.file_name_of(raw)
        place = new_place(raw)
        if place is not None:
            return str(listed_dir / place)
        if old_stem and new_stem and base.casefold().startswith(old_stem.casefold()):
            # No file came with it. So its new name is none that a file of the restore gets.
            rest, counter = base[len(old_stem):], 1
            renamed = f"{new_stem}{rest}"
            while renamed.casefold() in taken:
                renamed = f"{file_names.numbered(new_stem, counter, rest)}{rest}"
                counter += 1
            return str(listed_dir / renamed)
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


def _is_missing_with_another_in_its_place(entry: Dict[str, Any], recordings_dir: Path) -> bool:
    """Whether the row names a file that the entry never had, and one of that name has come since.

    The recording would play the audio of another one.
    """
    own = {item["relativePath"].casefold() for item in entry["files"]}
    for raw_paths in references_by_name([entry["row"]]).values():
        for raw in raw_paths:
            if not file_names.file_name_of(raw):
                continue
            if is_in(recordings_dir, raw):
                place = Path(raw).resolve(strict=False)
            elif os.path.lexists(raw):
                continue
            else:  # Of a library that was somewhere else.
                place = recordings_dir / file_names.file_name_of(raw)
            if place.relative_to(recordings_dir).as_posix().casefold() not in own and os.path.lexists(place):
                return True
    return False


def _plan_restore(
    entry: Dict[str, Any],
    entry_dir: Path,
    recordings_dir: Path,
    listed_dir: Path,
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
    any_file_collision = _is_missing_with_another_in_its_place(entry, recordings_dir)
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
        base_stem = old_stem or f"meeting_{old_id}"
        rests = [
            _rename_filename_for_stem(item["realName"], old_stem, "") for item in entry["files"]
        ]
        new_stem = _next_free_stem(
            base_stem, max(rests, key=lambda rest: len(os.fsencode(rest)), default=""), existing_names_cf)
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
            name_map[item["relativePath"]] = item["relativePath"]
            continue

        if files_renamed:
            assert new_stem is not None
            candidate_name = _rename_filename_for_stem(item["realName"], old_stem, new_stem)
            base_path = Path(candidate_name)
            counter = 1
            while candidate_name.casefold() in planned_targets_cf:
                candidate_name = f"{file_names.numbered(base_path.stem, counter, base_path.suffix)}{base_path.suffix}"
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
        name_map[item["relativePath"]] = target_rel

    restored_row = _rewrite_row_paths(
        entry["row"],
        recordings_dir,
        listed_dir,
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

        # A recording that is still in History is not restored beside itself, and no cut-off restore of
        # another one stays half done next to this one.
        listed = Listed(library.rows)
        error = settle_entries(rd_root, rec_root, listed).get(token)
        marker, marker_exists = read_restore_marker(entry_dir, entry)
        if marker_exists and marker is None:
            return _error_reply("ENTRY_UNREADABLE", f"Entry {token} has a damaged restore marker")
        if marker is not None and error is None:
            try:
                settle_entry(entry_dir, rec_root, listed)  # An empty list left it: the person asks for it now.
            except OSError as exc:
                error = exc
        if error is not None:
            return _error_reply(_errno_to_restore_code(error), str(error))
        if not entry_dir.is_dir() or os.path.lexists(entry_dir / RESTORE_FILENAME):
            return _error_reply("ENTRY_NOT_FOUND", f"Recently Deleted entry already restored: {token}")

        meetings = manager._list_meetings_locked()
        reserved = reserved_recording_ids(rd_root)
        target_id, id_changed, files_renamed, restored_row, file_map = _plan_restore(
            entry, entry_dir, rec_root, Path(manager.recordings_dir).absolute(), meetings, reserved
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
            emit(on_step, "restore_planned")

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
                    rename_with_retry(stored, target)
                    moved_back.append((target, stored))
                emit(on_step, "file_restored")

            sync_folder(rec_root)
            emit(on_step, "files_restored")

            updated_meetings = [restored_row, *meetings]
            # Point of no return: saving meetings.json with the restored row commits the restore.
            manager._save_meetings_unlocked(updated_meetings)
        except Exception as exc:
            all_undone = True
            for target_path, stored_path in reversed(moved_back):
                try:
                    rename_with_retry(target_path, stored_path)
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

        emit(on_step, "metadata_saved")

        # Post-commit cleanup: best-effort; settle finishes any leftover if cut off here.
        try:
            removing = mark_dir_removing(entry_dir)
            emit(on_step, "entry_marked_removing")
            remove_marked_dir(removing)
            emit(on_step, "entry_removed")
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
    listed: Optional[Listed],
    *,
    on_step: Optional[Callable[[str], None]] = None,
) -> Dict[str, Any]:
    entry_dir = safe_entry_dir(rd_root, token)
    if entry_dir is None or not os.path.lexists(entry_dir) or not entry_dir.is_dir():
        return _error_reply("ENTRY_NOT_FOUND", f"Recently Deleted entry not found: {token}")

    entry, reason = read_entry_file(entry_dir, token)
    if entry is None or reason is not None:
        return _error_reply("ENTRY_UNREADABLE", f"Entry {token} is unreadable ({reason})")

    marker, marker_exists = read_restore_marker(entry_dir, entry)
    if marker_exists:
        if marker is None:
            return _error_reply("ENTRY_UNREADABLE", f"Entry {token} has a damaged restore marker")
        if listed is None:
            return _error_reply("DELETE_FAILED", f"Refusing to delete entry {token}: restore is in progress")
        # The person asks for it now, also beside an empty list, which settles nothing by itself.
        try:
            outcome = settle_entry(entry_dir, rec_root, listed)
        except OSError as exc:
            return _error_reply("DELETE_FAILED", str(exc))
        if outcome in ("finished_restore", "emptied"):
            return _error_reply("ENTRY_NOT_FOUND", f"Recently Deleted entry already restored: {token}")
        if outcome != "undone_restore":
            return _error_reply("DELETE_FAILED", f"Refusing to delete entry {token}: its restore cannot be undone")

    if listed is None:
        return _error_reply(
            "DELETE_FAILED",
            f"Refusing to permanently delete entry {token}: library list is unavailable or damaged",
        )

    if listed.holds(entry, rec_root, entry_dir):
        return _error_reply(
            "DELETE_FAILED",
            f"Refusing to permanently delete entry {token}: recording is still listed in Library",
        )

    try:
        removing = mark_dir_removing(entry_dir)
    except OSError as exc:
        return _error_reply("DELETE_FAILED", str(exc))

    emit(on_step, "entry_marked_removing")
    files_left = remove_marked_dir(
        removing,
        on_file_removed=lambda: emit(on_step, "file_removed"),
    )
    emit(on_step, "entry_removed")
    return {
        "success": True,
        "token": token,
        "filesLeft": files_left,
    }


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

        listed = load_listed(manager)
        return _delete_entry_locked(rd_root, rec_root, token, listed, on_step=on_step)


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

        listed = load_listed(manager)
        deleted: List[str] = []
        missing: List[str] = []
        failed: List[Dict[str, str]] = []
        total_files_left = 0

        for token in tokens:
            reply = _delete_entry_locked(rd_root, rec_root, token, listed, on_step=on_step)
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


def _length_in_seconds(row: Dict[str, Any]) -> Optional[float]:
    """The app stores the number in ``durationSeconds`` and a text such as ``1:05`` in ``duration``."""
    for value in (row.get("durationSeconds"), row.get("duration")):
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
            return value
    return None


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
        rec_root = recordings_root(recordings_dir) if recordings_dir else None
    except OSError:
        rec_root = None
    listed = Listed([])
    if rec_root is not None:
        meetings_path = rec_root / "meetings.json"
        if not is_link(meetings_path):
            try:
                library = meeting_store.parse_library(meetings_path.read_bytes())
            except OSError:
                pass
            else:
                if library.readable and not library.problem:
                    listed = Listed(library.rows)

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

        marker, marker_exists = read_restore_marker(child, entry)
        if marker_exists and marker is None:
            unreadable.append({"token": name, "reason": "damaged", "sizeBytes": folder_bytes})
            continue
        if rec_root is not None and goes_back_to_history(child, entry, rec_root, listed):
            continue

        deleted_at = parse_utc_iso(entry["deletedAt"])
        if deleted_at is None:
            unreadable.append({"token": name, "reason": "damaged", "sizeBytes": folder_bytes})
            continue

        days_left, due = compute_retention(deleted_at, now, clock_state, name)
        row = entry["row"]
        title = row.get("title")
        recorded_at = row.get("date")
        kept = kept_files(child, entry, rec_root)

        entries.append((
            deleted_at,
            name,
            {
                "token": name,
                "recordingId": entry["recordingId"],
                "title": title if isinstance(title, str) and title else None,
                "recordedAtIso": recorded_at if isinstance(recorded_at, str) and recorded_at else None,
                "durationSeconds": _length_in_seconds(row),
                "deletedAtIso": format_utc_iso(deleted_at),
                "daysLeft": days_left,
                "due": due,
                "sizeBytes": folder_bytes if folder_bytes is not None else 0,
                "fileCount": kept.count,
                "hasTranscript": _row_has_transcript(row) and "transcript" in kept.kinds,
                "hasSummary": _row_has_summary(row) and any(kind.startswith("summary") for kind in kept.kinds),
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
    on_step: Optional[Callable[[str], None]] = None,
) -> Dict[str, Any]:
    """Run the 30-day + 24-hour retention purge under the library lock.

    Never removes unreadable entries, entries of newer schema versions, or entries whose recording is still listed in History.
    """
    with manager._metadata_guard():
        rd_dir = Path(recently_deleted_dir)
        if not os.path.lexists(rd_dir):
            return {"ran": True, "purged": [], "filesLeft": 0}
        try:
            rd_root = check_root_dir(rd_dir, must_exist=True)
            rec_root = recordings_root(manager.recordings_dir)
        except OSError:
            return {"ran": False, "purged": [], "filesLeft": 0}

        total_files_left = cleanup_removing_dirs(rd_root)

        listed = load_listed(manager)
        if listed is None:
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
            # Never purge an entry whose recording is still listed in History, or may be missing its audio there.
            if listed.holds(entry, rec_root, child) or listed.lacks_audio_of(entry, rec_root):
                continue
            valid_entries[child.name] = deleted_at

        now = (clock or utc_now)()
        tokens_to_remove, state_written = evaluate_purge_clock(rd_root, valid_entries, now)
        if not state_written:
            return {"ran": True, "purged": [], "filesLeft": total_files_left}

        purged: List[str] = []
        for token in tokens_to_remove:
            reply = _delete_entry_locked(rd_root, rec_root, token, listed, on_step=on_step)
            if reply.get("success"):
                purged.append(token)
                total_files_left += int(reply.get("filesLeft", 0))

        return {"ran": True, "purged": purged, "filesLeft": total_files_left}
