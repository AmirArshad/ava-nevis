"""Shared structured stdout emitters for platform recorders.

Recorder control flow uses stdout JSON only (`levels`, `event`, `warning`,
`error`). stderr must remain debug-only. Keep emitted shapes byte-stable —
Electron parses these in the main process.
"""

from __future__ import annotations

import json
import os
import sys
import threading
from typing import Any, Callable, Dict, Optional

# Per-process lock; each recorder child has its own interpreter.
_stdout_lock = threading.Lock()


class _AppStream:
    """stdout or stderr of a recorder whose app may die first.

    A write to a closed pipe raises, also inside the ``except`` blocks that report an error, and
    would end the recorder before it has saved. From the first such failure on, output is dropped.
    """

    def __init__(self, stream: Any) -> None:
        self._stream = stream
        self.lost = False

    def __getattr__(self, name: str) -> Any:
        return getattr(self._stream, name)

    def write(self, text: str) -> int:
        self._run(lambda: self._stream.write(text))
        return len(text)

    def flush(self) -> None:
        self._run(self._stream.flush)

    def _run(self, action: Callable[[], Any]) -> None:
        if self.lost:
            return
        try:
            action()
        except (UnicodeError, BlockingIOError):
            raise
        except (OSError, ValueError):
            self.lost = True
            try:
                # What is still buffered must have somewhere to go when the interpreter exits.
                null = os.open(os.devnull, os.O_WRONLY)
                os.dup2(null, self._stream.fileno())
                os.close(null)
            except (OSError, ValueError, AttributeError):
                pass


def survive_app_exit() -> None:
    """Keep this recorder working when the app that reads its output is gone."""
    for name in ("stdout", "stderr"):
        stream = getattr(sys, name)
        if stream is not None and not isinstance(stream, _AppStream):
            setattr(sys, name, _AppStream(stream))


def app_is_gone() -> bool:
    """Ask the pipe itself, with an empty line that the app ignores."""
    if not isinstance(sys.stdout, _AppStream):
        return False
    print(flush=True)
    return sys.stdout.lost


def send_json_message(message: Any, *, lock: Optional[threading.Lock] = None) -> None:
    """Print one JSON control message to stdout (thread-safe)."""
    with lock or _stdout_lock:
        print(json.dumps(message), flush=True)


def send_event_message(
    event: str,
    message: str,
    *,
    lock: Optional[threading.Lock] = None,
    send_json: Optional[Callable[[Any], None]] = None,
    **extra: Any,
) -> None:
    payload: Dict[str, Any] = {
        "type": "event",
        "event": event,
        "message": message,
    }
    payload.update(extra)
    (send_json or (lambda msg: send_json_message(msg, lock=lock)))(payload)


def send_warning_message(
    code: str,
    message: str,
    *,
    lock: Optional[threading.Lock] = None,
    send_json: Optional[Callable[[Any], None]] = None,
    **extra: Any,
) -> None:
    payload: Dict[str, Any] = {
        "type": "warning",
        "code": code,
        "message": message,
    }
    payload.update(extra)
    (send_json or (lambda msg: send_json_message(msg, lock=lock)))(payload)


def send_error_message(
    code: str,
    message: str,
    *,
    lock: Optional[threading.Lock] = None,
    send_json: Optional[Callable[[Any], None]] = None,
    **extra: Any,
) -> None:
    payload: Dict[str, Any] = {
        "type": "error",
        "code": code,
        "message": message,
    }
    payload.update(extra)
    (send_json or (lambda msg: send_json_message(msg, lock=lock)))(payload)


def bind_recorder_stdout_emitters(lock: Optional[threading.Lock] = None) -> Dict[str, Callable[..., None]]:
    """Return `_send_*` callables closed over a shared lock (recorder Pattern A seam)."""
    active_lock = lock or _stdout_lock

    def _send_json_message(message: Any) -> None:
        send_json_message(message, lock=active_lock)

    def _send_event_message(event: str, message: str, **extra: Any) -> None:
        send_event_message(event, message, lock=active_lock, send_json=_send_json_message, **extra)

    def _send_warning_message(code: str, message: str, **extra: Any) -> None:
        send_warning_message(code, message, lock=active_lock, send_json=_send_json_message, **extra)

    def _send_error_message(code: str, message: str, **extra: Any) -> None:
        send_error_message(code, message, lock=active_lock, send_json=_send_json_message, **extra)

    return {
        "_send_json_message": _send_json_message,
        "_send_event_message": _send_event_message,
        "_send_warning_message": _send_warning_message,
        "_send_error_message": _send_error_message,
    }
