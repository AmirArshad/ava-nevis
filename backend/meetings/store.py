"""Locked atomic meetings.json store helpers."""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import sys
import tempfile
import time
import uuid
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Dict, List, NamedTuple, Optional, Set, Tuple

from audio.disk_sync import flush_drive_cache
from transcription import captions as transcript_captions

_RACY_MTIME_WINDOW_NS = 25_000_000


def _metadata_stat_signature(path: Path) -> Optional[Tuple[int, int, int, int]]:
    try:
        st = os.stat(path)
    except OSError:
        return None
    return (st.st_mtime_ns, st.st_ctime_ns, st.st_size, st.st_ino)


@contextmanager
def metadata_guard(manager):
    """Serialize metadata operations across threads and processes."""
    with manager._metadata_thread_lock:
        with manager._metadata_file_lock:
            yield


class LibraryContents(NamedTuple):
    """What the library file holds. ``problem`` names the damage and is None for a sound file."""

    rows: List[Dict]  # Every row that is an object, each with a usable ID. True duplicates are still in it.
    parsed: object  # The JSON value as it was in the file.
    readable: bool  # False when the text or the JSON is broken.
    problem: Optional[str]


def _audio_stem(row: Dict) -> Optional[str]:
    audio_path = row.get('audioPath')
    if not isinstance(audio_path, str) or not audio_path:
        return None
    return re.split(r'[\\/]', audio_path)[-1].rpartition('.')[0].casefold() or None


def _free_id(row: Dict, taken: Set[str]) -> str:
    """An ID for a row that has none: the one in its audio file name, else one made from its content."""
    named = re.fullmatch(r'meeting_(\d{8}_\d{6}(?:_\d+)?)', _audio_stem(row) or '')
    if named and named.group(1) not in taken:
        return named.group(1)
    content = json.dumps(row, sort_keys=True).encode('utf-8')
    base = f'recovered_{hashlib.sha256(content).hexdigest()[:16]}'
    candidate = base
    counter = 1
    while candidate in taken:
        candidate = f'{base}_{counter}'
        counter += 1
    return candidate


def _attempt_id(row: Dict) -> Optional[str]:
    request = row.get('transcriptionRequest')
    attempt = request.get('attemptId') if isinstance(request, dict) else None
    return attempt.lower() if isinstance(attempt, str) else None


def _with_own_attempt(row: Dict) -> Dict:
    """Give a row its own attempt ID: the attempt names its transcript file, and a failed one removes it."""
    old = _attempt_id(row)
    new = str(uuid.uuid5(uuid.NAMESPACE_OID, f"{old}:{row['id']}"))
    row = {**row, 'transcriptionRequest': {**row['transcriptionRequest'], 'attemptId': new}}
    guard = row.get('transcriptionAttemptGuard')
    if isinstance(guard, dict) and str(guard.get('attemptId')).lower() == old:
        row['transcriptionAttemptGuard'] = {**guard, 'attemptId': new}
    return row


def _with_usable_ids(rows: List[Dict]) -> Tuple[List[Dict], Optional[str]]:
    """Give a stable ID to each row without one, and to a second recording under an ID in use."""
    def usable(row):
        return isinstance(row.get('id'), str) and bool(row['id'].strip())

    taken = {row['id'] for row in rows if usable(row)}
    attempts = [_attempt_id(row) for row in rows]
    stems_by_id: Dict[str, Set[Optional[str]]] = {}
    result = []
    problem = None
    for row in rows:
        stem = _audio_stem(row)
        if usable(row):
            stems = stems_by_id.setdefault(row['id'], set())
            another_recording = bool(stem and stems and stem not in stems)
            if stems:
                problem = 'recordings share an ID'
            stems.add(stem)
            if not another_recording:
                result.append(row)
                continue
        else:
            problem = 'recordings without an ID'
        row = {**row, 'id': _free_id(row, taken)}
        taken.add(row['id'])
        attempt = _attempt_id(row)
        if attempt and attempts.count(attempt) > 1:
            row = _with_own_attempt(row)
        result.append(row)
    return result, problem


def parse_library(raw_bytes: bytes) -> LibraryContents:
    """Read every sound row out of the library file, whatever shape the file is in."""
    encoding = json.detect_encoding(raw_bytes)
    readable = True
    problem = None
    try:
        text = raw_bytes.decode(encoding)
    except UnicodeDecodeError:
        text = raw_bytes.decode(encoding, errors='replace')
        readable = False
        problem = 'invalid characters'
    try:
        parsed = json.loads(text)
    except (ValueError, RecursionError) as exc:
        return LibraryContents([], None, False, f'invalid JSON: {str(exc)[:200]}')

    items = parsed
    if not isinstance(items, list):
        problem = problem or 'not a list of recordings'
        items = parsed.get('meetings') if isinstance(parsed, dict) else None
        items = items if isinstance(items, list) else []
    rows = [item for item in items if isinstance(item, dict)]
    if len(rows) != len(items):
        problem = problem or 'entries that are not recordings'
    rows, id_problem = _with_usable_ids(rows)
    return LibraryContents(rows, parsed, readable, problem or id_problem)


