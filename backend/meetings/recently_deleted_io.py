"""Low-level file, path-guard and entry-validation helpers for Recently Deleted.

This module owns its own path guard for ``recently-deleted/`` and ``recordings/`` so that
``backend/meetings/paths.py`` is never widened. Symbolic links and Windows junctions are never
followed in either folder.
"""

from __future__ import annotations

import errno
import hashlib
import json
import os
import re
import secrets
import stat
import tempfile
from pathlib import Path
from typing import Any, Callable, Dict, Optional, Tuple

from audio.disk_sync import flush_drive_cache, sync_folder
from transcription import captions as transcript_captions

from .store import json_bytes

ENTRY_SCHEMA_VERSION = 1
ENTRY_FILENAME = "entry.json"
RESTORE_FILENAME = "restore.json"
CLOCK_FILENAME = "clock.json"

TOKEN_RE = re.compile(r"^[a-z0-9]{8,12}$")
_TOKEN_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"
_TOKEN_LENGTH = 12
_SAFE_SUFFIX_RE = re.compile(r"^\.[a-z0-9]{1,10}$")
_REMOVING_RE = re.compile(r"^\..+\.removing(?:\.\d+)?$")
_STORED_NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$")
# Windows takes ``a\\b`` for a folder and ``a:b`` for a drive or a hidden part of a file. Elsewhere both are
# letters like any other, and Finder shows ``:`` as ``/``.
REFUSED_IN_WINDOWS_NAMES = ("\\", ":")
REFUSED_IN_NAMES = REFUSED_IN_WINDOWS_NAMES if os.name == "nt" else ()

RETRIES = {"max_retries": 3, "retry_delay": 0.5}


def _time_mod():
    """Return ``meeting_manager.time`` when loaded so sleep monkeypatches stay effective."""
    try:
        import meeting_manager as meeting_manager_module

        return meeting_manager_module.time
    except ImportError:
        import time

        return time


def is_valid_token(token: object) -> bool:
    return isinstance(token, str) and bool(TOKEN_RE.fullmatch(token))


def is_removing_name(name: str) -> bool:
    return bool(_REMOVING_RE.fullmatch(name))


def is_link(path: Path) -> bool:
    """True for a symbolic link or a Windows junction."""
    try:
        if path.is_symlink():
            return True
        if hasattr(path, "is_junction") and path.is_junction():
            return True
    except OSError:
        return True
    return False


def _has_link_in_chain(root: Path, target: Path) -> bool:
    """True if ``root`` or any existing component between ``root`` and ``target`` is a link."""
    if is_link(root):
        return True
    try:
        rel_parts = target.relative_to(root).parts
    except ValueError:
        return True
    current = root
    for part in rel_parts:
        current = current / part
        if os.path.lexists(current) and is_link(current):
            return True
    return False


def check_root_dir(root: Path, *, must_exist: bool = False) -> Path:
    """Verify a root directory is not a link and (if present) is a real directory."""
    root = Path(root)
    if os.path.lexists(root):
        if is_link(root):
            raise OSError(f"Refusing to follow link as root directory: {root}")
        if not root.is_dir():
            raise OSError(f"Expected a directory: {root}")
    elif must_exist:
        raise FileNotFoundError(f"Directory does not exist: {root}")
    return root.resolve(strict=False)


def recordings_root(recordings_dir: Path) -> Path:
    """The real recordings folder. The user may have put a link in its place, to keep it on another disk."""
    root = Path(recordings_dir).resolve(strict=False)
    if not root.is_dir():
        raise FileNotFoundError(f"Directory does not exist: {root}")
    return root


def safe_child_path(root: Path, relative_posix: str) -> Optional[Path]:
    """Resolve a relative POSIX path strictly inside ``root`` with no links in the chain."""
    if not isinstance(relative_posix, str) or not relative_posix or "\x00" in relative_posix:
        return None
    if relative_posix.startswith("/") or any(char in relative_posix for char in REFUSED_IN_NAMES):
        return None
    parts = relative_posix.split("/")
    if any(part in ("", ".", "..") for part in parts):
        return None
    try:
        resolved_root = check_root_dir(root)
    except OSError:
        return None
    candidate = resolved_root.joinpath(*parts)
    if _has_link_in_chain(resolved_root, candidate):
        return None
    try:
        resolved = candidate.resolve(strict=False)
        resolved.relative_to(resolved_root)
    except (OSError, ValueError, RuntimeError):
        return None
    if resolved == resolved_root:
        return None
    return resolved


def safe_entry_dir(recently_deleted_dir: Path, token: str) -> Optional[Path]:
    """Resolve ``<recently_deleted_dir>/<token>`` strictly as a direct non-link child."""
    if not is_valid_token(token):
        return None
    return safe_child_path(recently_deleted_dir, token)


def generate_token(recently_deleted_dir: Path) -> str:
    """Generate a random 12-character ``[a-z0-9]`` token unused in ``recently_deleted_dir``."""
    for _ in range(64):
        token = "".join(secrets.choice(_TOKEN_ALPHABET) for _ in range(_TOKEN_LENGTH))
        if not os.path.lexists(recently_deleted_dir / token):
            return token
    raise RuntimeError("Failed to generate an unused Recently Deleted token")


