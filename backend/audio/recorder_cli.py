"""Command-line code shared by the platform recorders."""

from __future__ import annotations

import sys

from .capture_hold import NOT_HELD
from .recorder_stdin import parse_recorder_stdin_control


def add_capture_arguments(parser):
    """Add the arguments that mean the same on every platform."""
    parser.add_argument(
        "--capture-mode",
        choices=("mic-and-desktop", "mic-only", "desktop-only"),
        default="mic-and-desktop",
        help="Requested capture sources",
    )
    parser.add_argument("--output", required=True, help="Output file path")
    parser.add_argument("--transcription-selection", default="", help="Capture-time transcription selection JSON")
    parser.add_argument("--audio-only", action="store_true", help="Keep this recording without transcribing it")
    parser.add_argument(
        "--hold-capture", action="store_true", help="Open the devices but keep no audio before begin_capture"
    )
    parser.add_argument("--duration", type=int, default=0, help="Duration in seconds (0 for manual stop)")


def read_stdin_commands(get_recorder, stdin_command, stop_event, hold=NOT_HELD):
    """Handle stop, cancel, begin and mute lines from stdin until a terminal command or its end.

    ``get_recorder`` is asked on every mute line, because a recorder may not exist yet.
    """
    for line in sys.stdin:
        control = parse_recorder_stdin_control(line)
        if control is None:
            continue
        if control[0] == "terminal":
            stdin_command["cmd"] = hold.end_command(control[1])
            stop_event.set()
            break
        if control[0] == "begin":
            hold.begin()
            continue
        if control[0] == "mute":
            source, muted = control[1]
            recorder = get_recorder()
            if recorder is not None:
                try:
                    recorder.set_source_muted(source, muted)
                except Exception as mute_err:
                    print(f"Warning: Failed to update mute state: {mute_err}", file=sys.stderr)
            continue
    else:
        # stdin EOF while capture is active — stop cleanly (no orphan).
        stdin_command["cmd"] = hold.end_command("stop")
        stop_event.set()