def read_library(manager) -> LibraryContents:
    """Read the library file. Needs the metadata guard.

    A damaged one gets an exact copy, and the leftovers it can no longer account for are recorded.
    When that fails, reading goes on, and the next save tries again and refuses to continue without it.
    """
    manager._meetings_raw_cache = None
    sig = _metadata_stat_signature(manager.metadata_file)
    raw_bytes = manager.metadata_file.read_bytes()
    contents = parse_library(raw_bytes)
    manager._unsecured_damage = None
    if not contents.problem:
        manager._meetings_raw_cache = (sig, raw_bytes) if sig is not None else None
    else:
        manager._unsecured_damage = raw_bytes
        try:
            backup_path = _secure_damage(manager)
            print(
                f"Warning: meetings metadata was corrupt ({contents.problem}) "
                f"and has been backed up to {backup_path.name}",
                file=sys.stderr,
            )
        except OSError as exc:
            print(
                f"Warning: meetings metadata is corrupt ({contents.problem}) and could not be backed up: {exc}",
                file=sys.stderr,
            )
    return contents


def _secure_damage(manager) -> Path:
    """Make it safe to overwrite the damaged library file. Raises when that fails."""
    backup_path = manager._backup_corrupt_metadata(manager._unsecured_damage)
    manager._record_leftovers_in_doubt()
    manager._unsecured_damage = None
    return backup_path


def load_meetings_unlocked(manager) -> List[Dict]:
    """Load meetings without acquiring the metadata guard."""
    cache = getattr(manager, '_meetings_raw_cache', None)
    sig = _metadata_stat_signature(manager.metadata_file)
    if (
        cache is not None
        and sig is not None
        and cache[0] == sig
        and abs(time.time_ns() - sig[0]) >= _RACY_MTIME_WINDOW_NS
    ):
        return json.loads(cache[1])

    try:
        return read_library(manager).rows
    except FileNotFoundError:
        return []


def wait_for_file(file_path: Path, attempts: int = 5, delay_seconds: float = 0.1) -> bool:
    """Wait briefly for a file to appear.

    Uses ``meeting_manager.time`` so characterization tests that monkeypatch
    ``meeting_manager.time.sleep`` still intercept the wait loop.
    """
    # Lazy import avoids circular import at module load time.
    import meeting_manager as meeting_manager_module

    time_mod = meeting_manager_module.time
    for attempt in range(attempts):
        if file_path.is_file():
            return True
        if attempt < attempts - 1:
            time_mod.sleep(delay_seconds)
    return False


def flush_file(path: Path) -> None:
    """Force a finished file to disk. Raises when the disk refuses."""
    # Windows needs a writable handle for FlushFileBuffers.
    path.chmod(path.stat().st_mode | stat.S_IWRITE)
    with path.open('r+b') as handle:
        os.fsync(handle.fileno())
        flush_drive_cache(handle.fileno())


def _existing_backup(manager, raw_bytes: bytes) -> Optional[Path]:
    for path in sorted(manager.recordings_dir.glob('meetings.corrupt.*.json')):
        try:
            if (not path.is_symlink() and path.is_file() and path.stat().st_size == len(raw_bytes)
                    and path.read_bytes() == raw_bytes):
                return path
        except OSError:
            continue
    return None


def backup_corrupt_metadata(manager, raw_bytes: bytes) -> Path:
    """Keep the exact bytes of a damaged library file on disk, once. Raises when that fails."""
    existing = _existing_backup(manager, raw_bytes)
    if existing is not None:
        flush_file(existing)
        return existing

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    backup_path = manager.recordings_dir / f"meetings.corrupt.{timestamp}.json"
    counter = 1
    while os.path.lexists(backup_path):
        backup_path = manager.recordings_dir / f"meetings.corrupt.{timestamp}_{counter}.json"
        counter += 1

    try:
        # Private like the library file itself.
        with open(backup_path, 'xb', opener=lambda path, flags: os.open(path, flags, 0o600)) as f:
            f.write(raw_bytes)
            f.flush()
            os.fsync(f.fileno())
            flush_drive_cache(f.fileno())
    except BaseException:
        try:
            backup_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    sync_directory(os, manager.recordings_dir)
    return backup_path


