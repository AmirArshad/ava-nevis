"""Command-line code shared by the platform recorders."""

from __future__ import annotations

import sys
import time

from .capture_hold import NOT_HELD
from .capture_manifest import parse_transcription_selection_argument
from .recorder_stdin import parse_recorder_stdin_control
from .recorder_stdout import send_event_message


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


def _end(stdin_command, stop_event, hold, command):
    stdin_command["cmd"] = hold.end_command(command)
    stdin_command["received"] = True
    stop_event.set()


def wait_until_ready(ready, timeout, start_ended):
    """Wait for a source to open. False after the time-out, or once a command ended the start."""
    deadline = time.monotonic() + timeout
    while not ready.wait(0.05):
        if start_ended() or time.monotonic() >= deadline:
            return False
    return True


def exit_after_failed_start(stdin_command, send_json):
    """Leave a recorder that did not start. A command that ended the start gets its answer here."""
    if "received" not in stdin_command:
        sys.exit(1)
    send_json({"success": True, "cancelled": True})
    sys.exit(0)


def change_transcription_selection(recorder, raw, send_json):
    """Replace the request this capture is transcribed with, in the capture first and then in the result.

    When it cannot be written, the request before it stays in both. Stop comes on the same stdin, so a
    change that was sent before it counts. Every line gets one answer, in the order of the lines.
    """
    try:
        selection = parse_transcription_selection_argument(raw)
        recorder._capture_manifest.set_transcription_selection(selection)
        recorder.transcription_selection = selection
        saved = True
    except Exception as exc:  # noqa: BLE001 - the recording goes on
        print(f"Warning: Failed to change the transcription request: {exc}", file=sys.stderr)
        saved = False
    send_event_message("transcription_selection_changed", "", send_json=send_json, saved=saved)


def read_stdin_commands(get_recorder, stdin_command, stop_event, hold=NOT_HELD, *, send_json=None):
    """Handle stop, cancel, begin, mute and selection lines from stdin until a terminal command or its end.

    ``get_recorder`` is asked on every mute line, because a recorder may not exist yet.
    """
    for line in sys.stdin:
        control = parse_recorder_stdin_control(line)
        if control is None:
            continue
        if control[0] == "terminal":
            _end(stdin_command, stop_event, hold, control[1])
            break
        if control[0] == "begin":
            hold.begin()
            continue
        if control[0] == "selection":
            change_transcription_selection(get_recorder(), control[1], send_json)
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
        _end(stdin_command, stop_event, hold, "stop")
