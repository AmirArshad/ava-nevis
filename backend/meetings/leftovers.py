"""Settle the files that an interrupted delete left behind.

Up to v0.5.4 a delete renamed the files, saved the library, then removed the renamed files. The user may
go back to that version and return, so its leftovers are still settled here. When it was cut off in between, the library decides: a file that is still listed, or that belongs to a listed recording
by its name, is put back. Any other is removed.

A library that lost recordings makes their leftovers look deleted. So the names of the leftovers
and unfinished imports of that moment go into ``DOUBT_FILE`` when the library file is found damaged
or empty, or is written again after it went missing. The leftovers of earlier versions go in too,
once, when this version first looks at the folder. Nothing in it is removed because a row is missing.
"""

from __future__ import annotations

import json
import os
import re
import stat
import sys
from pathlib import Path
from typing import Dict, List, Optional, Set, Tuple

from . import store as meeting_store
from .capture_folders import is_link
from .recording_file_names import RecordingsByName, file_name_of

DOUBT_FILE = '.library-leftovers-to-keep'

_TOMBSTONE_NAME = re.compile(r'\.(.+)\.deleting\.\d+(?:\.\d+)?')


def _find_leftovers(recordings_dir: Path) -> List[Path]:
    """Regular files with a tombstone name, newest first. Does not follow links."""
    found = []
    for folder, folders, names in os.walk(recordings_dir):
        # os.walk goes into a junction, and what is behind one is not the library's.
        folders[:] = [name for name in folders if not is_link(Path(folder, name))]
        for name in names:
            if not _TOMBSTONE_NAME.fullmatch(name):
                continue
            path = Path(folder, name)
            try:
                info = path.lstat()
            except OSError:
                continue
            if stat.S_ISREG(info.st_mode):
                found.append((info.st_mtime_ns, path))
    return [path for _time, path in sorted(found, reverse=True)]


def names_of_leftovers(recordings_dir: Path) -> Set[str]:
    """The names that the files of cut-off deletes had before. A scan can still put them back."""
    return {_TOMBSTONE_NAME.fullmatch(path.name).group(1) for path in _find_leftovers(recordings_dir)}


def _doubt_name(recordings_dir: Path, path: Path) -> str:
    return path.relative_to(recordings_dir).as_posix()


def _read_doubt(recordings_dir: Path) -> Optional[Set[str]]:
    """The names to keep, or None when they cannot be read. Raises FileNotFoundError when never written."""
    try:
        names = json.loads((recordings_dir / DOUBT_FILE).read_bytes())
    except FileNotFoundError:
        raise
    except (OSError, ValueError):
        return None
    return {str(name) for name in names} if isinstance(names, list) else None


def record_doubt(manager, *, library_missing: bool = False, imports: bool = True) -> None:
    """Remember, on disk, what must not be removed later. Raises when that fails."""
    folder = manager.recordings_dir
    current = {_doubt_name(folder, path) for path in _find_leftovers(folder)}
    if imports:
        current.update(path.name for path in folder.glob('.meeting-import-*'))
    if library_missing and not current:
        return  # A new library. Later leftovers can only come from recordings it lists.
    try:
        known = _read_doubt(folder)
        if known is None or current <= known:
            return  # An unreadable record already keeps everything.
    except FileNotFoundError:
        known = set()
    payload = json.dumps(sorted(known | current), indent=2).encode('utf-8')
    meeting_store.write_atomically(folder, folder / DOUBT_FILE, payload)


def names_in_doubt(manager) -> Optional[Set[str]]:
    """The names that must be kept, or None when everything must be kept."""
    try:
        return _read_doubt(manager.recordings_dir)
    except FileNotFoundError:
        pass
    # Only earlier versions worked here. They could lose the library without a trace, so none of
    # their leftovers can be judged. They settled unfinished imports themselves, except after damage.
    try:
        record_doubt(manager, imports=any(manager.recordings_dir.glob('meetings.corrupt.*.json')))
        return _read_doubt(manager.recordings_dir)
    except OSError as exc:
        print(f"Warning: Could not record the leftovers to keep: {exc}", file=sys.stderr)
        return None


def references_by_name(rows: List[Dict]) -> Dict[str, List[str]]:
    """Every file path the rows refer to, by file name in lower case."""
    references: Dict[str, List[str]] = {}

    def add(raw_path: str) -> None:
        names = {file_name_of(raw_path).casefold()}
        if any('~' in name for name in names):
            # It can be the short name that Windows gives a file beside its own (``ORIGIN~1.WAV``).
            names.update(Path(key).name for key in [_path_key(raw_path)] if key)
        for name in names:
            references.setdefault(name, []).append(raw_path)

    for row in rows:
        audio_path = row.get('audioPath')
        if isinstance(audio_path, str):
            add(f"{audio_path.rpartition('.')[0]}.captions.json")
        pending: List[object] = [row]
        while pending:
            value = pending.pop()
            if isinstance(value, dict):
                pending.extend(value.values())
                for key, item in value.items():
                    if isinstance(item, str) and str(key).endswith('Path'):
                        add(item)
            elif isinstance(value, list):
                pending.extend(value)
    return references