def sync_directory(os_mod, directory: Path) -> None:
    """Flush a directory entry to disk where the platform allows it. Never raises for a refusal."""
    try:
        dir_fd = os_mod.open(directory, os_mod.O_RDONLY)
        try:
            os_mod.fsync(dir_fd)
            flush_drive_cache(dir_fd)
        finally:
            os_mod.close(dir_fd)
    except (AttributeError, OSError):
        pass  # Directory fsync is unavailable on Windows.


def write_atomically(folder: Path, target: Path, payload: bytes) -> None:
    """Replace a file through a temp file that is already on disk.

    Uses ``meeting_manager.os`` so characterization tests that monkeypatch
    ``meeting_manager.os.replace`` still intercept the atomic write.
    """
    # Lazy import avoids circular import at module load time.
    import meeting_manager as meeting_manager_module

    os_mod = meeting_manager_module.os
    temp_fd, temp_path = tempfile.mkstemp(
        prefix='meetings.',
        suffix='.tmp',
        dir=str(folder),
    )

    try:
        with os_mod.fdopen(temp_fd, 'wb') as f:
            f.write(payload)
            f.flush()
            os_mod.fsync(f.fileno())
            flush_drive_cache(f.fileno())

        transcript_captions.replace_with_retry(temp_path, target)
        sync_directory(os_mod, folder)
    finally:
        if os_mod.path.exists(temp_path):
            os_mod.unlink(temp_path)


def remove_unfinished_saves(manager) -> None:
    """The temporary files of a save that was cut off. They hold titles of recordings that may be deleted since.

    Needs the metadata guard. Beside a list that is damaged, empty or missing they may be of use, and stay.
    """
    left = [path for path in manager.recordings_dir.glob('meetings.*.tmp')
            if re.fullmatch(r'meetings\.[a-z0-9_]{8}\.tmp', path.name)]
    if not left:
        return
    try:
        contents = read_library(manager)
    except OSError:
        return
    if not contents.readable or contents.problem or not contents.rows:
        return
    for path in left:
        try:
            if path.is_file() and not path.is_symlink():
                path.unlink()
        except OSError:
            pass  # The next scan tries again.


def json_bytes(data, *, allow_nan: bool = True) -> bytes:
    """The text of a file of the library. Half an emoji, as a program that cuts text can leave it, stays as it is."""
    try:
        return json.dumps(data, indent=2, ensure_ascii=False, allow_nan=allow_nan).encode('utf-8')
    except UnicodeEncodeError:
        return json.dumps(data, indent=2, allow_nan=allow_nan).encode('utf-8')


def save_meetings_unlocked(manager, meetings: List[Dict]):
    """Atomically save meetings without acquiring the metadata guard."""
    if manager._unsecured_damage is not None:
        _secure_damage(manager)
    elif not manager.metadata_file.exists():
        manager._record_leftovers_in_doubt(library_missing=True)
    payload = json_bytes(meetings)
    manager._meetings_raw_cache = None
    write_atomically(manager.recordings_dir, manager.metadata_file, payload)
    new_sig = _metadata_stat_signature(manager.metadata_file)
    manager._meetings_raw_cache = (new_sig, payload) if new_sig is not None else None


def list_meetings_locked(manager) -> List[Dict]:
    """Load and deduplicate meetings while already holding the metadata guard."""
    meetings = manager._load_meetings_unlocked()

    seen_ids = set()
    unique_meetings = []
    duplicates_found = 0
    is_sorted_desc = True
    prev_date = None

    for meeting in meetings:
        meeting_id = meeting.get('id')
        if meeting_id not in seen_ids:
            seen_ids.add(meeting_id)
            unique_meetings.append(meeting)
            date_val = meeting.get('date', '')
            if not isinstance(date_val, str):
                date_val = ''
            if prev_date is not None and date_val > prev_date:
                is_sorted_desc = False
            prev_date = date_val
        else:
            duplicates_found += 1

    # Without a backup the duplicates only stay out of the answer, not out of the file.
    if duplicates_found > 0 and manager._unsecured_damage is None:
        print(f"Warning: Found and removed {duplicates_found} duplicate meeting(s) from database", file=sys.stderr)
        manager._save_meetings_unlocked(unique_meetings)

    if not is_sorted_desc:
        unique_meetings.sort(key=lambda m: m['date'] if isinstance(m.get('date'), str) else '', reverse=True)
    return unique_meetings


def save_meetings(manager, meetings: List[Dict]):
    """Save meetings list to JSON file."""
    with manager._metadata_guard():
        manager._save_meetings_unlocked(meetings)
