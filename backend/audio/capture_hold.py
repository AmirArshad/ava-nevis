"""Opened devices whose audio is not kept until the app's countdown is over.

With ``--hold-capture`` a recorder starts as usual but keeps no audio until ``begin_capture``.
Every time that audio is placed by starts at that moment.
"""

from __future__ import annotations

import threading
import time
from typing import Any, Callable, Optional

from .recorder_stdin import RECORDER_STDIN_CANCEL

# The app opens the hold within a countdown. If it does not, a late start is worse than an early one.
HOLD_TIMEOUT_SECONDS = 15.0


class CaptureHold:
    """Audio callbacks read ``held`` without a lock. It turns false once and never back."""

    def __init__(self, held: bool) -> None:
        self.held = bool(held)
        self._lock = threading.Lock()
        self._begin_requested = False
        self._ended = False
        self._recorder: Any = None
        self._send_event: Optional[Callable[[str, str], None]] = None
        self._timer: Optional[threading.Timer] = None

    def recorder_ready(self, recorder: Any, send_event: Callable[[str, str], None]) -> None:
        """The devices are open and the app was told so."""
        with self._lock:
            if not self.held or self._ended:
                return
            self._recorder, self._send_event = recorder, send_event
            begin_now = self._begin_requested
            if not begin_now:
                self._timer = threading.Timer(HOLD_TIMEOUT_SECONDS, self.begin)
                self._timer.daemon = True
                self._timer.start()
        if begin_now:
            self.begin()

    def begin(self) -> None:
        """Keep audio from now on. Without effect when it is kept already."""
        with self._lock:
            if not self.held or self._ended:
                return
            if self._recorder is None:
                self._begin_requested = True
                return
            # In the clock that the recorder places its audio by. Only Windows still uses wall time.
            self._recorder.recording_start_time = getattr(self._recorder, "capture_clock", time.time)()
            self.held = False
            self._stop_timer()
        self._send_event("capture_started", "Recording audio.")

    def end_command(self, command: str) -> str:
        """What a terminal command means now. Nothing was recorded yet: discard."""
        with self._lock:
            if not self.held:
                return command
            self._ended = True
            self._stop_timer()
            return RECORDER_STDIN_CANCEL

    def _stop_timer(self) -> None:
        if self._timer is not None:
            self._timer.cancel()


NOT_HELD = CaptureHold(False)
