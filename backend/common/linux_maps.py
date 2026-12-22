"""Read the file paths out of a Linux ``/proc/<pid>/maps`` text."""

from __future__ import annotations

from typing import Iterator

_DELETED_SUFFIX = " (deleted)"


def mapped_file_paths(maps_text: str) -> Iterator[str]:
    """Yield the path of every file-backed line, in order and with repeats.

    Lines without a path and pseudo entries such as ``[heap]`` are skipped. The
    mark that Linux adds to a file removed while mapped is taken off.
    """
    for line in str(maps_text or "").splitlines():
        parts = line.split(None, 5)
        if len(parts) < 6 or not parts[5].startswith("/"):
            continue
        mapped = parts[5].strip()
        if mapped.endswith(_DELETED_SUFFIX):
            mapped = mapped[: -len(_DELETED_SUFFIX)]
        yield mapped
