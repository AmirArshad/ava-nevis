"""Windows DLL search lock-down for Parakeet GPU on verified system CUDA directories.

The managed Whisper CUDA 12 runtime and its CTranslate2 probes were removed in
H-4; Parakeet's bootstrap still uses these helpers.
"""

from __future__ import annotations

import ctypes
import os
from pathlib import Path
import re
import stat
import sys
from typing import Sequence


_DLL_DIRECTORY_HANDLES = []
_SYSTEM32 = 0x00000800
# LOAD_LIBRARY_SEARCH_DEFAULT_DIRS (0x1000) | LOAD_LIBRARY_SEARCH_SYSTEM32 (0x0800)
# Excludes CWD and untrusted PATH while searching System32 and explicitly added user dirs.
_SYSTEM_DEFAULT_DLL_DIRS = 0x00001800
_WINDOWS_DRIVE_ABS_RE = re.compile(r"^[A-Za-z]:[\\/]")
_WINDOWS_DRIVE_REL_RE = re.compile(r"^[A-Za-z]:(?![\\/])")
_MAC_SYSTEM_SYMLINK_ANCESTORS = {"/tmp", "/var", "/etc"}
_NAME_SURROGATE_REPARSE_BIT = 0x20000000


def _strip_trailing_separators(raw_path: str) -> str:
    text = raw_path.strip()
    if not text:
        return ""
    if re.match(r"^[A-Za-z]:[\\/]+$", text):
        return f"{text[:2]}{text[2]}"
    if re.match(r"^[\\/]+$", text):
        return text[0]
    return text.rstrip("\\/")


def _is_reparse_link(st: os.stat_result) -> bool:
    return (getattr(st, "st_reparse_tag", 0) & _NAME_SURROGATE_REPARSE_BIT) != 0


def is_verified_regular_file(path_obj: Path) -> bool:
    try:
        st = os.lstat(path_obj)
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode) or path_obj.is_symlink() or _is_reparse_link(st):
        return False
    return stat.S_ISREG(st.st_mode)


def _is_safe_absolute_dir_string(raw_dir: str) -> bool:
    if not isinstance(raw_dir, str):
        return False
    text = raw_dir.strip()
    if not text or "\x00" in text:
        return False
    if text.startswith("\\\\") or text.startswith("//"):
        return False
    if _WINDOWS_DRIVE_REL_RE.match(text) or text.startswith("\\"):
        return False
    if any(part == ".." for part in re.split(r"[\\/]+", text)):
        return False
    if _WINDOWS_DRIVE_ABS_RE.match(text):
        return True
    if sys.platform != "win32" and text.startswith("/"):
        return True
    return False


def _has_symlink_ancestor(path_obj: Path) -> bool:
    for ancestor in path_obj.parents:
        ancestor_str = str(ancestor)
        if sys.platform == "darwin" and ancestor_str in _MAC_SYSTEM_SYMLINK_ANCESTORS:
            continue
        try:
            st = os.lstat(ancestor)
        except OSError:
            return True
        if stat.S_ISLNK(st.st_mode) or _is_reparse_link(st):
            return True
    return False


def validate_system_dll_directory(raw_dir: str) -> str:
    """Validate an absolute, existing, regular, non-symlink DLL search directory."""
    if not _is_safe_absolute_dir_string(raw_dir):
        raise ValueError(f"System CUDA DLL directory must be a safe absolute path: {raw_dir!r}")
    candidate = _strip_trailing_separators(raw_dir)
    path_obj = Path(candidate)
    try:
        st = os.lstat(candidate)
    except OSError as error:
        raise ValueError(f"System CUDA DLL directory does not exist: {candidate!r}") from error
    if stat.S_ISLNK(st.st_mode) or path_obj.is_symlink() or _is_reparse_link(st):
        raise ValueError(f"System CUDA DLL directory must not be a symbolic link or reparse point: {candidate!r}")
    if not stat.S_ISDIR(st.st_mode):
        raise ValueError(f"System CUDA DLL path is not a directory: {candidate!r}")
    if _has_symlink_ancestor(path_obj):
        raise ValueError(f"System CUDA DLL directory contains a symbolic link ancestor: {candidate!r}")
    return str(path_obj)


def parse_system_dll_dirs(dll_dirs: Sequence[str] | str) -> list[str]:
    """Parse and deduplicate system CUDA DLL directory specifications."""
    if isinstance(dll_dirs, str):
        # Windows system DLL lists always use ';'. Never split on ':' on POSIX hosts,
        # which would corrupt drive-prefixed Windows strings like 'C:\\CUDA\\bin'.
        raw_items = [item for item in dll_dirs.split(";") if item.strip()]
    elif isinstance(dll_dirs, (list, tuple)):
        raw_items = list(dll_dirs)
    else:
        raise ValueError("System CUDA DLL directories must be a string or sequence of paths.")

    if not raw_items:
        raise ValueError("At least one verified system CUDA DLL directory is required.")

    validated: list[str] = []
    seen: set[str] = set()
    for entry in raw_items:
        verified = validate_system_dll_directory(entry)
        key = verified.lower()
        if key not in seen:
            seen.add(key)
            validated.append(verified)
    return validated


def lock_down_default_dll_directories() -> None:
    """Restrict Windows DLL resolution to System32 and explicitly added user directories."""
    if not hasattr(ctypes, "WinDLL"):
        return
    kernel32 = ctypes.WinDLL("kernel32.dll", use_last_error=True, winmode=_SYSTEM32)
    if not kernel32.SetDefaultDllDirectories(_SYSTEM_DEFAULT_DLL_DIRS):
        raise ctypes.WinError(ctypes.get_last_error())


def configure_system_cuda(dll_dirs: Sequence[str] | str) -> list[str]:
    """Configure Windows Store safe DLL search strictly on verified system CUDA/cuDNN dirs."""
    verified_dirs = parse_system_dll_dirs(dll_dirs)
    lock_down_default_dll_directories()

    registered: list[str] = []
    for directory in verified_dirs:
        handle = os.add_dll_directory(directory)
        _DLL_DIRECTORY_HANDLES.append(handle)
        registered.append(directory)
    return registered
