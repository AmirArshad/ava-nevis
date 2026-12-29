"""A capture whose recording was saved, while the saved audio file is gone.

The raw audio could be saved again. That is offered only when the recording is known to be lost by accident:
History still lists it without its audio, or it was saved and never reached History. A recording that was
deleted, that lies in Recently Deleted, or that History may hold under a name we cannot tie to this capture,
is never offered. Any doubt counts as "not known". Read-only.
"""

from __future__ import annotations

import os
import stat
from pathlib import Path
from typing import Any, Dict, Iterable, List, NamedTuple, Optional, Set

from .capture_folders import is_link
from .kept_captures import capture_folders
from .leftovers import names_of_leftovers
from .recently_deleted import folder_beside
from .recently_deleted_io import is_removing_name, read_entry_file
from .recording_file_names import file_name_of
from .store import parse_library

AUDIO_SUFFIXES = ('.opus', '.wav')
HANDOFF_SUFFIX = '.recovery-request.json'


class LostFile(NamedTuple):
    """``row`` is the recording in History, or None for one that never got there. ``stem`` names its audio."""
    row: Optional[Dict[str, Any]]
    stem: str


def _is_gone(path: Path) -> bool:
    """Whether the folder certainly has no such name. An error of the disk says nothing."""
    try:
        path.lstat()
    except FileNotFoundError:
        return True
    except OSError:
        return False
    return False


def _names_of(stem: str) -> Set[str]:
    return {f'{stem}{suffix}' for suffix in AUDIO_SUFFIXES}


def _is_listed_here(root: Path, raw_path: object) -> bool:
    """A path into another folder can be a drive that is not connected."""
    try:
        return isinstance(raw_path, str) and Path(raw_path).parent.resolve(strict=True) == root
    except (OSError, ValueError, RuntimeError):
        return False


def _row_of(rows: Iterable[Dict[str, Any]], data: Dict[str, Any], stems: Set[str]) -> Optional[Dict[str, Any]]:
    """The recording of this capture: by the name of its audio, or by the attempt that Record gave to both."""
    attempt = (data.get('transcriptionSelection') or {}).get('attemptId')

    def belongs(row: Dict[str, Any]) -> bool:
        raw_path = row.get('audioPath')
        if isinstance(raw_path, str) and Path(file_name_of(raw_path)).stem in stems:
            return True
        runs = (row.get('transcriptionRequest'), row.get('transcriptionResult'))
        return bool(attempt) and any(isinstance(run, dict) and run.get('attemptId') == attempt for run in runs)

    found = [row for row in rows if belongs(row)]
    return found[0] if len(found) == 1 else None


def _names_in_recently_deleted(recordings_dir: Path) -> Optional[Set[str]]:
    """The names of the files there, or None when one entry cannot be read."""
    folder = folder_beside(recordings_dir)  # Beside the link when the recordings folder is one.
    if not os.path.lexists(folder):
        return set()
    if is_link(folder):
        return None
    names: Set[str] = set()
    try:
        for child in folder.iterdir():
            if is_removing_name(child.name) or not stat.S_ISDIR(child.lstat().st_mode):
                continue
            entry, _reason = read_entry_file(child, child.name)
            if entry is None:
                return None
            names.update(item['realName'] for item in entry['files'])
            names.add(file_name_of(str(entry['row'].get('audioPath') or '')))
    except OSError:
        return None
    return names


def has_lost_its_saved_file(root: Path, data: Dict[str, Any]) -> bool:
    """Whether the capture says that its recording was saved, and no such file is beside it."""
    saved = data.get('finalRelativePath')
    if data.get('state') != 'complete' or not isinstance(saved, str) or not saved:
        return False
    names = _names_of(str(data.get('outputStem'))) | _names_of(Path(saved).stem)
    return not any(os.path.lexists(root / name) for name in names)


