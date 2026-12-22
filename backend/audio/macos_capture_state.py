"""Running state, wake-up events, live mute and levels of the macOS recorder."""

from __future__ import annotations

import threading

from .mute_gate import RecorderMuteController


class MacOSCaptureState:
    """Part of ``MacOSAudioRecorder``. The recorder's ``__init__`` sets every attribute used here."""

    def _get_mute_controller(self) -> RecorderMuteController:
        controller = getattr(self, "_mute_controller", None)
        if controller is None:
            rate = int(getattr(self, "sample_rate", 48000) or 48000)
            controller = RecorderMuteController(
                include_mic=bool(getattr(self, "include_mic", True)),
                include_desktop=bool(getattr(self, "include_desktop", True)),
                mic_sample_rate=rate,
                desktop_sample_rate=rate,
            )
            self._mute_controller = controller
        return controller

    def get_audio_levels(self):
        """Get current audio levels for visualization."""
        mute_ctrl = self._get_mute_controller()
        with self.level_lock:
            # Ensure values are valid floats between 0.0 and 1.0
            mic = (
                0.0
                if mute_ctrl.mic.is_muted()
                else max(0.0, min(1.0, float(self.mic_level) if self.mic_level is not None else 0.0))
            )
            desktop = (
                0.0
                if mute_ctrl.desktop.is_muted()
                else max(0.0, min(1.0, float(self.desktop_level) if self.desktop_level is not None else 0.0))
            )
            return (mic, desktop)

    def _get_stop_signal(self) -> threading.Event:
        signal = getattr(self, "_stop_signal", None)
        if signal is None:
            signal = threading.Event()
            self._stop_signal = signal
        return signal

    def _get_desktop_wake_event(self) -> threading.Event:
        event = getattr(self, "_desktop_wake_event", None)
        if event is None:
            event = threading.Event()
            self._desktop_wake_event = event
        return event

    def is_recording(self):
        """Check if currently recording (thread-safe)."""
        with self._running_lock:
            return self.is_running

    def _set_running(self, value: bool):
        """Set the running state (thread-safe) and signal waiting capture threads."""
        with self._running_lock:
            self.is_running = value
        stop_signal = self._get_stop_signal()
        desktop_wake = self._get_desktop_wake_event()
        if value:
            stop_signal.clear()
            desktop_wake.clear()
        else:
            stop_signal.set()
            desktop_wake.set()
            external_stop = getattr(self, "_external_stop_event", None)
            if external_stop is not None:
                external_stop.set()

    def _get_running(self) -> bool:
        """Get the running state (thread-safe)."""
        with self._running_lock:
            return self.is_running
