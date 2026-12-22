"""What a recorder does and says when a source is lost while it records."""

from __future__ import annotations

import sys
from typing import Any, Callable, Optional

# The same time as the Windows callback watchdog allows.
MIC_NO_DATA_SECONDS = 10.0
DESKTOP_ONLY_SOURCE_LOST = "DESKTOP_ONLY_SOURCE_LOST"


def end_without_source(recorder: Any, cause: str, send_error: Callable[..., None]) -> None:
    """A desktop-only recording has nothing left to record. It ends and saves what it has."""
    if recorder.end_reason is not None:
        return
    recorder.end_reason = DESKTOP_ONLY_SOURCE_LOST
    print(f"ERROR: {cause}", file=sys.stderr)
    send_error(
        DESKTOP_ONLY_SOURCE_LOST,
        f"{cause} The recording has ended.",
        help="The desktop audio recorded before this point is being saved.",
    )


def with_end_reason(result: dict, recorder: Any) -> dict:
    """The successful result says why a recording ended without being asked to."""
    end_reason = getattr(recorder, "end_reason", None)
    return result if end_reason is None else {**result, "endReason": end_reason}


class SourceLoss:
    """Part of the Linux and macOS recorders, which provide ``_warn`` and ``_error``."""

    end_reason: Optional[str] = None
    # When the microphone last delivered anything, in the clock of ``capture_clock``.
    last_mic_data_time: Optional[float] = None
    _mic_loss_reported = False
    _desktop_runtime_failure: Optional[str] = None
    _desktop_runtime_warning_sent = False
    _desktop_partial_capture = False

    def _reset_source_loss(self) -> None:
        self.end_reason = None
        self.last_mic_data_time = None
        self._mic_loss_reported = False
        self._desktop_runtime_failure = None
        self._desktop_runtime_warning_sent = False
        self._desktop_partial_capture = False

    def check_microphone_data(self) -> None:
        """Warn once when the open microphone delivers nothing.

        Called from the main loop, because a Linux capture thread is blocked while nothing comes.
        """
        if not self.include_mic or self._hold.held or self._get_mute_controller().mic.is_muted():
            return
        # A held capture moves its start to the opening, so the time before does not count.
        since = max(self.recording_start_time, self.last_mic_data_time or self.recording_start_time)
        if self.capture_clock() - since < MIC_NO_DATA_SECONDS:
            self._mic_loss_reported = False
            return
        if self._mic_loss_reported:
            return
        self._mic_loss_reported = True
        self._warn(
            "MIC_NO_DATA",
            f"No microphone audio has arrived for {MIC_NO_DATA_SECONDS:g} seconds. "
            "The recording continues without your microphone.",
            help="Check that the microphone is connected and switched on.",
        )

    def _note_desktop_runtime_failure(
        self,
        message: str,
        *,
        code: str = "DESKTOP_RECORDING_FAILED",
        warn: bool = True,
    ) -> None:
        """Desktop audio is lost. The microphone goes on, and a desktop-only recording ends."""
        if message[-1:] not in (".", "!", "?"):
            message += "."  # A sentence follows.
        if not self._desktop_runtime_failure:
            self._desktop_runtime_failure = message
        with self.level_lock:
            self.desktop_level = 0.0
        # `warn=False` records the cause without emitting: used at startup for
        # desktop-only, where the caller immediately reports the same text as a
        # terminal `error`. Emitting both would duplicate it in the UI log.
        if not warn or self._desktop_runtime_warning_sent:
            return
        self._desktop_runtime_warning_sent = True
        if not self.include_mic and self._get_running():
            end_without_source(self, message, self._error)
            self._set_running(False)
            return
        print(f"WARNING: {message}", file=sys.stderr)
        # Desktop audio already committed to the spool is kept in the mix, so the
        # user-facing copy must not claim a mic-only save when it is only partial.
        # A failed writer is the exception: beside a microphone, its track is left out.
        spool = self._desktop_spool
        writer_failed = code == "DESKTOP_SPOOL_FAILED" or bool(spool is not None and spool.fail_reason)
        if self._desktop_spool_accepted_any and not (writer_failed and self.include_mic):
            self._desktop_partial_capture = True
            self._warn(
                code,
                f"{message} Desktop audio recorded before this point is kept.",
                help=(
                    "Desktop audio capture stopped part-way through. The saved file "
                    "contains the desktop audio captured up to that point"
                    + (", plus the full microphone recording." if self.include_mic else ".")
                ),
            )
        elif not self.include_mic:
            # Desktop-only has no microphone to fall back to; never offer one.
            self._warn(
                code,
                message,
                help="Desktop audio capture failed and this recording requested desktop audio only.",
            )
        else:
            self._warn(
                code,
                f"{message} Continuing with microphone audio only.",
                help="Desktop audio capture failed. The saved file will contain microphone audio only.",
            )

    def _close_desktop_spool(self) -> tuple[bool, bool]:
        """Close the desktop track. Returns (it holds usable audio, it is kept outside the file).

        A lost source leaves everything already committed usable: a monitor that vanished, a
        stopped macOS helper. A failed writer leaves the track out of a file that has a
        microphone, and the capture then stays. A desktop-only file still gets what was written,
        because there is nothing else to save. The track ends at its last real frame. The mixer
        fills the rest, and a pad here would count as desktop audio after the microphone's end.
        """
        spool = self._desktop_spool
        if spool is None:
            return False, False
        result = spool.close()
        self._desktop_spool = None
        if result.fail_reason:
            if self._desktop_partial_capture:
                # The earlier warning promised the audio that is now left out.
                self._desktop_runtime_warning_sent = False
            self._note_desktop_runtime_failure(
                f"Desktop capture spool failed: {result.fail_reason}", code="DESKTOP_SPOOL_FAILED")
        kept_apart = self.include_mic and bool(result.fail_reason)
        usable = self._desktop_spool_accepted_any and result.committed_frames > 0
        return usable and not kept_apart, kept_apart
