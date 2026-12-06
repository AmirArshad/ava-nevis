"""Stage and load AvaNevis' managed or Windows Store system CUDA DLLs."""

from __future__ import annotations

import ctypes
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
from typing import Sequence
import zipfile


_DLL_DIRECTORY_HANDLES = []
_SYSTEM32 = 0x00000800
_USER_DIRS = 0x00000400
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


def configure_managed_cuda(runtime_dir: str, dispatcher_sha256: str) -> None:
    """Keep the dynamic loader on System32 and explicitly registered directories."""
    if sys.implementation.cache_tag != "cpython-313":
        raise RuntimeError("Managed CUDA requires AvaNevis' Python 3.13 runtime.")
    if not runtime_dir or not Path(runtime_dir).is_absolute():
        raise RuntimeError("Managed CUDA was not admitted. Repair CUDA in Settings.")
    kernel32 = ctypes.WinDLL("kernel32.dll", use_last_error=True, winmode=_SYSTEM32)
    if not kernel32.SetDefaultDllDirectories(_SYSTEM32 | _USER_DIRS):
        raise ctypes.WinError(ctypes.get_last_error())
    _DLL_DIRECTORY_HANDLES.append(os.add_dll_directory(runtime_dir))

    # CTranslate2 loads its own cuDNN dispatcher by absolute path. Its runtime
    # components must match this exact build, so reject version drift early.
    if not dispatcher_sha256:
        raise RuntimeError("Managed CUDA cuDNN dispatcher hash is missing. Repair AvaNevis.")
    spec = importlib.util.find_spec("ctranslate2")
    if not spec or not spec.origin:
        raise RuntimeError("CTranslate2 is missing from the transcription runtime.")
    dispatcher = Path(spec.origin).parent / "cudnn64_9.dll"
    if not dispatcher.is_file():
        raise RuntimeError("CTranslate2 is missing its bundled cuDNN dispatcher. Repair AvaNevis.")
    with dispatcher.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != dispatcher_sha256:
            raise RuntimeError("CTranslate2 uses an incompatible cuDNN dispatcher. Repair AvaNevis.")


def extract_pinned_dlls(destination: Path, wheels: list[dict]) -> None:
    for wheel in wheels:
        with zipfile.ZipFile(wheel["filePath"]) as archive:
            for member in wheel["members"]:
                # The caller supplies paths from the immutable wheel catalog.
                # Write flat, exclusive destinations; never extract ZIP paths.
                name = Path(member).name
                if not name.lower().endswith(".dll"):
                    raise ValueError("Unexpected managed CUDA archive member.")
                with archive.open(member) as source, (destination / name).open("xb") as target:
                    shutil.copyfileobj(source, target, length=1024 * 1024)


def _find_verified_dll_in_dirs(verified_dirs: Sequence[str], dll_name: str) -> Path | None:
    for directory in verified_dirs:
        candidate = Path(directory) / dll_name
        if is_verified_regular_file(candidate):
            return candidate
    return None


def probe_managed_cuda() -> dict:
    runtime = os.environ["AVANEVIS_WINDOWS_CUDA_DIR"]
    configure_managed_cuda(runtime, os.environ["AVANEVIS_WINDOWS_CUDNN_SHA256"])
    for name in ("cublasLt64_12.dll", "cublas64_12.dll", "cudnn_ops64_9.dll"):
        ctypes.WinDLL(str(Path(runtime) / name))

    import ctranslate2

    device_available = ctranslate2.get_cuda_device_count() > 0
    runtime_loadable = device_available and "float16" in ctranslate2.get_supported_compute_types("cuda")
    return {
        "deviceAvailable": device_available,
        "runtimeLoadable": runtime_loadable,
        "statusCode": "ready" if runtime_loadable else "runtimeUnavailable",
        "matchedProfile": "cuda12" if runtime_loadable else "",
    }


def probe_system_cuda(dll_dirs: Sequence[str] | str | None = None) -> dict:
    raw_dirs = os.environ.get("AVANEVIS_WINDOWS_SYSTEM_CUDA_DIRS", "") if dll_dirs is None else dll_dirs
    verified_dirs = configure_system_cuda(raw_dirs)
    missing: list[str] = []
    for name in ("cublasLt64_12.dll", "cublas64_12.dll", "cudnn64_9.dll", "cudnn_ops64_9.dll"):
        found = _find_verified_dll_in_dirs(verified_dirs, name)
        if found is None:
            missing.append(name)
            continue
        ctypes.WinDLL(str(found))

    if missing:
        return {
            "deviceAvailable": False,
            "runtimeLoadable": False,
            "missingLibraries": missing,
            "statusCode": "missingLibraries",
            "matchedProfile": "",
            "mode": "system",
            "error": f"Missing required system CUDA/cuDNN DLLs: {', '.join(missing)}.",
        }

    import ctranslate2

    device_available = ctranslate2.get_cuda_device_count() > 0
    runtime_loadable = device_available and "float16" in ctranslate2.get_supported_compute_types("cuda")
    return {
        "deviceAvailable": device_available,
        "runtimeLoadable": runtime_loadable,
        "missingLibraries": [],
        "statusCode": "ready" if runtime_loadable else "runtimeUnavailable",
        "matchedProfile": "cuda12" if runtime_loadable else "",
        "mode": "system",
    }


def main() -> int:
    if len(sys.argv) > 1 and sys.argv[1] == "extract":
        extract_pinned_dlls(Path(sys.argv[2]), json.loads(sys.argv[3]))
        return 0

    if len(sys.argv) > 1 and sys.argv[1] == "probe-system":
        try:
            report = probe_system_cuda()
        except Exception as error:
            report = {
                "deviceAvailable": False,
                "runtimeLoadable": False,
                "statusCode": "runtimeUnavailable",
                "mode": "system",
                "error": f"System CUDA Toolkit/cuDNN could not load. Check your NVIDIA driver, CUDA 12 Toolkit, and cuDNN 9 installation. {error}",
            }
        print(json.dumps(report), flush=True)
        return 0

    try:
        report = probe_managed_cuda()
    except Exception as error:
        report = {
            "deviceAvailable": False,
            "runtimeLoadable": False,
            "statusCode": "runtimeUnavailable",
            "error": f"Managed CUDA could not load. Check the NVIDIA driver or repair CUDA in Settings. {error}",
        }
    print(json.dumps(report), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
