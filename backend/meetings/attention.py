"""What in the recordings folder needs the user's attention. Read-only.

The start-up look for captures and the scan repair what they can. This says what is left: it takes no
lock file, makes no copy and writes nothing, so asking twice gives the same answer. The caller sees to
it that no delete, import or scan runs meanwhile.
"""

from __future__ import annotations

import fnmatch
import hashlib
import os
import stat
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Dict, Iterable, List, NamedTuple, Optional, Set, Tuple

from audio.capture_recovery import (
    candidate_from_manifest,
    find_recording_to_save_again,
    has_no_saved_file_left,
    is_saved_without_its_desktop_audio,
    read_capture_manifest,
)

from . import scan_import as meeting_scan
from .capture_folders import CAPTURE_CREATION_LOCK, CAPTURE_LOCK, CAPTURE_MANIFEST
from .kept_captures import (
    capture_folders,
    describe_capture_without_manifest,
    describe_kept_files,
    is_held,
    iso_time,
)
from .leftovers import leftovers_in_doubt
from .recording_file_names import file_name_of, is_utf8
from .store import LibraryContents, parse_library

LIBRARY_FILE = "meetings.json"
RECENT = timedelta(days=7)
# The size up to which main reads the list too. A larger one is not opened a second time to be counted.
MAX_COUNTED_BYTES = 50 * 1024 * 1024
_PLACEHOLDER_PREFIXES = (
    "# Recording Awaiting Transcription\n\n",
    "# Recording Saved Before Quit\n\n",
    "# Recording Ended Early\n\n",
    "# Recording Recovered After Unexpected Exit\n\n",
)
_TRANSCRIPT_PREFIX_CHARS = 8192
_MAX_CORRUPT_BACKUP_CACHE = 64
# Read-only in-process cache of corrupt backup counts/hashes keyed by (path, mtime_ns, size, ino).
_CORRUPT_BACKUP_CACHE: Dict[Tuple[str, int, int, int], Tuple[int, bytes]] = {}


NOTHING = {"folderUnreadable": False, "captures": [], "damagedList": None, "missingAudio": [],
           "keptInDoubt": None, "leftOut": []}


class _Library(NamedTuple):
    raw: Optional[bytes]  # None when there is no list.
    contents: Optional[LibraryContents]
    rows: List[Dict]  # As History shows them: each recording once.


def _unique_rows(contents: LibraryContents) -> List[Dict]:
    return list({row["id"]: row for row in reversed(contents.rows)}.values())[::-1]


def _read_library(file: Path) -> _Library:
    """Raises when the list is there and cannot be read: then nothing can be said about any file."""
    try:
        raw = file.read_bytes()
    except FileNotFoundError:
        return _Library(None, None, [])
    contents = parse_library(raw)
    return _Library(raw, contents, _unique_rows(contents))


def _signature(file: Path):
    try:
        info = os.stat(file)
    except OSError:
        return None
    return info.st_mtime_ns, info.st_size, info.st_ino


def _text(value: object) -> Optional[str]:
    return value if isinstance(value, str) and value.strip() else None


# --- captures ------------------------------------------------------------------------------------

def _start_in_name(session_dir: Path) -> Optional[str]:
    """The start that the recorder wrote into the folder name, in UTC."""
    started = meeting_scan.recorder_file_local_start(session_dir.name)
    return iso_time(started.timestamp()).replace(".000Z", "Z") if started else None


