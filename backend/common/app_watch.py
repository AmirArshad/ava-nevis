"""Lets a model job end with the app that started it, also when the app was killed.

The app marks each model job with ``-X avanevis_job=<id>:<process id of the app>`` (``src/main/model-jobs.js``).
Without the mark nothing here does anything. A recorder or a library command must never use this: those finish
and save their work without the app. Files of a model job are written under another name and then renamed, so an
end at any moment leaves no half file under a real name.
"""

from __future__ import annotations

import os
import signal
import sys
import threading
import time

APP_POLL_SEC = 1.0


def _app_pid() -> int:
    _id, _colon, pid = str(sys._xoptions.get("avanevis_job", "")).partition(":")
    return int(pid) if pid.isdecimal() else 0


def _app_is_gone(app_pid: int, was_parent: bool) -> bool:
    # An app that nobody has collected yet still has its number, but no children.
    if was_parent and os.getppid() != app_pid:
        return True
    try:
        os.kill(app_pid, 0)
    except ProcessLookupError:
        return True
    except OSError:
        pass
    return False


def _end_with_children() -> None:
    # The app makes each job the leader of its own process group, with the programs it runs.
    if os.getpgrp() == os.getpid():
        os.killpg(os.getpid(), signal.SIGKILL)
    os._exit(1)


def _watch_posix(app_pid: int) -> None:
    was_parent = os.getppid() == app_pid
    while not _app_is_gone(app_pid, was_parent):
        time.sleep(APP_POLL_SEC)
    _end_with_children()


def _watch_windows(app_pid: int) -> None:
    import ctypes
    from ctypes import wintypes

    api = ctypes.WinDLL("kernel32", use_last_error=True)
    api.OpenProcess.restype = wintypes.HANDLE
    api.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    api.WaitForSingleObject.restype = wintypes.DWORD
    api.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    app = api.OpenProcess(0x00100000, False, app_pid)  # SYNCHRONIZE
    if app:
        if api.WaitForSingleObject(app, 0xFFFFFFFF) != 0:  # WAIT_OBJECT_0
            return
    elif ctypes.get_last_error() != 87:  # ERROR_INVALID_PARAMETER: there is no such process.
        return
    # The children are in a job that closes with this process.
    os._exit(1)


def end_children_with_this_process() -> None:
    """On Windows, let the children end with this process, however it ends.

    A cancel there ends the process tree by force. A child that starts at that
    moment is not in the tree yet and would go on alone.
    """
    if sys.platform != "win32":
        return
    try:
        from summary_process_tree import join_kill_on_close_job, windows_api
        join_kill_on_close_job(windows_api())
    except OSError:
        pass


def watch_app() -> None:
    """End this process soon after its app is gone."""
    app_pid = _app_pid()
    if app_pid:
        watch = _watch_windows if sys.platform == "win32" else _watch_posix
        threading.Thread(target=watch, args=(app_pid,), name="app-watch", daemon=True).start()


def end_with_app() -> None:
    """End this process and its children soon after its app is gone. Call it first in a model job."""
    end_children_with_this_process()
    watch_app()
