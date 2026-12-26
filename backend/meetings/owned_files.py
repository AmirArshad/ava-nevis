"""Every file that is a recording's own.

That is what its record lists, and what belongs to it by name: the same audio in another format, which a
scan would list as a new recording, and the files that the app writes beside it. This module only names
the files. What happens to them is the caller's matter.

A kept ``*.capture`` folder is not among them: nothing links it to its recording reliably.
"""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Dict, Iterator, List, Set, Tuple

from . import leftovers as meeting_leftovers
from . import recording_file_names as file_names

OwnedFile = Tuple[str, Path]

_LIBRARY_FILES = re.compile(
    r"meetings\.json(?:\.lock)?|meetings\.corrupt\..*\.json|scan_recovery\.lock|capture_create\.lock"
    rf"|{re.escape(meeting_leftovers.DOUBT_FILE)}",
    re.IGNORECASE | re.DOTALL,
)
_LIBRARY_FOLDERS = re.compile(r".*\.capture|\.meeting-import-.*", re.IGNORECASE | re.DOTALL)


def _belongs_to_the_library(root: Path, path: Path) -> bool:
    """The list, its locks and copies, import markers and captures. A damaged record can list any of them."""
    *folders, name = path.relative_to(root).parts
    return bool(_LIBRARY_FILES.fullmatch(name)) or any(_LIBRARY_FOLDERS.fullmatch(folder) for folder in folders)


def _files_by_name(root: Path, meeting: Dict) -> Iterator[OwnedFile]:
    """The regular files in the recordings folder, and beside the audio, that carry the recording's name."""
    stem = file_names.audio_stem(meeting)
    if not stem:
        return
    folders = {root: None}
    beside = Path(meeting["audioPath"]).parent
    # A path from another system can name no folder here.
    if beside.is_absolute() and beside.is_dir():
        beside = beside.resolve(strict=False)
        if beside.is_relative_to(root):
            folders[beside] = None
    for folder in folders:
        with os.scandir(folder) as entries:
            names = sorted(entry.name for entry in entries
                           if file_names.kind_by_name(entry.name, stem) and entry.is_file(follow_symlinks=False))
        for name in names:
            if file_names.is_also_named(folder / name, file_names.respell(name, stem)):
                yield file_names.kind_by_name(name, stem), folder / name


def _files_of_a_moved_library(root: Path, meeting: Dict) -> Iterator[OwnedFile]:
    """The texts in the recordings folder that the list still names in another one.

    A stem that the user gave says nothing about a text beside the audio. The name in the list does.
    """
    ai = meeting.get("ai") if isinstance(meeting.get("ai"), dict) else {}
    diarization, summary = (ai[key] if isinstance(ai.get(key), dict) else {} for key in ("diarization", "summary"))
    for kind, raw_path, suffix in (
        ("transcript", meeting.get("transcriptPath"), ".md"),
        ("captions", meeting.get("captionsPath"), ".json"),
        ("speaker labels", diarization.get("segmentsPath"), ".json"),
        ("summary JSON", summary.get("jsonPath"), ".json"),
        ("summary Markdown", summary.get("markdownPath"), ".md"),
    ):
        if not isinstance(raw_path, str) or not raw_path.lower().endswith(suffix) or _is_in(root, raw_path):
            continue
        here = root / file_names.file_name_of(raw_path)
        if here.is_file() and not here.is_symlink():
            yield kind, here


def _is_in(root: Path, raw_path: str) -> bool:
    try:
        return Path(raw_path).resolve(strict=False).is_relative_to(root)
    except (OSError, ValueError, RuntimeError):
        return False


class _OtherRecordings:
    """What the other recordings in the list use."""

    def __init__(self, root: Path, rows: List[Dict]):
        self._root = root
        self._references = meeting_leftovers.references_by_name(rows)
        self._stems: Dict[str, Set[str]] = {}
        for row in rows:
            for key in ("audioPath", "transcriptPath"):
                if isinstance(row.get(key), str) and row[key]:
                    stem = Path(file_names.file_name_of(row[key])).stem
                    self._stems.setdefault(stem.casefold(), set()).add(stem)

    def list_file(self, path: Path) -> bool:
        """Also under another folder: a recording from a moved folder is played from this one after a repair."""
        return meeting_leftovers.is_referenced(self._references, path) or any(
            not _is_in(self._root, raw) for raw in self._references.get(path.name.casefold(), ()))

    def have_name(self, path: Path, stem: str) -> bool:
        """Whether another recording has the stem too, or the file's whole name without its extension."""
        names = [file_names.respell(path.name, other) for other in self._stems.get(stem.casefold(), ())]
        names += [f"{other}{path.suffix}" for other in self._stems.get(path.stem.casefold(), ())]
        return any(file_names.is_also_named(path, name) for name in names)


def owned_files(manager, meeting: Dict, others: List[Dict]) -> Tuple[List[OwnedFile], List[OwnedFile]]:
    """``(own, shared)``, each a list of ``(kind, path)``. ``others`` are all other rows of the list.

    ``shared`` are the files that the recording would own if no other recording used them too. Links, files
    outside the recordings folder and the files of the library itself are in neither.
    """
    root = manager.recordings_dir.resolve(strict=False)
    used = _OtherRecordings(root, others)
    stem = file_names.audio_stem(meeting)
    own: List[OwnedFile] = []
    shared: List[OwnedFile] = []
    seen: Set[Path] = set()
    for kind, path, is_listed in (
        *((kind, path, True) for kind, path in manager._meeting_file_references(meeting)),
        *((kind, path, True) for kind, path in _files_of_a_moved_library(root, meeting)),
        *((kind, path, False) for kind, path in _files_by_name(root, meeting)),
    ):
        if path in seen or _belongs_to_the_library(root, path):
            continue
        seen.add(path)
        is_shared = used.list_file(path) or (not is_listed and used.have_name(path, stem))
        (shared if is_shared else own).append((kind, path))
    return own, shared
