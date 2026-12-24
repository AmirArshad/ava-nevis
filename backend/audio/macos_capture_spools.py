"""Capture spools of the macOS recorder: open, write desktop audio, close for the mix, release."""

from __future__ import annotations

import sys
import time
from typing import Optional

import numpy as np

from .capture_alignment import compute_capture_alignment_frames
from .capture_desktop_mix import alignment_from_start_times, install_live_mix
from .capture_manifest import CaptureManifestCoordinator, discard_capture_session
from .capture_mode import DESKTOP_ONLY_NO_AUDIO_MESSAGE
from .constants import MIC_BOOST_LINEAR
from .macos_mic_placement import MicrophonePlacement
from .macos_pcm import _compute_subsampled_peak, _float32_to_pcm_bytes
from .track_spool import TrackSpool

# More than a late chunk of a stream without a pause.
PAUSE_SILENCE_MIN_SECONDS = 0.25


class MacOSCaptureSpools:
    """Part of ``MacOSAudioRecorder``. The recorder's ``__init__`` sets every attribute used here.

    Messages to the app are sent by the recorder, never from here.
    """

    # Keeps the microphone at its place after a gap. None while no microphone track is open.
    _mic_placement: Optional[MicrophonePlacement] = None

    def _write_mic(self, pcm: bytes, frame_position: int) -> bool:
        """Runs in the audio callback, or in the main loop for a block that waited."""
        spool = self._mic_spool
        if spool is None or spool.append(pcm, frame_position=frame_position):
            return True
        # Stop closed the track under a callback. Closing it reports a real write failure.
        if self._get_running():
            with self._error_lock:
                self._last_error = (
                    "Audio capture writer stalled; recording was stopped to preserve committed audio."
                )
            self._error_event.set()
            self._set_running(False)
        return False

    def _settle_microphone(self, now: Optional[float] = None) -> None:
        """Write the blocks that wait for the next ones. With ``now``, only if they waited too long."""
        if self._mic_placement is not None:
            self._mic_placement.settle(now)

    def _finish_microphone_placement(self) -> None:
        placement = self._mic_placement
        if placement is None:
            return
        placement.settle()
        self._mic_placement = None
        print(f"Microphone gaps filled: {placement.pauses}, {placement.silence_seconds:.3f}s of silence",
              file=sys.stderr)

    def _gate_desktop_chunk(self, chunk: np.ndarray) -> Optional[np.ndarray]:
        """Apply live desktop mute gate at capture time (before Swift read batching).

        None drops the chunk: the capture is held, and only its level is shown, or the desktop
        audio was reported as lost, and then the app offers no mute for it any more.
        """
        if self._desktop_runtime_failure:
            return None
        held = self._hold.held
        gated = self._get_mute_controller().desktop.process_float32(chunk)
        if not held:
            return self._drop_desktop_audio_before_opening(gated)
        self._note_held_desktop_audio(len(chunk))
        with self.level_lock:
            self.desktop_level = _compute_subsampled_peak(gated)
        return None

    def _note_held_desktop_audio(self, frames: int) -> None:
        """Keep the time up to which the helper's stream was received.

        That is now, except while the silence of a long pause is read: it comes all at once, and the
        capture may open in the middle of it.
        """
        now = time.monotonic()
        if self._desktop_held_until is not None:
            position = self._desktop_held_until + frames / self.sample_rate
            if now - position > PAUSE_SILENCE_MIN_SECONDS:
                self._desktop_held_until = position
                return
        self._desktop_held_until = now

    def _drop_desktop_audio_before_opening(self, chunk: np.ndarray) -> Optional[np.ndarray]:
        """Start the desktop track at the opening of the hold.

        The helper's stream has no gaps: when sound comes back after a pause, the helper first sends
        silence for the pause. So what arrives now follows the last audio that was dropped, also when
        that is seconds ago, and its first part belongs to the time before the opening.
        """
        if self._desktop_held_until is not None:
            before = self.recording_start_time - self._desktop_held_until
            self._desktop_held_until = None
            self._desktop_frames_before_opening = max(0, int(round(before * self.sample_rate)))
            self.desktop_capture.first_audio_time = self.recording_start_time
        dropped = min(self._desktop_frames_before_opening, len(chunk))
        self._desktop_frames_before_opening -= dropped
        return chunk[dropped:] if dropped < len(chunk) else None

    def _write_gated_desktop_chunk(self, gated: np.ndarray) -> bool:
        """Forward already-gated float32 desktop chunks to the desktop spool."""
        if self._desktop_spool is None:
            return False
        desktop_gate = self._get_mute_controller().desktop
        pcm = _float32_to_pcm_bytes(gated)
        accepted = bool(self._desktop_spool.append(pcm))
        if accepted:
            self._desktop_spool_accepted_any = True
            level_lock = getattr(self, "level_lock", None)
            if level_lock is not None:
                level = 0.0 if desktop_gate.is_muted() else _compute_subsampled_peak(gated)
                with level_lock:
                    self.desktop_level = 0.0 if desktop_gate.is_muted() else level
        return accepted

    def _open_capture_spools(self, *, mic_channels: Optional[int] = None) -> None:
        started_ns = time.time_ns()
        started_iso = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self._mic_spool_channels = int(mic_channels) if self.include_mic else None
        self._desktop_spool_accepted_any = False
        self._spool_close_fail_reason = None
        self._capture_manifest = CaptureManifestCoordinator.create(
            self.output_path,
            started_at_ns=started_ns,
            started_at_iso=started_iso,
            transcription_selection=getattr(self, "transcription_selection", None),
            audio_only=getattr(self, "audio_only", False) is True,
        )
        install_live_mix(self)
        with self._capture_manifest.batch():
            self._capture_manifest.set_processing_profile("macos-v1")
            self._capture_manifest.set_mix_params(
                mic_volume=self.mic_volume,
                desktop_volume=self.desktop_volume,
                mic_boost=MIC_BOOST_LINEAR,
            )
            if self.include_mic:
                if self._mic_spool_channels is None:
                    raise RuntimeError("Microphone channels are required for microphone capture")
                self._capture_manifest.add_track(
                    "mic", sample_rate=self.sample_rate, channels=self._mic_spool_channels, dtype="<f4"
                )
            if self.include_desktop and self.desktop_capture is not None:
                self._capture_manifest.add_track(
                    "desktop",
                    sample_rate=self.sample_rate,
                    channels=self.channels,
                    dtype="<f4",
                )
            self._capture_manifest.set_primary_track("mic" if self.include_mic else "desktop")

        if self.include_mic:
            self._mic_spool = TrackSpool(
                self._capture_manifest, self._capture_manifest.session_dir, "mic",
                sample_rate=self.sample_rate, channels=self._mic_spool_channels, dtype="<f4",
                max_silence_gap_s=None,  # The capture clock cannot jump, so a gap is as long as it says.
            )
            self._mic_placement = MicrophonePlacement(
                self.sample_rate, self._mic_spool_channels, self._write_mic)
        if self.include_desktop and self.desktop_capture is not None:
            self._desktop_spool = TrackSpool(
                self._capture_manifest,
                self._capture_manifest.session_dir,
                "desktop",
                sample_rate=self.sample_rate,
                channels=self.channels,
                dtype="<f4",
            )

    def _compute_spool_alignment_frames(self) -> dict:
        """Derive start-alignment frame pads/trims without loading PCM."""
        return compute_capture_alignment_frames(
            recording_start_time=self.recording_start_time,
            mic_capture_start_time=self.mic_capture_start_time,
            desktop_capture_start_time=self.desktop_capture_start_time,
            sample_rate=self.sample_rate,
            preroll_seconds=self.preroll_seconds,
        )

    def _live_alignment_frames(self) -> Optional[dict]:
        return alignment_from_start_times(self, getattr(self.desktop_capture, "first_audio_time", None))

    def _close_capture_spools_for_mix(self) -> None:
        """Close/commit spools and prepare the manifest for bounded finalization."""
        self._finish_microphone_placement()
        if self._mic_spool is not None:
            mic_result = self._mic_spool.close()
            self._mic_spool = None
            if mic_result.fail_reason:
                self._spool_close_fail_reason = (
                    f"Microphone capture spool failed: {mic_result.fail_reason}"
                )
                with self._error_lock:
                    self._last_error = self._spool_close_fail_reason
                self._error_event.set()

        include_desktop, desktop_kept_apart = self._close_desktop_spool()

        if not self.include_mic:
            if not include_desktop:
                raise RuntimeError(DESKTOP_ONLY_NO_AUDIO_MESSAGE)
            include_desktop = False

        if self._capture_manifest is not None:
            try:
                with self._capture_manifest.batch():
                    if desktop_kept_apart:
                        self._capture_manifest.write_mix_settings(keepDesktopTrack=True)
                    self._capture_manifest.set_include_desktop(include_desktop)
                    if include_desktop:
                        alignment = self._compute_spool_alignment_frames()
                        self._capture_manifest.set_alignment(**{
                            "desktop_trim_frames": alignment["desktopTrimFrames"],
                            "desktop_leading_pad_frames": alignment["desktopLeadingPadFrames"],
                            "mic_leading_pad_frames": alignment["micLeadingPadFrames"],
                        })
                    self._capture_manifest.set_primary_track("mic" if self.include_mic else "desktop")
                    self._capture_manifest.set_state("finalizing")
            except Exception as exc:
                if include_desktop or not self.include_mic:
                    # Prefer failing stop (mic committed + recoverable) over silent
                    # mic-only finalize that deletes desktop segments, or unaligned mix.
                    # Desktop-primary has no microphone to degrade onto at all, so an
                    # unverified manifest must fail stop and stay recoverable.
                    raise RuntimeError(
                        f"Failed to persist desktop mix settings before finalization: {exc}"
                    ) from exc
                try:
                    self._warn_desktop_manifest_update_failed(exc)
                except Exception:
                    pass
                try:
                    with self._capture_manifest.batch():
                        if desktop_kept_apart:
                            self._capture_manifest.write_mix_settings(keepDesktopTrack=True)
                        self._capture_manifest.set_include_desktop(False)
                        self._capture_manifest.set_state("finalizing")
                except Exception as retry_exc:
                    raise RuntimeError(
                        f"Failed to update capture manifest before finalization: {retry_exc}"
                    ) from retry_exc

    def _release_capture_spools(self) -> None:
        self._mic_placement = None
        for spool in (self._mic_spool, self._desktop_spool):
            if spool is None:
                continue
            try:
                spool.close()
            except Exception:
                pass
        self._mic_spool = None
        self._desktop_spool = None
        if self._capture_manifest is not None:
            try:
                self._capture_manifest.close()
            except Exception:
                pass
            self._capture_manifest = None
        self._mic_spool_channels = None

    def _release_and_discard_startup_capture(self) -> None:
        """Close spool handles, then delete a never-started capture directory."""
        session_dir = None
        if self._capture_manifest is not None:
            session_dir = self._capture_manifest.session_dir
        self._release_capture_spools()
        if session_dir is not None:
            discard_capture_session(session_dir)

    def _close_spool_handles_for_discard(self) -> None:
        """Close track spool writers without entering the finalize path."""
        self._mic_placement = None  # A block that still waits is discarded too.
        for spool in (self._mic_spool, self._desktop_spool):
            if spool is None:
                continue
            try:
                spool.close(discard=True)
            except Exception:
                pass
        self._mic_spool = None
        self._desktop_spool = None
