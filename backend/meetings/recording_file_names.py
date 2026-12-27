"""Which files belong to a recording by their name alone.

A recording's audio is ``{stem}.opus`` or another format. A stem that the app gave also stands before the
names of its other files. Only names that the app writes are known here, never "everything that begins
with the stem": ``meeting_1`` has nothing to do with ``meeting_10``, and a user can keep notes beside both.
"""

from __future__ import annotations

import hashlib
import os
import re
from pathlib import Path
from typing import Dict, List, Optional

AUDIO_SUFFIXES = (".opus", ".wav", ".m4a", ".mp3", ".flac")
# What the recorder and a recovery write before the finished audio. The scan makes a recording of some of
# these, whatever the stem is, and leaves the others where they are for good.
UNFINISHED_AUDIO_SUFFIXES = (".pcm.tmp", ".temp.wav", "_temp.wav", ".recovering.opus", ".recovering.wav")

# What an import and the recorder call their files. Early recordings also have milliseconds.
_APP_STEM = re.compile(
    r"meeting_\d{8}_\d{6}(?:_\d+)?|recording_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3}Z)?"
)
_ATTEMPT = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
_TRANSCRIPT = rf"(?:\.transcript-{_ATTEMPT})?"
_CAPTIONS = rf"(?:{_TRANSCRIPT}\.captions|\.captions-{_ATTEMPT})\.json"
_SPEAKERS = r"\.speakers\.json"
# A summary is named after the transcript that it was made from.
_SUMMARY = rf"{_TRANSCRIPT}(?:\.\d+-\d+-\d+)?\.summary\.(?:json|md)"

# After the stem.
_SIDE_FILES = tuple((kind, re.compile(pattern, re.IGNORECASE)) for kind, pattern in (
    ("transcript", rf"{_TRANSCRIPT}\.md"),
    ("captions", _CAPTIONS),
    ("speaker labels", _SPEAKERS),
    ("summary", _SUMMARY),
    ("recovery request", r"\.recovery-request\.json(?:\.tmp)?"),
    ("unfinished summary", rf"{_SUMMARY}\.tmp"),
))
# After a dot and the stem: what a write that was cut off leaves.
_UNFINISHED_WRITES = re.compile(
    rf"(?:{_CAPTIONS}|{_SPEAKERS})\.(?:\d+\.\d+|[a-z0-9_]{{8}})\.tmp"
    rf"|{_TRANSCRIPT}\.md\.[a-z0-9_]{{8}}\.tmp"
    rf"|{_SUMMARY}(?:\.tmp)?\.(?:\d+\.\d+\.tmp|[a-z0-9_]{{8}}\.tmp|bak)",
    re.IGNORECASE,
)
# The same for a transcript note whose name has no room for more. The recording is in it as a number.
_UNFINISHED_LONG_NOTE = re.compile(r"\.note-([0-9a-f]{16})\.[0-9a-f]{8}\.tmp")


def is_app_stem(stem: str) -> bool:
    """Whether an import or the recorder gives such a name, not a person."""
    return bool(_APP_STEM.fullmatch(stem))


def path_parts(raw_path: str) -> List[str]:
    """The parts of a stored path. It can come from another system."""
    if os.name != "nt" and raw_path.startswith("/"):
        return raw_path.split("/")  # Here a backslash is a letter of the name.
    return re.split(r"[\\/]", raw_path)


def file_name_of(raw_path: str) -> str:
    """The last part of a stored path."""
    return path_parts(raw_path)[-1]


def is_also_named(path: Path, other_name: str) -> bool:
    """Whether the disk finds ``path`` under the other name too. Only upper and lower case can differ there."""
    if path.name == other_name:
        return True
    other = path.with_name(other_name)
    try:
        # A file of its own under the other name can be a hard link, and is still another file.
        return other.samefile(path) and not any(entry.name == other_name for entry in path.parent.iterdir())
    except OSError:
        return False


def _after(name: str, stem: str) -> Optional[str]:
    return name[len(stem):] if stem and name[:len(stem)].casefold() == stem.casefold() else None


def _is_unfinished_long_note(name: str, stem: str) -> bool:
    match = _UNFINISHED_LONG_NOTE.fullmatch(name)
    return bool(match) and match.group(1) == hashlib.sha256(stem.encode("utf-8", "replace")).hexdigest()[:16]


def kind_by_name(name: str, stem: str) -> Optional[str]:
    """What the file is to the recording with this stem, or None. Upper and lower case are the caller's to compare."""
    rest = _after(name, stem)
    if rest is not None and rest.lower() in AUDIO_SUFFIXES:
        return "audio"
    if rest is not None and rest.lower() in UNFINISHED_AUDIO_SUFFIXES:
        return "unfinished audio"
    if _is_unfinished_long_note(name, stem):
        return "unfinished write"
    if not is_app_stem(stem):
        return None
    if rest is not None:
        return next((kind for kind, pattern in _SIDE_FILES if pattern.fullmatch(rest)), None)
    rest = _after(name[1:], stem) if name.startswith(".") else None
    return "unfinished write" if rest is not None and _UNFINISHED_WRITES.fullmatch(rest) else None


def respell(name: str, stem: str) -> str:
    """The name with the stem as the recording has it."""
    if _is_unfinished_long_note(name, stem):
        return name
    lead = "." if _after(name, stem) is None else ""
    return f"{lead}{stem}{name[len(lead) + len(stem):]}"


def audio_stem(row: Dict) -> Optional[str]:
    path = row.get("audioPath")
    return Path(file_name_of(path)).stem if isinstance(path, str) and path else None


class RecordingsByName:
    """Asks whether one of these recordings owns a file by its name."""

    def __init__(self, rows: List[Dict]):
        self._stems = {stem for stem in map(audio_stem, rows) if stem}

    def own(self, original: Path, now: Path) -> bool:
        """``now`` is where the file is at the moment, under a name that contains the original one."""
        return any(
            kind_by_name(original.name, stem) is not None
            and is_also_named(now, now.name.replace(original.name, respell(original.name, stem), 1))
            for stem in self._stems
        )


# What a transcription adds to the stem in the longest name that it must write: the captions of an attempt while
# they are written, with a dot in front, a process ID and the time in milliseconds behind.
# ``writeSidecarAtomic`` in diarization-artifacts.js makes it. ``write_text_atomic`` in captions.py needs less.
LONGEST_STAGED_WRITE = f"..captions-{'0' * 36}.json.{'0' * 10}.{'0' * 13}.tmp"


def fits_on_disk(name: str) -> bool:
    """Whether the disk takes the name for its length: 255 bytes, on Windows 255 UTF-16 units."""
    if os.name == "nt":
        return len(name.encode("utf-16-le", "surrogatepass")) // 2 <= 255
    return len(os.fsencode(name)) <= 255


def is_utf8(name: str) -> bool:
    """False for a name that the disk holds and the library cannot store."""
    try:
        name.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def numbered(stem: str, number: int, rest: str) -> str:
    """The stem with a number, so short that the disk takes the name with ``rest`` behind it. No letter is cut."""
    while stem and not fits_on_disk(f"{stem}_{number}{rest}"):
        stem = stem[:-1]
    return f"{stem}_{number}"
