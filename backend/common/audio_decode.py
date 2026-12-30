"""How FFmpeg reads a recording for the programs that need its times."""

from __future__ import annotations

# FFmpeg leaves out a piece that it cannot read, and everything behind it would come too early. This fills the gap with
# silence. It changes no sample of a whole sound file. MP3 and Ogg files do not say that something is missing, so there
# nothing can be filled in, and it cannot bring back a missing end.
KEEP_TIMES = ("-af", "aresample=async=1:first_pts=0")

_DISK_FULL_TEXTS = (
    "no space left on device",
    "enospc",
    "disk full",
    "not enough space",
    "there is not enough space on the disk",
    "quota exceeded",
)


def says_disk_full(report: str) -> bool:
    """Whether FFmpeg ended because its output had no space, which another way to read the recording does not help."""
    lower = report.lower()
    return any(text in lower for text in _DISK_FULL_TEXTS)
