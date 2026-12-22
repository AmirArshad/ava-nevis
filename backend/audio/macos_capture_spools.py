"""Capture spools of the macOS recorder: open, write desktop audio, close for the mix, release."""

from __future__ import annotations

import time
from typing import Optional

import numpy as np

from .capture_alignment import compute_capture_alignment_frames
from .capture_desktop_mix import alignment_from_start_times, install_live_mix
from .capture_manifest import CaptureManifestCoordinator, discard_capture_session
from .capture_mode import DESKTOP_ONLY_NO_AUDIO_MESSAGE
from .constants import MIC_BOOST_LINEAR
from .macos_pcm import _compute_subsampled_peak, _float32_to_pcm_bytes
from .track_spool import TrackSpool


class MacOSCaptureSpools:
    """Part of ``MacOSAudioRecorder``. The recorder's ``__init__`` sets every attribute used here.

    Messages to the app are sent by the recorder, never from here.
    """

    def _gate_desktop_chunk(self, chunk: np.ndarray) -> Optional[np.ndarray]:
        """Apply live desktop mute gate at capture time (before Swift read batching).

        None drops the chunk: the capture is held, and only its level is shown.
        """
        held = self._hold.held
        gated = self._get_mute_controller().desktop.process_float32(chunk)
        if not held:
            return gated
        with self.level_lock:
            self.desktop_level = _compute_subsampled_peak(gated)
        return None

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
            )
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
        mic_frames = 0
        include_desktop = False
        desktop_kept_apart = False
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
            else:
                mic_frames = mic_result.committed_frames

        if self._desktop_spool is not None:
            desktop_failed = bool(self._desktop_runtime_failure)
            # Late desktop failure: close at last valid frame (no mic-length pad)
            # and discard desktop for mic-only mix. Empty desktop: never pad silence.
            # v2.9 keeps this conservative policy. Linux may mix already-committed
            # desktop after a vanished monitor; macOS helper failure is not proven
            # safe to keep (partial/corrupt CoreAudio or ScreenCaptureKit output).
            pad_to = None
            if (
                self.include_mic
                and
                not desktop_failed
                and self._desktop_spool_accepted_any
                and mic_frames > 0
            ):
                pad_to = mic_frames
            desk_result = self._desktop_spool.close(final_frame_count=pad_to)
            self._desktop_spool = None
            desktop_kept_apart = self.include_mic and bool(desk_result.fail_reason)
            if desk_result.fail_reason and not desktop_failed:
                self._note_desktop_runtime_failure(
                    f"Desktop capture spool failed: {desk_result.fail_reason}",
                    code="DESKTOP_SPOOL_FAILED",
                )
                desktop_failed = True

            include_desktop = (
                not desktop_failed
                and self._desktop_spool_accepted_any
                and desk_result.committed_frames > 0
            )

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
        for spool in (self._mic_spool, self._desktop_spool):
            if spool is None:
                continue
            try:
                spool.close()
            except Exception:
                pass
        self._mic_spool = None
        self._desktop_spool = None