def _describe_capture(session_dir: Path, rows: List[Dict]) -> Optional[Dict[str, Any]]:
    """None for a capture that is in use, discarded or empty. The next clean-up removes the last two."""
    data, reason = read_capture_manifest(session_dir)
    if data is None and reason is None:
        described = describe_capture_without_manifest(session_dir)
        size = described and described["totalBytes"]
        return described and _capture_entry("no-manifest", session_dir, approxBytes=size)
    if data is not None and meeting_scan.has_nothing_to_recover(session_dir):
        return None
    if data is None:
        entry = _capture_entry("unreadable", session_dir, reason=reason,
                               approxBytes=describe_kept_files(session_dir)["totalBytes"])
    else:
        known = candidate_from_manifest(session_dir, data)
        kept = is_saved_without_its_desktop_audio(data)
        gone = has_no_saved_file_left(session_dir.parent, session_dir, data)
        lost = find_recording_to_save_again(session_dir.parent, session_dir, data) if gone else None
        kind = "saved-gone" if lost else "desktop-kept" if kept else "raw-kept" if gone else "recoverable"
        entry = _capture_entry(
            kind, session_dir,
            **{key: known[key] for key in ("startedAtIso", "approxDurationSeconds", "approxBytes")},
            **({"missingEnd": known["missingEnd"]} if "missingEnd" in known else {}),
        )
        if lost:
            row = lost.row or {}
            entry.update(meetingId=row.get("id"), title=_text(row.get("title")))
        elif kept:
            saved = next((row for row in rows if isinstance(row.get("audioPath"), str)
                          and Path(file_name_of(row["audioPath"])).stem == data["outputStem"]), {})
            entry.update(meetingId=saved.get("id"), title=_text(saved.get("title")))
    # Looked at last: a recorder takes the lock before it writes, and a finished one deletes the manifest.
    if is_held(session_dir / CAPTURE_LOCK) or not (session_dir / CAPTURE_MANIFEST).is_file():
        return None
    return entry


def _capture_entry(kind: str, session_dir: Path, **fields: Any) -> Dict[str, Any]:
    return {"kind": kind, "folderName": session_dir.name, "startedAtIso": _start_in_name(session_dir),
            "approxDurationSeconds": None, "approxBytes": None, **fields}


def _captures(root: Path, entries: Iterable[Path], rows: List[Dict]) -> List[Dict[str, Any]]:
    # While a recorder creates a capture, its folder is there without a lock and a manifest.
    creating = is_held(root / CAPTURE_CREATION_LOCK)
    found = []
    for session_dir in capture_folders(entries):
        try:
            entry = _describe_capture(session_dir, rows)
        except OSError:
            continue  # It is being deleted.
        if entry is not None and not (creating and entry["kind"] == "no-manifest"):
            found.append(entry)
    return found


# --- the damaged list ----------------------------------------------------------------------------

def _inspect_corrupt_backup(path: Path, info: os.stat_result) -> Tuple[int, bytes]:
    """Read a corrupt backup once per (path, mtime_ns, size, ino) and cache (row_count, sha256)."""
    cache_key = (str(path), info.st_mtime_ns, info.st_size, info.st_ino)
    cached = _CORRUPT_BACKUP_CACHE.get(cache_key)
    if cached is not None:
        return cached
    read = _read_library(path)
    digest = hashlib.sha256(read.raw or b"").digest()
    entry = (len(read.rows), digest)
    if len(_CORRUPT_BACKUP_CACHE) >= _MAX_CORRUPT_BACKUP_CACHE:
        _CORRUPT_BACKUP_CACHE.pop(next(iter(_CORRUPT_BACKUP_CACHE)))
    _CORRUPT_BACKUP_CACHE[cache_key] = entry
    return entry


