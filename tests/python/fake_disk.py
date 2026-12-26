"""Stands in for the system calls that force data to disk, so each system can be tested on any other."""

from __future__ import annotations

import importlib
import os
import sys
from pathlib import Path
from types import SimpleNamespace

FOLDER = "the folder"
FAKE_FOLDER_HANDLE = 1_000_000


class FakeDisk:
    """Notes each flush as ``(kind, name)``: ``plain`` is fsync, ``full`` is F_FULLFSYNC of macOS.

    ``refuse`` holds the error of the full flush by name. Off macOS any use of fcntl fails.
    """

    def __init__(self, monkeypatch, root, platform, note, refuse=None):
        self.root, self.note, self.refuse = Path(root), note, refuse or {}
        self.os = _System(self, "nt" if platform == "win32" else "posix")
        for name in ("backend.audio.disk_sync", "audio.disk_sync"):
            module = importlib.import_module(name)
            monkeypatch.setattr(module, "os", self.os)
            monkeypatch.setattr(module, "sys", SimpleNamespace(platform=platform))
        real = vars(sys.modules["fcntl"]) if "fcntl" in sys.modules else {}
        fake = SimpleNamespace(**{**real, "F_FULLFSYNC": 51, "fcntl": self._fcntl})
        monkeypatch.setitem(sys.modules, "fcntl", fake if platform == "darwin" else None)

    def name_of(self, handle):
        if handle == FAKE_FOLDER_HANDLE:
            return FOLDER
        info = os.fstat(handle)
        # Where a folder can be opened, code that uses the real os hands over the folder itself.
        if os.path.samestat(info, self.root.stat()):
            return FOLDER
        return next(path.name for path in self.root.rglob("*") if os.path.samestat(info, path.stat()))

    def _fcntl(self, handle, command):
        assert command == 51
        name = self.name_of(handle)
        self.note(("full", name))
        if name in self.refuse:
            raise self.refuse[name]


class _System:
    """``os``, except that a folder can be opened on Windows and each fsync is noted."""

    def __init__(self, disk, name):
        self.disk, self.name = disk, name

    def __getattr__(self, name):
        return getattr(os, name)

    def open(self, path, flags, *args):
        if Path(path).is_dir():
            assert Path(path) == self.disk.root
            return FAKE_FOLDER_HANDLE
        return os.open(path, flags, *args)

    def close(self, handle):
        if handle != FAKE_FOLDER_HANDLE:
            os.close(handle)

    def fsync(self, handle):
        self.disk.note(("plain", self.disk.name_of(handle)))
        if handle != FAKE_FOLDER_HANDLE:
            os.fsync(handle)
