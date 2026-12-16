"""Windows file facts that ``os.stat`` and ``open`` do not expose.

Every helper is best effort and does nothing on other platforms, where
``st_ctime`` already is the change time and open files can be replaced.
"""

from __future__ import annotations

import os
import struct
import sys
from typing import Dict

_FILE_LIST_DIRECTORY = 0x0001
_DELETE = 0x00010000
_FILE_SHARE_ALL = 0x7
_OPEN_EXISTING = 3
_FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
_FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
_ERROR_SHARING_VIOLATION = 32
_ERROR_NO_MORE_FILES = 18

_FILE_FULL_DIRECTORY_INFO = 14
_FILE_FULL_DIRECTORY_RESTART_INFO = 15
# FILE_FULL_DIR_INFO up to FileName: NextEntryOffset, FileIndex, CreationTime,
# LastAccessTime, LastWriteTime, ChangeTime, EndOfFile, AllocationSize,
# FileAttributes, FileNameLength, EaSize.
_DIR_INFO_HEADER = struct.Struct("<II6qIII")
_DIR_BUFFER_BYTES = 64 * 1024

_kernel32 = None


def _get_kernel32():
    global _kernel32
    if _kernel32 is None:
        import ctypes
        from ctypes import wintypes

        lib = ctypes.WinDLL("kernel32", use_last_error=True)
        lib.CreateFileW.restype = wintypes.HANDLE
        lib.CreateFileW.argtypes = [
            wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
            wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
        ]
        lib.GetFileInformationByHandleEx.restype = wintypes.BOOL
        lib.GetFileInformationByHandleEx.argtypes = [
            wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD,
        ]
        lib.CloseHandle.argtypes = [wintypes.HANDLE]
        _kernel32 = lib
    return _kernel32


def _open_handle(path: str, access: int, flags: int):
    """Return ``(handle, 0)``, or ``(None, winerror)`` when the open fails."""
    import ctypes

    handle = _get_kernel32().CreateFileW(
        path, access, _FILE_SHARE_ALL, None, _OPEN_EXISTING, flags, None
    )
    if handle is None or handle == ctypes.c_void_p(-1).value:
        return None, ctypes.get_last_error()
    return handle, 0


def directory_change_times(directory: str | os.PathLike[str]) -> Dict[str, int]:
    """Map each ``os.path.normcase``-normalized entry name in ``directory`` to its NTFS change time.

    The change time moves on every write, even when a program restores the
    modified time afterwards. One directory listing covers every file, so no
    file is opened. Returns ``{}`` when the listing is unavailable, and leaves
    out entries whose filesystem keeps no change time (FAT, exFAT).
    """
    if sys.platform != "win32":
        return {}
    import ctypes

    kernel32 = _get_kernel32()
    handle, _error = _open_handle(
        os.fspath(directory), _FILE_LIST_DIRECTORY, _FILE_FLAG_BACKUP_SEMANTICS
    )
    if handle is None:
        return {}
    times: Dict[str, int] = {}
    buffer = ctypes.create_string_buffer(_DIR_BUFFER_BYTES)
    info_class = _FILE_FULL_DIRECTORY_RESTART_INFO
    try:
        while kernel32.GetFileInformationByHandleEx(
            handle, info_class, buffer, _DIR_BUFFER_BYTES
        ):
            info_class = _FILE_FULL_DIRECTORY_INFO
            raw = buffer.raw
            offset = 0
            while True:
                header = _DIR_INFO_HEADER.unpack_from(raw, offset)
                next_offset, change_time, name_bytes = header[0], header[5], header[9]
                if change_time > 0:
                    start = offset + _DIR_INFO_HEADER.size
                    name = raw[start:start + name_bytes].decode("utf-16-le", "surrogatepass")
                    times[os.path.normcase(name)] = change_time
                if not next_offset:
                    break
                offset += next_offset
        if ctypes.get_last_error() != _ERROR_NO_MORE_FILES:
            return {}
    finally:
        kernel32.CloseHandle(handle)
    return times


def is_held_open(path: str | os.PathLike[str]) -> bool:
    """Return True when an open handle stops ``path`` from being replaced.

    ``os.replace`` reports WinError 5 both for a file that is in use and for
    one the user may not change. Asking for delete access separates them: only
    an open handle causes a sharing violation. Close your own handles first.
    """
    if sys.platform != "win32":
        return False
    handle, error = _open_handle(os.fspath(path), _DELETE, _FILE_FLAG_OPEN_REPARSE_POINT)
    if handle is None:
        return error == _ERROR_SHARING_VIOLATION
    _get_kernel32().CloseHandle(handle)
    return False
