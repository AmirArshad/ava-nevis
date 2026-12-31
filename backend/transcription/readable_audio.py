"""How much of a recording can still be read, against the length that its file states and the one it was saved with.

Main asks before a new transcript replaces an older one. FFmpeg ends without an error when it could read only a part, and
the sound for an engine does not tell either, because its gaps are filled with silence.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tempfile
import threading
from typing import Callable, Optional, Sequence, Tuple

BYTES_PER_SECOND = 2 * 16000
# How often a running count asks whether it should end.
ASK_SEC = 0.2
# Of the whole files that were measured (WAV, FLAC, M4A, MP3, Opus and WebM, up to an hour), none missed more than 0.2
# seconds. A longer one may miss half a percent: refusing it for a moment would leave the person without a Retry.
LEAST_MISSING_SECONDS = 2.0
LEAST_MISSING_SHARE = 0.005

_LENGTH_RE = re.compile(r"^\s*Duration: (\d+):(\d+):(\d+(?:\.\d+)?)(?:, start: (-?\d+(?:\.\d+)?))?", re.MULTILINE)
_PICTURE_RE = re.compile(r"^\s*Stream #.*: Video: (?!.*\(attached pic\))", re.MULTILINE)
_OGG_WITHOUT_LENGTH_RE = re.compile(r"^Input #0, ogg,.*(?:\n(?!  Duration:).*)*\n  Duration: N/A", re.MULTILINE)
_GUESS = "Estimating duration from bitrate"


def read_stated_seconds(report: str) -> Optional[float]:
    """The length of the sound that the file states, or None when it states none that can be compared."""
    match = _LENGTH_RE.search(report)
    # With a picture the length can be that of the picture. A guess from the bit rate is not what the file states.
    if match is None or _GUESS in report or _PICTURE_RE.search(report):
        return None
    hours, minutes, seconds, start = match.groups()
    # In some formats the length includes a late start.
    return max(0.0, int(hours) * 3600 + int(minutes) * 60 + float(seconds) - max(0.0, float(start or 0)))


def count_seconds(
    audio_path: str, ffmpeg_path: str, options: Sequence[str] = (), ask: Optional[Callable[[], None]] = None,
) -> Tuple[float, int, str]:
    """Decode the whole file once, keep nothing, and count: the seconds, FFmpeg's exit code and the start of its report.

    ``options`` go to FFmpeg behind the file. ``ask`` raises to end it, and is asked all the time.
    """
    command = [ffmpeg_path, "-hide_banner", "-nostdin", "-nostats", "-i", audio_path, "-vn", *options, "-ac", "1", "-ar", "16000",
               "-f", "s16le", "-"]
    count = 0
    # A damaged file can print many errors. In a file they never fill a pipe that nobody reads.
    with tempfile.TemporaryFile() as report:
        with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=report) as child:

            def read() -> None:
                nonlocal count
                while chunk := child.stdout.read(1 << 20):
                    count += len(chunk)

            reader = threading.Thread(target=read, daemon=True)
            reader.start()
            try:
                while reader.is_alive():
                    if ask is not None:
                        ask()
                    reader.join(ASK_SEC)
            except BaseException:
                child.kill()
                reader.join()
                raise
        report.seek(0)
        return count / BYTES_PER_SECOND, child.returncode, report.read(1 << 20).decode("utf-8", errors="replace")


def measure(audio_path: str, ffmpeg_path: str, saved_seconds: Optional[float] = None) -> dict:
    """Decode the whole file once and count what comes out, without filling a gap.

    ``saved_seconds`` is the length that the app counted when it saved the recording. An Ogg or WAV file that was cut off
    states only what it still has, or nothing. A whole Ogg file states its length, because its last page has it. Two joined
    ones, or one with foreign bytes after its end, state none and count as damaged here; the app writes no such file.

    ``missingSeconds`` is None for a whole file, and for one that lost its end when nobody knows how long it was.

    Raises OSError when the file could not be opened, for example while another program holds it. It is then neither whole
    nor damaged.
    """
    readable, code, report = count_seconds(audio_path, ffmpeg_path)
    if code != 0 and readable == 0 and "Invalid data found" not in report:
        raise OSError("The recording could not be opened.")
    stated = read_stated_seconds(report)
    whole = max(stated or 0.0, saved_seconds or 0.0)
    missing = max(0.0, whole - readable)
    lost_its_end = saved_seconds is None and _OGG_WITHOUT_LENGTH_RE.search(report) is not None
    is_partly_readable = lost_its_end or missing > max(LEAST_MISSING_SECONDS, whole * LEAST_MISSING_SHARE)
    return {
        "statedSeconds": stated,
        "readableSeconds": readable,
        "missingSeconds": missing if is_partly_readable and not lost_its_end else None,
        "isPartlyReadable": is_partly_readable,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Measure how much of a recording can be read")
    parser.add_argument("--audio-path", required=True)
    parser.add_argument("--ffmpeg-path", required=True)
    parser.add_argument("--saved-seconds", type=float)
    args = parser.parse_args()
    print(json.dumps(measure(args.audio_path, args.ffmpeg_path, args.saved_seconds)))
    return 0


if __name__ == "__main__":
    from common.app_watch import end_with_app
    end_with_app()
    raise SystemExit(main())