def _damaged_list(entries: Iterable[Path], library: _Library, now: datetime) -> Optional[Dict[str, Any]]:
    copies = []
    for path in entries:
        if not fnmatch.fnmatchcase(path.name, "meetings.corrupt.*.json"):
            continue
        try:
            info = path.lstat()
        except OSError:
            continue
        if stat.S_ISREG(info.st_mode):
            copies.append((info, path))
    copies.sort(key=lambda copy: (copy[0].st_mtime, copy[1].name), reverse=True)
    damaged = library.contents is not None and library.contents.problem is not None
    library_digest: Optional[bytes] = None
    copied = False
    described = []
    for info, path in copies:
        recent = info.st_mtime > (now - RECENT).timestamp()
        kept = None
        same_size = damaged and info.st_size == len(library.raw)
        if (recent or not described or same_size) and info.st_size <= MAX_COUNTED_BYTES:
            try:
                row_count, backup_digest = _inspect_corrupt_backup(path, info)
                if same_size and not copied:
                    if library_digest is None:
                        library_digest = hashlib.sha256(library.raw or b"").digest()
                    copied = backup_digest == library_digest
                kept = row_count if recent or not described else None
            except OSError:
                pass  # It is still named, only without a count.
        described.append({"name": path.name, "sizeBytes": info.st_size, "modifiedIso": iso_time(info.st_mtime),
                          "recent": recent, "recordingsKept": kept})
    if not damaged and not described:
        return None
    current = {"copied": copied, "recordingsKept": len(library.rows)} if damaged else None
    return {"current": current, "copies": described}


# --- missing audio -------------------------------------------------------------------------------

def _is_missing(root: Path, raw_path: object, names: Set[str]) -> bool:
    """Whether the recordings folder certainly has no such file.

    A file with the name in the folder counts, whatever the path says. The path itself is only tried
    for a name that is not in the list of the folder: the disk may know the file under another
    spelling. What is outside the folder, or cannot be looked at, is not called missing.
    """
    if not isinstance(raw_path, str) or not raw_path.strip():
        return True
    if file_name_of(raw_path) in names:
        return False
    path = root / raw_path
    try:
        if _leads_out_of(root, path):
            return True
        return not stat.S_ISREG(os.stat(path).st_mode)
    except (FileNotFoundError, NotADirectoryError):
        pass
    except (OSError, ValueError):
        return False
    try:
        return path.resolve(strict=False).is_relative_to(root.resolve(strict=False))
    except (OSError, ValueError, RuntimeError):
        return False


def _leads_out_of(root: Path, path: Path) -> bool:
    """Whether a link in the folder stands in the way. The app opens no recording through one."""
    real_root = root.resolve(strict=False)
    named_here = Path(os.path.normpath(path)).is_relative_to(root) or path.parent.resolve(strict=False).is_relative_to(real_root)
    return named_here and (path.is_symlink() or not path.resolve(strict=False).is_relative_to(real_root))


def _is_real_transcript(path: Path) -> bool:
    """Check whether a transcript file holds real text rather than an app placeholder note.

    Reads only a small prefix for real transcripts so multi-megabyte files are never loaded whole.
    """
    with open(path, "r", encoding="utf-8", errors="replace") as handle:
        head = handle.read(_TRANSCRIPT_PREFIX_CHARS + 1)
        if not head:
            return False
        if len(head) <= _TRANSCRIPT_PREFIX_CHARS:
            return meeting_scan.missing_transcript_kind(head) is None
        if not head.startswith(_PLACEHOLDER_PREFIXES):
            return True
        rest = handle.read()
    return meeting_scan.missing_transcript_kind(head + rest) is None


def _has_transcript(root: Path, row: Dict, names: Set[str]) -> bool:
    """A finished transcript, not the note that waits in its place."""
    raw_path = row.get("transcriptPath")
    if _is_missing(root, raw_path, names):
        return False
    path = root / file_name_of(raw_path) if file_name_of(raw_path) in names else root / raw_path
    try:
        return _is_real_transcript(path)
    except (OSError, ValueError):
        return True  # It is there. Whoever opens the recording is told that it cannot be read.


def _missing_audio(root: Path, rows: List[Dict], names: Set[str]) -> List[Dict[str, Any]]:
    return [
        {"id": row["id"], "title": _text(row.get("title")), "hasTranscript": _has_transcript(root, row, names)}
        for row in rows if _is_missing(root, row.get("audioPath"), names)
    ]


# --- files that belong to no recording -----------------------------------------------------------