def _path_key(path) -> Optional[str]:
    try:
        return str(Path(path).resolve(strict=False)).casefold()
    except (OSError, ValueError, RuntimeError):
        return None


def is_referenced(references: Dict[str, List[str]], path: Path, *, tell_case_apart: bool = False) -> bool:
    key = _path_key(path)
    return key is not None and any(
        _path_key(raw) == key and not (tell_case_apart and _are_two_files(raw, path))
        for raw in references.get(path.name.casefold(), ()))


def _are_two_files(raw_path: str, path: Path) -> bool:
    """Whether the disk holds both, as different files. False when it cannot say, or one of them is missing."""
    try:
        return not os.path.samefile(raw_path, path)
    except (OSError, ValueError):
        return False


def is_in(root: Path, raw_path: str) -> bool:
    try:
        return Path(raw_path).resolve(strict=False).is_relative_to(root)
    except (OSError, ValueError, RuntimeError):
        return False


def is_used(references: Dict[str, List[str]], root: Path, path: Path, *, tell_case_apart: bool = False) -> bool:
    """Whether the rows name the file, also under another folder.

    A recording from a folder that was moved is played from this one after a repair.
    Two names that differ only in case count as one file. With ``tell_case_apart`` they do not when the disk
    holds both.
    """
    return is_referenced(references, path, tell_case_apart=tell_case_apart) or any(
        not is_in(root, raw) for raw in references.get(path.name.casefold(), ()))


def _judge(recordings_dir: Path, leftovers: List[Path], library: meeting_store.LibraryContents,
           doubt: Optional[Set[str]]) -> List[Tuple[Path, Path, str]]:
    """Each leftover with its original path and ``put-back``, ``remove`` or ``keep``. Changes nothing."""
    # The rows still hold duplicates here, so no reference is lost before it was looked at.
    references = references_by_name(library.rows)
    recordings = RecordingsByName(library.rows)
    can_remove = doubt is not None and not library.problem and all(
        isinstance(row.get('audioPath'), str) and row['audioPath'] for row in library.rows
    )
    judged = []
    for leftover in leftovers:
        original = leftover.with_name(_TOMBSTONE_NAME.fullmatch(leftover.name).group(1))
        fate = 'keep'
        if is_referenced(references, original) or recordings.own(original, leftover):
            fate = 'put-back'
        elif (
            can_remove
            and leftover.parent == recordings_dir
            and _doubt_name(recordings_dir, leftover) not in doubt
            # Listed under another folder, for example after the recordings were moved.
            and original.name.casefold() not in references
        ):
            fate = 'remove'
        judged.append((leftover, original, fate))
    return judged


def leftovers_in_doubt(recordings_dir: Path, library: Optional[meeting_store.LibraryContents]) -> List[Path]:
    """The leftovers that no scan removes or puts back. ``library`` is None when there is no list. Read-only."""
    leftovers = _find_leftovers(recordings_dir)
    if not leftovers or library is None or not library.rows:
        return leftovers
    try:
        doubt = _read_doubt(recordings_dir)
    except FileNotFoundError:
        doubt = None
    return [leftover for leftover, _original, fate in _judge(recordings_dir, leftovers, library, doubt)
            if fate == 'keep']


def _put_back(leftover: Path, original: Path) -> bool:
    if os.path.lexists(original):
        print(f"Warning: Kept {leftover.name}: {original.name} exists again", file=sys.stderr)
        return False
    os.rename(leftover, original)
    print(f"Restored {original.name} after an interrupted delete", file=sys.stderr)
    return True


def settle_interrupted_deletes(manager) -> None:
    """Put back or remove each leftover. Needs the metadata guard. A stuck file waits for the next scan."""
    doubt = names_in_doubt(manager)
    leftovers = _find_leftovers(manager.recordings_dir)
    if not leftovers:
        return
    try:
        library = meeting_store.read_library(manager)
    except FileNotFoundError:
        return
    if not library.rows and not library.problem:
        # The last recording was deleted, or the list was lost. The file does not tell which.
        try:
            record_doubt(manager)
        except OSError as exc:
            print(f"Warning: Could not record the leftovers to keep: {exc}", file=sys.stderr)
        return
    changed = set()
    for leftover, original, fate in _judge(manager.recordings_dir, leftovers, library, doubt):
        try:
            if fate == 'put-back':
                if _put_back(leftover, original):
                    changed.add(leftover.parent)
            elif fate == 'remove':
                leftover.unlink()
                changed.add(leftover.parent)
                print(f"Removed {original.name} after an interrupted delete", file=sys.stderr)
        except OSError as exc:
            print(f"Warning: Could not settle {leftover.name}: {exc}", file=sys.stderr)
    for folder in changed:
        meeting_store.sync_directory(os, folder)