def find_lost_file(recordings_dir: Path, data: Dict[str, Any]) -> Optional[LostFile]:
    """What to save again, or None when it is not known that the recording was lost by accident."""
    if not has_lost_its_saved_file(recordings_dir, data):
        return None
    try:
        root = recordings_dir.resolve(strict=True)
        library = parse_library((root / 'meetings.json').read_bytes())
    except (OSError, RuntimeError):
        return None  # Without a list nobody can say what was deleted.
    if library.problem is not None:
        return None
    capture_stem = str(data['outputStem'])
    row = _row_of(library.rows, data, {capture_stem, Path(data['finalRelativePath']).stem})
    if row is not None:
        if not _is_listed_here(root, row.get('audioPath')):
            return None
        stem = Path(file_name_of(row['audioPath'])).stem
    elif os.path.isfile(root / f'{capture_stem}{HANDOFF_SUFFIX}'):
        # Adding a recording to History and deleting one both take this file along.
        stem = capture_stem
    else:
        return None
    names = _names_of(capture_stem) | _names_of(stem)
    if row is not None:
        names.add(file_name_of(row['audioPath']))
    if not all(_is_gone(root / name) for name in names):
        return None
    deleted = _names_in_recently_deleted(recordings_dir)
    if deleted is None or names & deleted or names & names_of_leftovers(root):
        return None
    return LostFile(row, stem)


def may_need_its_handoff(recordings_dir: Path, stem: str) -> bool:
    """Whether a recording of this name that is not in History and lost its file may still be saved again.

    Any doubt counts as yes here, because the handoff is all that ties the capture to it. Not one that was deleted:
    its handoff would bring it back once Recently Deleted has let go of it.
    """
    from audio.capture_recovery import read_capture_manifest

    names = _names_of(stem)
    is_waiting = False
    for session_dir in capture_folders(recordings_dir.iterdir()):
        data, problem = read_capture_manifest(session_dir)
        if data is None:
            is_waiting |= problem is not None and session_dir.stem == stem
        elif data['state'] == 'complete' and data['outputStem'] == stem:
            is_waiting = True
            names |= _names_of(Path(str(data.get('finalRelativePath') or stem)).stem)
    if not is_waiting:
        return False
    deleted = _names_in_recently_deleted(recordings_dir) or set()
    return not names & (deleted | names_of_leftovers(recordings_dir))


def find_saved_recording(recordings_dir: Path, data: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """The recording of this complete capture in History, or None."""
    if data.get('state') != 'complete' or not isinstance(data.get('finalRelativePath'), str):
        return None
    try:
        library = parse_library((recordings_dir / 'meetings.json').read_bytes())
    except OSError:
        return None
    if library.problem is not None:
        return None
    return _row_of(library.rows, data, {str(data['outputStem']), Path(data['finalRelativePath']).stem})


def has_its_request(row: Optional[Dict[str, Any]]) -> bool:
    """Whether History already got the request of the capture. It must not come a second time then.

    The transcript can be finished, or made with other choices since.
    """
    return bool(row and (row.get('transcriptionRequest') or row.get('transcriptionResult')))


def put_audio_back_if_gone(manager, row: Dict[str, Any], audio: Path) -> None:
    """The end of a save that was cut off after the file had its name."""
    if _is_listed_here(audio.parent, row.get('audioPath')) and _is_gone(Path(row['audioPath'])):
        put_audio_back(manager, LostFile(row, audio.stem), audio)


def put_audio_back(manager, lost: LostFile, audio: Path) -> None:
    """Let the recording in History name the new file. Raises when it is no longer there or has its audio."""
    with manager._metadata_guard():
        meetings: List[Dict[str, Any]] = manager._list_meetings_locked()
        meeting = next((item for item in meetings if item['id'] == lost.row['id']), None)
        if meeting is None or meeting.get('audioPath') != lost.row.get('audioPath'):
            raise ValueError('The recording changed in History')
        if file_name_of(meeting['audioPath']) == audio.name:
            return
        if not _is_gone(Path(meeting['audioPath'])):
            raise ValueError('The saved file of the recording is there again')
        meeting['audioPath'] = str(manager.recordings_dir.absolute() / audio.name)
        manager._save_meetings_unlocked(meetings)
