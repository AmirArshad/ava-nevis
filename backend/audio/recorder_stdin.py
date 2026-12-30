"""Exact-token stdin command parsing for platform recorders.

Electron writes ``stop\\n``, ``cancel\\n``, ``begin_capture\\n`` or a live source-mute token
(``mute_mic``, ``unmute_mic``, ``mute_desktop``, ``unmute_desktop``).
Substring matching is unsafe because ``cancel`` must never trigger finalize,
mute tokens must never terminate capture, and tokens like ``stopgap`` or
``mute_mic_now`` must not match.
"""

from __future__ import annotations

from typing import Optional, Tuple, Union

RECORDER_STDIN_STOP = "stop"
RECORDER_STDIN_CANCEL = "cancel"
RECORDER_STDIN_BEGIN_CAPTURE = "begin_capture"
# The only line with a value: one JSON object in ASCII, on the same line.
RECORDER_STDIN_SET_SELECTION = "set_transcription_selection"
RECORDER_STDIN_MUTE_MIC = "mute_mic"
RECORDER_STDIN_UNMUTE_MIC = "unmute_mic"
RECORDER_STDIN_MUTE_DESKTOP = "mute_desktop"
RECORDER_STDIN_UNMUTE_DESKTOP = "unmute_desktop"

_VALID_COMMANDS = frozenset({RECORDER_STDIN_STOP, RECORDER_STDIN_CANCEL})
_MUTE_CONTROLS = {
    RECORDER_STDIN_MUTE_MIC: ("mic", True),
    RECORDER_STDIN_UNMUTE_MIC: ("mic", False),
    RECORDER_STDIN_MUTE_DESKTOP: ("desktop", True),
    RECORDER_STDIN_UNMUTE_DESKTOP: ("desktop", False),
}

RecorderStdinControl = Union[
    Tuple[str, str],
    Tuple[str, Tuple[str, bool]],
]


def parse_recorder_stdin_command(line: str) -> Optional[str]:
    """Return ``stop`` / ``cancel`` for an exact terminal token line, else None."""
    if not isinstance(line, str):
        return None
    token = line.strip().lower()
    if token in _VALID_COMMANDS:
        return token
    return None


def parse_recorder_stdin_control(line: str) -> Optional[RecorderStdinControl]:
    """Parse an exact-token stdin control line into terminal, begin or mute control.

    Returns:
      - ``("terminal", "stop" | "cancel")`` for terminal commands
      - ``("begin", "capture")`` to start keeping the audio of a held capture
      - ``("mute", ("mic" | "desktop", bool))`` for non-terminal mute commands
      - ``("selection", "<JSON>")`` with a new request for the transcription of this capture
      - ``None`` for unknown, empty, or malformed lines
    """
    if not isinstance(line, str):
        return None
    token = line.strip().lower()
    if token in _VALID_COMMANDS:
        return ("terminal", token)
    if token == RECORDER_STDIN_BEGIN_CAPTURE:
        return ("begin", "capture")
    command, _, value = line.strip().partition(" ")
    if command == RECORDER_STDIN_SET_SELECTION and value:
        return ("selection", value)
    mute_target = _MUTE_CONTROLS.get(token)
    if mute_target is not None:
        return ("mute", mute_target)
    return None


def resolve_post_exception_capture_action(
    *,
    cancel_requested: bool,
    recording_cancelled: bool,
) -> str:
    """Decide capture cleanup after an outer recorder exception.

    Returns:
      - ``\"cancel\"``: attempt discard (never finalize)
      - ``\"stop\"``: best-effort finalize / recover audio
      - ``\"noop\"``: cancel already completed; do not finalize
    """
    if recording_cancelled:
        return "noop"
    if cancel_requested:
        return "cancel"
    return "stop"