def _count(paths: Iterable[Path]) -> Optional[Dict[str, int]]:
    sizes = []
    for path in paths:
        try:
            sizes.append(path.lstat().st_size)
        except OSError:
            continue
    return {"count": len(sizes), "totalBytes": sum(sizes)} if sizes else None


def _reason_left_out(audio_file: Path, listed: meeting_scan.ListedStems, listed_names: Set[str]) -> Optional[str]:
    """Why the scan leaves the file out, for a reason that only a person can settle."""
    listed_stem = listed.find(audio_file)
    if listed_stem is not None:
        return "same-name" if meeting_scan.is_another_file(audio_file, listed_stem, listed_names) else None
    if not is_utf8(audio_file.name):
        return "unreadable-name"
    if meeting_scan.has_long_name(audio_file, has_transcript=True):
        return "long-name"
    if meeting_scan.is_empty_file(audio_file):
        reason = "empty"
    elif meeting_scan.has_long_name(audio_file, has_transcript=False):
        reason = "long-name"
    else:
        return None
    transcript = meeting_scan.transcript_candidate_for_audio(audio_file)
    try:
        if not transcript.is_file() or meeting_scan.audio_only_handoff(audio_file) is not None:
            return reason
        return None if _is_real_transcript(transcript) else reason
    except OSError:
        return None


def _left_out(entries: Iterable[Path], rows: List[Dict]) -> List[Dict[str, Any]]:
    listed_names = {file_name_of(row["audioPath"]) for row in rows if _text(row.get("audioPath"))}
    listed = meeting_scan.ListedStems(meeting_scan.listed_stems(rows))
    new = [path for path in entries if path.name not in listed_names]
    audio_files = meeting_scan.select_scannable(new)
    by_reason: Dict[str, List[Path]] = {"empty": [], "same-name": [], "unreadable-name": [], "long-name": []}
    for audio_file in audio_files:
        reason = _reason_left_out(audio_file, listed, listed_names)
        if reason:
            by_reason[reason].append(audio_file)
    counted = ((reason, _count(paths)) for reason, paths in by_reason.items())
    return [{"reason": reason, **count} for reason, count in counted if count]


# --- the reply -----------------------------------------------------------------------------------

def _folder_is_there(folder: Path) -> bool:
    return folder.is_dir()


def _look(root: Path, now: datetime) -> Dict[str, Any]:
    library = _read_library(root / LIBRARY_FILE)
    with os.scandir(root) as listing:
        listed = list(listing)
    entries = [Path(entry.path) for entry in listed]
    names = {entry.name for entry in listed if entry.is_file(follow_symlinks=False)}
    return {
        "folderUnreadable": False,
        "captures": _captures(root, entries, library.rows),
        "damagedList": _damaged_list(entries, library, now),
        "missingAudio": _missing_audio(root, library.rows, names),
        "keptInDoubt": _count(leftovers_in_doubt(root, library.contents)),
        "leftOut": _left_out([Path(entry.path) for entry in listed if entry.is_file(follow_symlinks=False)], library.rows),
    }


def library_attention(recordings_dir: Path, now: datetime) -> Dict[str, Any]:
    """Everything that a person should know about the folder. See ``meeting-persistence.md`` for the fields."""
    root = Path(recordings_dir)
    reply = None
    if not os.path.lexists(root) and root.parent.is_dir():
        return {**NOTHING}  # Nothing was recorded yet. The first scan makes the folder.
    for _attempt in range(3):
        before = _signature(root / LIBRARY_FILE)
        try:
            reply = _look(root, now)
        except OSError:
            continue  # On Windows the list cannot be opened in the moment in which it is replaced.
        if before == _signature(root / LIBRARY_FILE):
            break
    # A drive that went away takes every file with it. That is not a library without audio.
    if reply is not None and _folder_is_there(root):
        return reply
    return {**NOTHING, "folderUnreadable": True}