def stored_name_for(index: int, real_name: str) -> str:
    """Short Windows-MAX_PATH-safe stored file name inside an entry folder."""
    suffix = Path(real_name).suffix.lower()
    if not _SAFE_SUFFIX_RE.fullmatch(suffix):
        suffix = ".bin"
    return f"{index}{suffix}"


def sha256_file(path: Path) -> str:
    """Return ``sha256:<hex>`` over the raw bytes of ``path``."""
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            digest.update(chunk)
    return f"sha256:{digest.hexdigest()}"


def atomic_write_json(folder: Path, target: Path, data: Any) -> None:
    """Write JSON to a temp file in ``folder``, flush to disk, rename to ``target`` and sync folder."""
    payload = json_bytes(data, allow_nan=False)
    temp_fd, temp_name = tempfile.mkstemp(prefix=".rd.", suffix=".tmp", dir=str(folder))
    temp_path = Path(temp_name)
    try:
        with os.fdopen(temp_fd, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
            flush_drive_cache(handle.fileno())
        transcript_captions.replace_with_retry(str(temp_path), target)
        sync_folder(folder)
    finally:
        if os.path.lexists(temp_path):
            try:
                temp_path.unlink()
            except OSError:
                pass


def remove_unfinished_writes(*folders: Path) -> None:
    """The temporary files of a copy or a save that was cut off. Needs the library lock."""
    for folder in folders:
        for path in (*folder.glob(".rd-copy.*.tmp"), *folder.glob(".rd.*.tmp")):
            try:
                if path.is_file() and not is_link(path):
                    path.unlink()
            except OSError:
                pass  # The next scan tries again.


def same_bytes(first: Path, second: Path) -> bool:
    """Whether both are regular files with the same content. Raises when one cannot be read."""
    if is_link(first) or is_link(second) or not first.is_file() or not second.is_file():
        return False
    return first.stat().st_size == second.stat().st_size and sha256_file(first) == sha256_file(second)


def _move_to_another_disk(src: Path, dst: Path) -> None:
    """A copy that is whole on disk, then the original goes. When that is refused, the copy goes instead."""
    copy_file_durable(src, dst)
    try:
        src.unlink()
    except OSError:
        dst.unlink()
        raise


def copy_file_durable(src: Path, dst: Path, *, compare: bool = False) -> None:
    """Copy ``src`` to ``dst`` via a flushed temp file, never overwriting an existing ``dst``.

    With ``compare`` the copy gets its name only after it was read again and is the same.
    """
    if is_link(src):
        raise OSError(f"Refusing to copy link: {src}")
    if os.path.lexists(dst):
        raise FileExistsError(f"Target already exists: {dst}")
    dst.parent.mkdir(parents=True, exist_ok=True)
    temp_fd, temp_name = tempfile.mkstemp(prefix=".rd-copy.", suffix=".tmp", dir=str(dst.parent))
    temp_path = Path(temp_name)
    try:
        with os.fdopen(temp_fd, "wb") as out_handle, src.open("rb") as in_handle:
            while True:
                chunk = in_handle.read(65536)
                if not chunk:
                    break
                out_handle.write(chunk)
            out_handle.flush()
            os.fsync(out_handle.fileno())
            flush_drive_cache(out_handle.fileno())
        if compare and not same_bytes(src, temp_path):
            raise OSError(f"The copy differs from {src.name}")
        if os.path.lexists(dst):
            raise FileExistsError(f"Target appeared during copy: {dst}")
        os.rename(temp_path, dst)
        sync_folder(dst.parent)
    finally:
        if os.path.lexists(temp_path):
            try:
                temp_path.unlink()
            except OSError:
                pass


def rename_with_retry(
    src: Path,
    dst: Path,
    *,
    max_retries: int = RETRIES["max_retries"],
    retry_delay: float = RETRIES["retry_delay"],
    allow_overwrite: bool = False,
) -> None:
    """Move ``src`` to ``dst`` with Windows-lock retries. Refuses to overwrite unless allowed.

    Between two disks a rename is impossible: then the file is copied, and both are there for a moment.
    """
    if not allow_overwrite and os.path.lexists(dst):
        raise FileExistsError(f"Target already exists: {dst}")
    time_mod = _time_mod()
    for attempt in range(max_retries):
        try:
            if allow_overwrite:
                os.replace(src, dst)
            else:
                try:
                    os.rename(src, dst)
                except OSError as error:
                    if error.errno != errno.EXDEV or not src.is_file():
                        raise
                    _move_to_another_disk(src, dst)
            return
        except PermissionError:
            if attempt < max_retries - 1:
                time_mod.sleep(retry_delay)
            else:
                raise


def unlink_with_retry(
    path: Path,
    *,
    max_retries: int = RETRIES["max_retries"],
    retry_delay: float = RETRIES["retry_delay"],
) -> None:
    """Unlink ``path`` with Windows-lock retries. Missing file is not an error."""
    time_mod = _time_mod()
    for attempt in range(max_retries):
        try:
            path.unlink()
            return
        except FileNotFoundError:
            return
        except PermissionError:
            if attempt < max_retries - 1:
                time_mod.sleep(retry_delay)
            else:
                raise


def mark_dir_removing(entry_dir: Path) -> Path:
    """Atomically rename an entry folder to ``.<name>.removing`` so it is never listed again."""
    parent = entry_dir.parent
    base = f".{entry_dir.name}.removing"
    candidate = parent / base
    counter = 1
    while os.path.lexists(candidate):
        candidate = parent / f"{base}.{counter}"
        counter += 1
    rename_with_retry(entry_dir, candidate, allow_overwrite=False)
    sync_folder(parent)
    return candidate


def _remove_contents(folder: Path, on_file_removed: Optional[Callable[[], None]]) -> int:
    """``os.walk`` goes into a junction, and what is behind one is not ours. Only the link itself goes."""
    files_left = 0
    try:
        children = list(folder.iterdir())
    except OSError:
        return 1
    for path in children:
        try:
            if not is_link(path) and path.is_dir():
                files_left += _remove_contents(path, on_file_removed)
                path.rmdir()
                continue
            unlink_with_retry(path)
            if on_file_removed is not None:
                on_file_removed()
        except OSError:
            files_left += 1
    return files_left


def remove_marked_dir(
    removing_dir: Path,
    *,
    on_file_removed: Optional[Callable[[], None]] = None,
) -> int:
    """Remove all contents of a ``.*.removing`` folder without following links.

    Returns the number of files that could not be removed yet (e.g. open handles on Windows).
    """
    if not os.path.lexists(removing_dir):
        return 0
    if is_link(removing_dir):
        return 0
    files_left = _remove_contents(removing_dir, on_file_removed)
    try:
        removing_dir.rmdir()
        sync_folder(removing_dir.parent)
    except OSError:
        pass
    return files_left


def dir_size_bytes(folder: Path) -> Optional[int]:
    """Total bytes of regular files inside ``folder``, never following links. None if unreadable."""
    if is_link(folder):
        return None
    total = 0
    try:
        stack = [folder]
        while stack:
            current = stack.pop()
            with os.scandir(current) as it:
                for entry in it:
                    entry_path = Path(entry.path)
                    if is_link(entry_path):
                        continue
                    try:
                        info = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if stat.S_ISDIR(info.st_mode):
                        stack.append(entry_path)
                    elif stat.S_ISREG(info.st_mode):
                        total += info.st_size
    except OSError:
        return None
    return total


def validate_entry_data(data: Any, expected_token: str) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    """Validate parsed ``entry.json`` contents. Returns ``(entry, None)`` or ``(None, reason)``."""
    if not isinstance(data, dict):
        return None, "damaged"
    version = data.get("schemaVersion")
    if isinstance(version, bool) or not isinstance(version, int):
        return None, "damaged"
    if version > ENTRY_SCHEMA_VERSION:
        return None, "newer-version"
    if version != ENTRY_SCHEMA_VERSION:
        return None, "damaged"

    token = data.get("token")
    if token != expected_token or not is_valid_token(token):
        return None, "damaged"

    recording_id = data.get("recordingId")
    if not isinstance(recording_id, str) or not recording_id.strip():
        return None, "damaged"

    deleted_at = data.get("deletedAt")
    if not isinstance(deleted_at, str) or not deleted_at.strip():
        return None, "damaged"

    row = data.get("row")
    if not isinstance(row, dict) or row.get("id") != recording_id:
        return None, "damaged"

    files = data.get("files")
    if not isinstance(files, list):
        return None, "damaged"
    seen_stored = set()
    for item in files:
        if not isinstance(item, dict):
            return None, "damaged"
        real_name = item.get("realName")
        rel_path = item.get("relativePath")
        stored_name = item.get("storedName")
        kind = item.get("kind")
        size_bytes = item.get("sizeBytes")
        shared = item.get("shared")
        if (
            not isinstance(real_name, str) or not real_name
            or not isinstance(rel_path, str) or not rel_path
            or not isinstance(stored_name, str) or not _STORED_NAME_RE.fullmatch(stored_name)
            or stored_name in (ENTRY_FILENAME, RESTORE_FILENAME)
            or stored_name in seen_stored
            or not isinstance(kind, str) or not kind
            or isinstance(size_bytes, bool) or not isinstance(size_bytes, int) or size_bytes < 0
            or not isinstance(shared, bool)
        ):
            return None, "damaged"
        seen_stored.add(stored_name)

    return data, None


def read_entry_file(entry_dir: Path, expected_token: str) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    """Read and validate ``<entry_dir>/entry.json``. Returns ``(entry, None)`` or ``(None, reason)``."""
    entry_file = entry_dir / ENTRY_FILENAME
    if is_link(entry_dir) or is_link(entry_file):
        return None, "damaged"
    try:
        raw = entry_file.read_bytes()
    except FileNotFoundError:
        return None, "damaged"
    except PermissionError:
        return None, "no-access"
    except OSError:
        return None, "damaged"
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None, "damaged"
    return validate_entry_data(parsed, expected_token)
