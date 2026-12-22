"""Pulse source lists for the Linux recorder, and the watch for a monitor that disappears."""

from __future__ import annotations

import sys
import time
from typing import Any, Callable

from .linux_devices import _pulse_source_names

# Bounds how long stop/cancel will wait to close the watch client behind an
# in-flight source_list(). Correctness (never free a libpulse mainloop under an
# active call) must not turn into an unbounded stall on the stop path.
WATCH_PULSE_CLOSE_TIMEOUT_SECONDS = 2.0
# A running monitor delivers silence all the time, so this long without a chunk is unusual.
BLOCKED_MONITOR_SECONDS = 2.0


class LinuxMonitorWatch:
    """Part of ``LinuxAudioRecorder``. The recorder's ``__init__`` sets every attribute used here."""

    def _with_pulse(self, callback: Callable[[Any], Any]) -> Any:
        pulse = self._pulse_factory()
        enter = getattr(pulse, "__enter__", None)
        if enter is not None:
            with pulse as client:
                return callback(client)
        try:
            return callback(pulse)
        finally:
            closer = getattr(pulse, "close", None)
            if closer is not None:
                closer()

    def _list_source_names(self) -> list[str]:
        return self._with_pulse(_pulse_source_names)

    def _close_watch_pulse(self, *, final: bool = False) -> None:
        """Drop the long-lived monitor-watch Pulse client (safe to call twice).

        The close happens **under** ``_watch_pulse_lock`` on purpose. Stop and
        cancel join the desktop thread with a bounded timeout, so a capture
        thread stalled inside ``recorder.record()`` can still be mid
        ``source_list()`` on this client when the main thread gives up waiting.
        Freeing a libpulse mainloop underneath an in-flight call is a native
        use-after-free, not a catchable Python error — serialise instead.

        ``final=True`` latches the client closed so a late watchdog iteration
        cannot immediately reconnect the handle the caller just tore down. The
        latch is set before contending for the lock so it takes effect even if
        the close itself is skipped.

        The lock acquire is bounded: a wedged ``source_list()`` must not stall
        stop indefinitely. Giving up leaks one Pulse client until the desktop
        thread's ``finally`` closes it (or the process exits), which is strictly
        better than either a segfault or a hung stop.
        """
        if final:
            self._watch_pulse_closed = True
        acquired = self._watch_pulse_lock.acquire(timeout=WATCH_PULSE_CLOSE_TIMEOUT_SECONDS)
        if not acquired:
            print(
                "Warning: Pulse watch client is busy; leaving it to the capture thread to close",
                file=sys.stderr,
            )
            return
        try:
            pulse = self._watch_pulse
            self._watch_pulse = None
            if pulse is None:
                return
            closer = getattr(pulse, "close", None)
            if closer is None:
                return
            try:
                closer()
            except Exception as exc:
                print(f"Warning: closing Pulse watch client failed: {exc}", file=sys.stderr)
        finally:
            self._watch_pulse_lock.release()

    def _watch_source_names(self) -> list[str]:
        """Source names over one long-lived client.

        The vanished-monitor watchdog runs twice a second for the whole meeting;
        reconnecting per poll would blow thousands of Pulse handshakes through
        the desktop capture read loop. The client is rebuilt only after a failure.

        The whole call is serialised against ``_close_watch_pulse`` so stop and
        cancel cannot free the client while this thread is inside libpulse.
        """
        with self._watch_pulse_lock:
            if self._watch_pulse_closed:
                raise RuntimeError("Pulse watch client is closed")
            if self._watch_pulse is None:
                self._watch_pulse = self._pulse_factory()
            pulse = self._watch_pulse
            try:
                return _pulse_source_names(pulse)
            except Exception:
                self._close_watch_pulse()
                raise

    def _watch_blocked_monitor(self) -> None:
        """Notice a vanished monitor whose stream delivers nothing more.

        The capture thread is then blocked inside ``record()`` and never gets to its own check.
        """
        while self._get_running() and not self._desktop_give_up and not self._desktop_runtime_failure:
            time.sleep(0.5)
            if time.monotonic() - self._last_desktop_data_time < BLOCKED_MONITOR_SECONDS:
                continue
            if self._monitor_still_listed():
                continue
            if self._get_running() and not self._desktop_give_up and not self._desktop_runtime_failure:
                self._note_desktop_runtime_failure(
                    f"Desktop monitor {self.desktop_device_id} disappeared from Pulse.",
                    code="DESKTOP_MONITOR_VANISHED",
                )

    def _monitor_still_listed(self) -> bool:
        if not self._desktop_pulse_name:
            return False
        with self._watch_pulse_lock:
            if self._watch_pulse_closed:
                # Stop/cancel already tore the watch down; never report a vanish
                # on the way out, and do not reconnect just to answer.
                return True
        try:
            return self._desktop_pulse_name in self._watch_source_names()
        except Exception as exc:
            print(f"Warning: Pulse source_list() probe failed: {exc}", file=sys.stderr)
            return True
