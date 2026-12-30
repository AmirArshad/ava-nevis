"""
Windows Audio Recorder (v2).

Records microphone and desktop audio to durable ``{stem}.capture/`` track
spools during capture, then finalizes with bounded multi-pass post-processing
(``finalize_capture``). This avoids real-time buffer synchronization issues
and whole-session RAM buffers.

Key features:
- Separate mic and desktop audio capture using WASAPI
- Timestamp-aware desktop spool writes (WASAPI loopback only sends callbacks
  while a stream plays on the device; silence is materialized on disk)
- Bounded post-processing mix with minimal enhancement for natural sound quality
- High-quality Opus compression via ffmpeg

Module structure:
- constants.py: Configuration values
- streaming_post_processor.py: Bounded finalization (resample/enhance/mix/encode)
- track_spool.py / capture_manifest.py: Durable capture segments
- track_placement.py: Where each block of audio belongs in its track
- windows_silent_output.py: Plays silence, so that the end of a short sound arrives
"""

import sys
import os
import threading
import time
import platform
from pathlib import Path
from typing import Optional

import numpy as np
import pyaudiowpatch as pyaudio

from . import recorder_stdout as _recorder_stdout
from .recorder_cli import add_capture_arguments, read_stdin_commands
from .compressor import log_recorder_ffmpeg_path


# Lock for thread-safe JSON output to stdout
_stdout_lock = threading.Lock()


def _send_json_message(message):
    _recorder_stdout.send_json_message(message, lock=_stdout_lock)


def _send_event_message(event: str, message: str, **extra):
    _recorder_stdout.send_event_message(
        event,
        message,
        lock=_stdout_lock,
        send_json=_send_json_message,
        **extra,
    )


def _send_warning_message(code: str, message: str, **extra):
    _recorder_stdout.send_warning_message(
        code,
        message,
        lock=_stdout_lock,
        send_json=_send_json_message,
        **extra,
    )


def _send_error_message(code: str, message: str, **extra):
    _recorder_stdout.send_error_message(
        code,
        message,
        lock=_stdout_lock,
        send_json=_send_json_message,
        **extra,
    )

# Import from our modular components
from .constants import (
    DEFAULT_SAMPLE_RATE,
    DEFAULT_CHANNELS,
    DEFAULT_CHUNK_SIZE,
    WINDOWS_CHUNK_MULTIPLIER,
    DEFAULT_PREROLL_SECONDS,
    COMMON_SAMPLE_RATES,
    WATCHDOG_CHECK_INTERVAL,
    WATCHDOG_STALL_THRESHOLD,
    LEVEL_SUBSAMPLE_FACTOR,
    MIC_BOOST_LINEAR,
)
from .track_placement import TrackPlacement, awake_seconds
from .audio_arrival import ArrivalWatch
from .windows_callback_health import evaluate_callback_stalls
from .windows_silent_output import LoopbackPlacement, SilentOutput, is_silence
from .windows_timing_report import print_timing_report
from .capture_hold import NOT_HELD, CaptureHold
from .capture_manifest import (
    CaptureManifestCoordinator,
    MANIFEST_FILENAME,
    discard_capture_session,
    mark_capture_discarded_and_cleanup,
    parse_transcription_selection_argument,
)
from .capture_desktop_mix import install_live_mix
from .capture_recovery import recorder_handoff_hook
from .capture_spool_runtime import with_transcription_selection
from .track_rates import track_bytes_per_second
from .track_spool import TrackSpool
from .streaming_post_processor import FinalizationError, finalize_capture
from .source_loss import end_without_source, with_end_reason
from .capture_mode import DESKTOP_ONLY_NO_AUDIO_MESSAGE, resolve_capture_mode
from .device_choice import add_chosen_devices_argument, find_chosen_device
from .mute_gate import RecorderMuteController
from .start_failure import StartFailure, cause_field


# Store final output path for meeting manager (legacy interface)
_final_output_path = None
_recording_duration = 0.0

# Capture always spills to durable ``{stem}.capture/`` track spools during
# recording. Stop finalizes via bounded ``finalize_capture`` (no whole-session
# RAM mix). Interrupted sessions recover via ``audio.capture_recovery``.


class AudioRecorder:
    """
    Audio recorder with durable capture spools and post-processing mix.

    Records mic and desktop simultaneously to segmented track spools,
    then finalizes after recording completes. This approach avoids
    real-time buffer synchronization issues and whole-session RAM buffers.
    """

    _hold = NOT_HELD
    end_reason = None
    _silent_output = SilentOutput()
    # Places audio, times the preroll and watches the callbacks.
    capture_clock = staticmethod(awake_seconds)

    def __init__(
        self,
        mic_device_id: int,
        loopback_device_id: int,
        output_path: str,
        sample_rate: int = DEFAULT_SAMPLE_RATE,
        channels: int = DEFAULT_CHANNELS,
        chunk_size: int = DEFAULT_CHUNK_SIZE,
        mic_volume: float = 1.0,
        desktop_volume: float = 1.0,
        preroll_seconds: float = None,  # None = use default, 0 = no preroll (for production with countdown)
        capture_mode: str = "mic-and-desktop",
        transcription_selection=None,
        audio_only: bool = False,
        hold: CaptureHold = NOT_HELD,
        chosen_devices=None,
    ):
        """
        Initialize the Windows audio recorder.

        Args:
            mic_device_id: PyAudio device index for microphone. Ignored (and not
                probed) when ``capture_mode`` is ``desktop-only``.
            loopback_device_id: PyAudio device index for desktop audio. Ignored
                (and not probed) when ``capture_mode`` is ``mic-only``. Desktop
                capture is disabled by capture mode, never by a sentinel device
                index — a requested desktop source must be a valid index.
            output_path: Path for output audio file
            sample_rate: Target output sample rate (default: 48000)
            channels: Target output channels (default: 2 for stereo)
            chunk_size: Audio buffer size in frames (default: 4096)
            mic_volume: Microphone volume multiplier (0.0-1.0)
            desktop_volume: Desktop audio volume multiplier (0.0-1.0)
            preroll_seconds: Seconds to discard at start for device warm-up
                            (None = default 1.5s, 0 = disabled for production)
            capture_mode: One of ``mic-and-desktop``, ``mic-only``,
                ``desktop-only``. Determines which sources are probed, opened,
                threaded, spooled, and finalized.
            chosen_devices: The names that the IDs had when they were chosen (``device_choice``).
        """
        _send_event_message("configuring_devices", "Configuring audio devices...")
        self.output_path = output_path
        self.target_sample_rate = sample_rate
        self.target_channels = channels  # Target output channels (always 2 for stereo)
        self.chunk_size = chunk_size
        self.mic_volume = mic_volume
        self.desktop_volume = desktop_volume
        self.capture_mode = capture_mode
        self.transcription_selection = transcription_selection
        self.audio_only = bool(audio_only)
        self._hold = hold
        self.include_mic, self.include_desktop = resolve_capture_mode(capture_mode)

        self.pa = pyaudio.PyAudio()
        loopback_info = None
        self.mic_sample_rate = None
        self.mic_channels = None
        self.mic_requested_higher_rate = False

        try:
            # Get device info and auto-detect channel counts
            device_count = self.pa.get_device_count()
            chosen_devices = chosen_devices or {}
            if self.include_mic:
                mic_device_id = self._find_device(mic_device_id, chosen_devices.get("mic"), loopback=False)
                if mic_device_id is None:
                    raise StartFailure("MIC_NOT_FOUND", "The chosen microphone was not found by its name")
                if mic_device_id < 0 or mic_device_id >= device_count:
                    raise StartFailure(
                        "MIC_NOT_FOUND", f"Microphone device ID {mic_device_id} is out of range (0-{device_count - 1})"
                    )
                mic_info = self.pa.get_device_info_by_index(mic_device_id)
                if mic_info.get('maxInputChannels', 0) <= 0:
                    raise StartFailure("MIC_NOT_FOUND", f"Microphone device {mic_device_id} has no input channels")
                default_rate = int(mic_info['defaultSampleRate'])
                if default_rate < 48000 and sample_rate == 48000:
                    print(f"Mic default rate is {default_rate} Hz, will attempt to use {sample_rate} Hz", file=sys.stderr)
                    self.mic_sample_rate = sample_rate
                    self.mic_requested_higher_rate = True
                else:
                    self.mic_sample_rate = default_rate
                self.mic_channels = int(mic_info['maxInputChannels'])

            if self.include_desktop:
                loopback_device_id = self._find_device(
                    loopback_device_id, chosen_devices.get("desktop"), loopback=True)
                if loopback_device_id is None:
                    raise StartFailure("DESKTOP_NOT_FOUND", "The chosen desktop audio source was not found by its name")
                if loopback_device_id < 0 or loopback_device_id >= device_count:
                    raise StartFailure(
                        "DESKTOP_NOT_FOUND", f"Loopback device ID {loopback_device_id} is out of range (0-{device_count - 1})"
                    )
                loopback_info = self.pa.get_device_info_by_index(loopback_device_id)
                if loopback_info.get('maxInputChannels', 0) <= 0:
                    raise StartFailure("DESKTOP_NOT_FOUND", f"Loopback device {loopback_device_id} has no input channels")
        except Exception:
            self.pa.terminate()
            self.pa = None
            raise
        self.mic_device_id = mic_device_id
        self.loopback_device_id = loopback_device_id

        if self.include_desktop and loopback_info is not None:
            # COMPATIBILITY FIX: Probe actual working sample rate instead of trusting default
            # This prevents distorted audio on Bluetooth headsets and other devices
            # where reported rate doesn't match actual operating rate
            print(f"", file=sys.stderr)
            print(f"Initializing loopback device...", file=sys.stderr)
            try:
                self.loopback_sample_rate, self.loopback_channels = self._probe_loopback_sample_rate(
                    loopback_device_id,
                    loopback_info
                )
            except RuntimeError as e:
                # If probing fails completely, fall back to default but warn user
                print(f"", file=sys.stderr)
                print(f"WARNING: Sample rate probing failed!", file=sys.stderr)
                print(f"WARNING: Using default rate - audio may be distorted", file=sys.stderr)
                print(f"WARNING: Error: {e}", file=sys.stderr)
                print(f"", file=sys.stderr)
                self.loopback_sample_rate = int(loopback_info['defaultSampleRate'])
                self.loopback_channels = int(loopback_info['maxInputChannels'])

            self.mixing_mode = True
        else:
            self.loopback_sample_rate = None
            self.loopback_channels = None
            self.mixing_mode = False

        print(f"Device configuration:", file=sys.stderr)
        if self.include_mic:
            print(f"  Mic: {self.mic_sample_rate} Hz, {self.mic_channels} channel(s)", file=sys.stderr)
        if self.mixing_mode:
            print(f"  Loopback: {self.loopback_sample_rate} Hz, {self.loopback_channels} channel(s)", file=sys.stderr)
        print(f"  Target output: {self.target_sample_rate} Hz, {self.target_channels} channel(s) (stereo)", file=sys.stderr)

        # Durable capture spools ({stem}.capture/) — no whole-session RAM buffers.
        self.is_recording = False
        self.lock = threading.Lock()

        self._capture_manifest = None
        self._mic_spool = None
        self._desktop_spool = None
        self._async_capture_error = None
        self._spool_error_lock = threading.Lock()
        self._mic_placement = None
        self._desktop_placement = None
        self._desktop_spool_accepted_any = False
        self._desktop_spool_warning = None
        self._desktop_stream_lost = False

        # Pre-roll: discard first N seconds for device warm-up
        # In production, the 3-second countdown handles warm-up, so preroll can be 0
        # NOTE: Preroll is time-based (checked in callbacks), not frame-count based
        self.preroll_seconds = DEFAULT_PREROLL_SECONDS if preroll_seconds is None else preroll_seconds

        self.mic_frame_count = 0
        self.desktop_frame_count = 0
        self.mic_total_bytes = 0

        # Time-based synchronization - SINGLE reference point set at recording start
        # Both streams use the same reference to ensure they stay in sync
        self.recording_start_time = None

        # Audio levels (0.0 to 1.0)
        self.mic_level = 0.0
        self.desktop_level = 0.0
        self._mute_controller = RecorderMuteController(
            include_mic=self.include_mic,
            include_desktop=self.include_desktop,
            mic_sample_rate=self.mic_sample_rate or self.target_sample_rate,
            desktop_sample_rate=self.loopback_sample_rate or self.target_sample_rate,
        )

        # Streams
        self.mic_stream = None
        self.desktop_stream = None
        self._silent_output = SilentOutput()

        # Callback watchdog to detect audio stream stalls
        self.last_mic_callback_time = None
        self.last_desktop_callback_time = None
        self.callback_watchdog = None
        self._watchdog_stop = threading.Event()
        self.mic_watchdog_warning_shown = False
        self.desktop_watchdog_warning_shown = False

        # Platform detection (already imported at module level)
        self.is_windows = platform.system() == 'Windows'

        # Store original chunk size before any modifications
        self.original_chunk_size = chunk_size

    def _find_device(self, device_id, chosen, *, loopback):
        """The ID that the chosen device has now, or None (``find_chosen_device``)."""
        return find_chosen_device(device_id, chosen, self._read_devices(loopback))

    def _read_devices(self, loopback):
        for index in range(self.pa.get_device_count()):
            try:
                info = self.pa.get_device_info_by_index(index)
                if info.get("maxInputChannels", 0) <= 0 or bool(info.get("isLoopbackDevice", False)) != loopback:
                    continue
                host_api = self.pa.get_host_api_info_by_index(info.get("hostApi", 0)).get("name")
                yield index, info.get("name", "Unknown"), host_api
            except Exception as error:  # The app's list leaves such a device out too.
                print(f"Warning: Could not read device {index}: {error}", file=sys.stderr)

    def _probe_loopback_sample_rate(self, device_id, device_info):
        """
        Probe loopback device to find actual working sample rate.

        COMPATIBILITY FIX: Bluetooth headsets and some other devices may report
        a default sample rate that doesn't match their actual operating rate.
        This causes severe pitch distortion (slow, bassy "monster movie" sound).

        This method tries common sample rates in priority order to find one that works:
        1. Reported default rate
        2. Common high-quality rates (48000, 44100)
        3. Common Bluetooth headset rates (32000, 16000, 8000)

        Args:
            device_id: PyAudio device index
            device_info: Device info dict from PyAudio

        Returns:
            (working_rate, channels) tuple

        Raises:
            RuntimeError: If no working sample rate is found
        """
        default_rate = int(device_info['defaultSampleRate'])
        channels = int(device_info['maxInputChannels'])

        # Priority order: default first, then common rates from constants
        rates_to_try = [default_rate]
        for rate in COMMON_SAMPLE_RATES:
            if rate != default_rate and rate not in rates_to_try:
                rates_to_try.append(rate)

        print(f"Probing loopback device sample rates...", file=sys.stderr)
        print(f"  Device: {device_info.get('name', 'Unknown')}", file=sys.stderr)
        if channels > 2:
            print(f"  Device has {channels} channels (surround sound), will downmix to stereo after recording", file=sys.stderr)
        print(f"  Trying rates: {rates_to_try}", file=sys.stderr)

        for rate in rates_to_try:
            test_stream = None
            try:
                # Attempt to open stream with this rate
                print(f"  Testing {rate} Hz...", end=' ', file=sys.stderr)
                test_stream = self.pa.open(
                    format=pyaudio.paInt16,
                    channels=channels,
                    rate=rate,
                    input=True,
                    input_device_index=device_id,
                    frames_per_buffer=1024
                )

                # If successful, close and return this rate
                print(f"Success!", file=sys.stderr)
                print(f"  Loopback device will use {rate} Hz, {channels} channel(s)", file=sys.stderr)
                return (rate, channels)

            except Exception as e:
                print(f"Failed: {str(e)[:50]}", file=sys.stderr)
                continue
            finally:
                # Always close the stream if it was opened (prevents resource leak)
                if test_stream is not None:
                    try:
                        test_stream.close()
                    except Exception:
                        pass  # Ignore errors during cleanup

        # All rates failed
        raise RuntimeError(
            f"Could not find working sample rate for loopback device {device_id}.\n"
            f"Tried rates: {rates_to_try}\n"
            f"Device: {device_info.get('name', 'Unknown')}\n\n"
            f"Suggestions:\n"
            f"  1. Try selecting a different desktop audio device\n"
            f"  2. Check that the device is not in use by another application\n"
            f"  3. If using Bluetooth, ensure headset is in stereo mode (not headset/hands-free mode)\n"
            f"  4. Restart the audio device or reconnect Bluetooth"
        )

    def _get_mute_controller(self) -> RecorderMuteController:
        controller = getattr(self, "_mute_controller", None)
        if controller is None:
            fallback_rate = int(getattr(self, "target_sample_rate", DEFAULT_SAMPLE_RATE) or DEFAULT_SAMPLE_RATE)
            controller = RecorderMuteController(
                include_mic=bool(getattr(self, "include_mic", True)),
                include_desktop=bool(getattr(self, "include_desktop", True)),
                mic_sample_rate=int(getattr(self, "mic_sample_rate", None) or fallback_rate),
                desktop_sample_rate=int(getattr(self, "loopback_sample_rate", None) or fallback_rate),
            )
            self._mute_controller = controller
        return controller

    def set_source_muted(self, source: str, muted: bool) -> bool:
        """Toggle live mute for an active capture source without closing WASAPI streams."""
        if source == "desktop" and self._desktop_spool_warning:
            return False
        state = self._get_mute_controller().set_source_muted(source, muted)
        if state is None:
            return False
        if state["muted"]:
            if source == "mic":
                self.mic_level = 0.0
            elif source == "desktop":
                self.desktop_level = 0.0
        label = "Microphone" if source == "mic" else "Desktop audio"
        action = "muted" if state["muted"] else "unmuted"
        _send_event_message(
            "source_mute_changed",
            f"{label} {action}.",
            source=state["source"],
            muted=state["muted"],
            micMuted=state["micMuted"],
            desktopMuted=state["desktopMuted"],
        )
        return True

    def get_last_arrivals(self):
        """For each source that is recorded: when its last block came, and how long a block is."""
        return (
            (self.last_mic_callback_time, self.chunk_size / self.mic_sample_rate) if self.include_mic else None,
            (self.last_desktop_callback_time, self.chunk_size / self.loopback_sample_rate)
            if self.include_desktop and self.loopback_sample_rate else None,
        )

    def _mic_callback(self, in_data, frame_count, time_info, status):
        """Callback for microphone."""
        held = self._hold.held
        current_time = self.capture_clock()
        self.last_mic_callback_time = current_time

        if status:
            print(f"Mic status: {status}", file=sys.stderr)

        if self.is_recording:
            self.mic_frame_count += 1

            # DEBUG: Track first callback time
            if self.mic_first_callback_time is None:
                self.mic_first_callback_time = current_time
                print(f"DEBUG MIC: First callback at {current_time - self.recording_start_time:.4f}s after recording start", file=sys.stderr)

            # TIME-BASED SYNCHRONIZATION: Use shared reference set at recording start
            # Both streams use the same recording_start_time (set in start_recording)
            # This ensures they skip the same wall-clock period and stay in sync
            elapsed = current_time - self.recording_start_time

            # Gate PCM before level computation and spool write (zero-leak mute)
            mic_gate = self._get_mute_controller().mic
            gated_data = mic_gate.process_int16_bytes(
                in_data, self.mic_channels or 1
            )

            # Calculate level for visualization (subsampled for performance)
            if mic_gate.is_muted():
                self.mic_level = 0.0
            else:
                try:
                    data = np.frombuffer(gated_data, dtype=np.int16)
                    peak = np.abs(data[::LEVEL_SUBSAMPLE_FACTOR]).max() if len(data) > 0 else 0
                    self.mic_level = 0.0 if mic_gate.is_muted() else float(peak) / 32768.0
                except Exception:
                    self.mic_level = 0.0

            if elapsed >= self.preroll_seconds and not held:
                if self._mic_spool is None:
                    self._note_async_capture_error(
                        "Capture spool was not ready when microphone audio arrived."
                    )
                    return (in_data, pyaudio.paComplete)
                if self.mic_first_capture_time is None:
                    self.mic_first_capture_time = current_time
                if not self._mic_placement.add(gated_data, current_time, self._timeline_start()):
                    return (in_data, pyaudio.paComplete)

        return (in_data, pyaudio.paContinue)

    def _desktop_callback(self, in_data, frame_count, time_info, status):
        """Callback for desktop audio."""
        held = self._hold.held
        current_time = self.capture_clock()
        self.last_desktop_callback_time = current_time

        if status:
            print(f"Desktop status: {status}", file=sys.stderr)

        if self.is_recording:
            self.desktop_frame_count += 1

            # DEBUG: Track first callback time
            if self.desktop_first_callback_time is None:
                self.desktop_first_callback_time = current_time
                print(f"DEBUG DESKTOP: First callback at {current_time - self.recording_start_time:.4f}s after recording start", file=sys.stderr)

            # TIME-BASED SYNCHRONIZATION: Use shared reference set at recording start
            # Both streams use the same recording_start_time (set in start_recording)
            # This ensures they skip the same wall-clock period and stay in sync
            elapsed = current_time - self.recording_start_time

            # Gate PCM before level computation and spool write (zero-leak mute)
            desktop_gate = self._get_mute_controller().desktop
            gated_data = desktop_gate.process_int16_bytes(
                in_data, self.loopback_channels or 2
            )

            # Calculate level for visualization (subsampled for performance)
            if desktop_gate.is_muted():
                self.desktop_level = 0.0
            else:
                try:
                    data = np.frombuffer(gated_data, dtype=np.int16)
                    peak = np.abs(data[::LEVEL_SUBSAMPLE_FACTOR]).max() if len(data) > 0 else 0
                    self.desktop_level = 0.0 if desktop_gate.is_muted() else float(peak) / 32768.0
                except Exception:
                    self.desktop_level = 0.0

            if elapsed >= self.preroll_seconds and not held:
                # DEBUG: Track first capture time
                if self.desktop_first_capture_time is None:
                    self.desktop_first_capture_time = current_time

                if self._desktop_spool_warning:
                    # Already degraded to mic-only; ignore further desktop PCM.
                    return (in_data, pyaudio.paContinue)
                if self._desktop_spool is None:
                    self._note_desktop_spool_failure(
                        "Capture spool was not ready when desktop audio arrived."
                    )
                    return (in_data, pyaudio.paContinue)
                # A muted sound is a sound: ask what the device delivered.
                silent = self._silent_output.started and is_silence(in_data)
                place = self._desktop_placement.add_silence if silent else self._desktop_placement.add
                place(gated_data, current_time, self._timeline_start())

        return (in_data, pyaudio.paContinue)

    def _note_async_capture_error(self, message: str) -> None:
        with self._spool_error_lock:
            if self._async_capture_error is None:
                self._async_capture_error = message
        self.is_recording = False

    def _note_desktop_spool_failure(self, message: str) -> None:
        """Degrade to mic-only without stopping the meeting (desktop may fail mid-capture).

        Desktop-only has no microphone to degrade onto, so that recording ends and is saved.
        """
        if self._desktop_spool_warning:
            return
        self._desktop_spool_warning = message
        if not self.include_mic:
            end_without_source(self, message, _send_error_message)
            self.is_recording = False
            return
        print(f"WARNING: {message}", file=sys.stderr)
        try:
            _send_warning_message(
                "DESKTOP_SPOOL_FAILED",
                message,
                help=(
                    "The meeting continues with microphone audio. "
                    "Desktop/system audio may be missing."
                ),
            )
        except Exception:
            pass

    def check_desktop_stream(self) -> None:
        """Tell the user when the system closed the desktop stream. Without a microphone, end the recording.

        No callbacks alone mean nothing: without the silent output none arrive while nothing plays.
        """
        if self._desktop_stream_lost or not self.is_recording or self.desktop_stream is None:
            return
        try:
            active = self.desktop_stream.is_active()
        except Exception:
            return
        if active:
            return
        self._desktop_stream_lost = True
        message = "The desktop audio device is no longer available."
        if not self.include_mic:
            self._note_desktop_spool_failure(message)
        elif not self._desktop_spool_warning:
            # The writer is fine, so the track is kept. The loss is told, the stall that follows is not.
            self.desktop_level = 0.0
            self.desktop_watchdog_warning_shown = True
            _send_warning_message(
                "DESKTOP_AUDIO_FAILED",
                f"{message} Desktop audio recorded before this point is kept.",
                help="The recording continues with the microphone.",
            )

    def get_async_capture_error(self):
        with self._spool_error_lock:
            return self._async_capture_error

    def _timeline_start(self) -> float:
        """Both tracks start here: at the opening of a held capture, or after the preroll."""
        return self.recording_start_time + self.preroll_seconds

    def _write_mic(self, pcm: bytes, frame_position: int) -> bool:
        if not self._mic_spool.append(pcm, frame_position=frame_position):
            self._note_async_capture_error(
                "Audio capture writer stalled; recording was stopped to preserve committed audio."
            )
            return False
        with self.lock:
            self.mic_total_bytes += len(pcm)
        return True

    def _write_desktop(self, pcm: bytes, frame_position: int) -> bool:
        """Desktop spool failures degrade to mic-only; they must not stop the whole recording."""
        if not self._desktop_spool.append(pcm, frame_position=frame_position):
            self._note_desktop_spool_failure(
                "Desktop audio capture writer stalled"
                + ("; continuing with microphone only." if self.include_mic else ".")
            )
            return False
        self._desktop_spool_accepted_any = True
        return True

    def _settle_placements(self, now: Optional[float] = None) -> None:
        """Write the blocks that still wait for the one after them."""
        for placement in (self._mic_placement, self._desktop_placement):
            if placement is not None:
                placement.settle(now)

    def _close_streams(self):
        """Stop and close any partially opened PyAudio streams."""
        if self.mic_stream is not None:
            try:
                if self.mic_stream.is_active():
                    self.mic_stream.stop_stream()
            except Exception:
                pass
            try:
                self.mic_stream.close()
            except Exception:
                pass
            self.mic_stream = None

        if self.desktop_stream is not None:
            try:
                if self.desktop_stream.is_active():
                    self.desktop_stream.stop_stream()
            except Exception:
                pass
            try:
                self.desktop_stream.close()
            except Exception:
                pass
            self.desktop_stream = None

    def _open_capture_spools(self) -> None:
        started_ns = time.time_ns()
        started_iso = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"
        self._capture_manifest = CaptureManifestCoordinator.create(
            self.output_path,
            started_at_ns=started_ns,
            started_at_iso=started_iso,
            transcription_selection=getattr(self, "transcription_selection", None),
            audio_only=getattr(self, "audio_only", False) is True,
        )
        install_live_mix(self)
        self._capture_manifest.set_processing_profile("windows-v1")
        self._capture_manifest.set_mix_params(
            mic_volume=float(getattr(self, "mic_volume", 1.0)),
            desktop_volume=float(getattr(self, "desktop_volume", 1.0)),
            mic_boost=MIC_BOOST_LINEAR,
        )
        if self.include_mic:
            self._capture_manifest.add_track(
                "mic", sample_rate=self.mic_sample_rate, channels=self.mic_channels, dtype="<i2"
            )
            self._mic_spool = TrackSpool(
                self._capture_manifest, self._capture_manifest.session_dir, "mic",
                sample_rate=self.mic_sample_rate, channels=self.mic_channels, dtype="<i2",
                max_silence_gap_s=None, clock=awake_seconds,  # Sleep is not a disk that stands still.
            )
            self._mic_placement = TrackPlacement(self.mic_sample_rate, self.mic_channels, self._write_mic)
        if self.include_desktop:
            self._capture_manifest.add_track(
                "desktop",
                sample_rate=self.loopback_sample_rate,
                channels=self.loopback_channels,
                dtype="<i2",
            )
            self._desktop_spool = TrackSpool(
                self._capture_manifest,
                self._capture_manifest.session_dir,
                "desktop",
                sample_rate=self.loopback_sample_rate,
                channels=self.loopback_channels,
                dtype="<i2",
                max_silence_gap_s=None, clock=awake_seconds,  # Sleep is not a disk that stands still.
            )
            self._desktop_placement = LoopbackPlacement(
                self.loopback_sample_rate, self.loopback_channels, self._write_desktop)
        self._capture_manifest.set_primary_track("mic" if self.include_mic else "desktop")

    def _mic_heard_since(self) -> Optional[float]:
        """When the microphone was last known to work. One that never delivers counts from the opening."""
        if not self.include_mic or self._hold.held:
            return None
        return max(self.recording_start_time, self.last_mic_callback_time or self.recording_start_time)

    def _live_alignment_frames(self) -> None:
        """Both tracks are placed on one timeline as they are written."""
        return None

    def _close_capture_spools_for_mix(self) -> None:
        """Close/commit spools and prepare the manifest for bounded finalization."""
        self._settle_placements()

        mic_result = None
        desk_result = None
        desktop_kept_apart = False
        mic_spool = self._mic_spool
        desk_spool = self._desktop_spool
        self._mic_spool = None
        self._desktop_spool = None
        include_desktop = False

        try:
            if mic_spool is not None:
                mic_result = mic_spool.close()
            if desk_spool is not None:
                # It ends at its last real frame. The mixer fills the rest.
                desk_result = desk_spool.close()
        except Exception:
            for leftover in (mic_spool, desk_spool):
                if leftover is None:
                    continue
                try:
                    leftover.close()
                except Exception:
                    pass
            raise

        if mic_result is not None and mic_result.fail_reason:
            raise RuntimeError(
                f"Microphone capture spool failed: {mic_result.fail_reason}"
            )

        if desk_result is not None and desk_result.fail_reason:
            desktop_kept_apart = self.include_mic
            warning = (
                f"Desktop capture spool failed; continuing with microphone only. "
                f"({desk_result.fail_reason})"
                if self.include_mic else
                f"Desktop capture spool failed. The end of the recording may be missing. "
                f"({desk_result.fail_reason})"
            )
            if not self._desktop_spool_warning:
                self._desktop_spool_warning = warning
                print(f"WARNING: {warning}", file=sys.stderr)
                try:
                    _send_warning_message(
                        "DESKTOP_SPOOL_FAILED",
                        warning,
                        help=(
                            "The meeting audio was saved from the microphone. "
                            "Desktop/system audio may be missing."
                            if self.include_mic else
                            "The desktop audio written before that is saved."
                        ),
                    )
                except Exception:
                    pass
        # Without a microphone, what was written before a failure is all there is to save.
        if desk_result is not None and not (self.include_mic and self._desktop_spool_warning):
            include_desktop = bool(
                self._desktop_spool_accepted_any
                and desk_result.committed_frames > 0
            )

        if mic_result is not None:
            self.mic_total_bytes = (
                mic_result.committed_frames * self.mic_channels * 2
            )

        if not self.include_mic:
            if not include_desktop:
                raise RuntimeError(DESKTOP_ONLY_NO_AUDIO_MESSAGE)
            include_desktop = False

        if self._capture_manifest is not None:
            try:
                if desktop_kept_apart:
                    self._capture_manifest.write_mix_settings(keepDesktopTrack=True)
                self._capture_manifest.set_include_desktop(include_desktop)
                self._capture_manifest.set_primary_track(
                    "mic" if self.include_mic else "desktop"
                )
                self._capture_manifest.set_state("finalizing")
            except Exception as exc:
                # Never silently finalize mic-only after a failed includeDesktop write
                # when desktop audio was expected — fail stop so capture stays recoverable.
                # Desktop-primary has no microphone to degrade onto at all, so an
                # unverified manifest must fail stop there too.
                if include_desktop or not self.include_mic:
                    raise RuntimeError(
                        f"Failed to persist capture mix settings before finalization: {exc}"
                    ) from exc
                try:
                    _send_warning_message(
                        "DESKTOP_MANIFEST_UPDATE_FAILED",
                        f"Could not update capture manifest for desktop mix ({exc}); "
                        "continuing with microphone only.",
                        help="The meeting audio was saved from the microphone. Desktop/system audio may be missing.",
                    )
                except Exception:
                    pass
                try:
                    if desktop_kept_apart:
                        self._capture_manifest.write_mix_settings(keepDesktopTrack=True)
                    self._capture_manifest.set_include_desktop(False)
                    self._capture_manifest.set_state("finalizing")
                except Exception as retry_exc:
                    raise RuntimeError(
                        f"Failed to update capture manifest before finalization: {retry_exc}"
                    ) from retry_exc

    def _finalize_from_capture_spools(self) -> None:
        """Run bounded multi-pass finalization for the spool path."""
        global _final_output_path, _recording_duration
        if self._capture_manifest is None:
            raise RuntimeError("Capture manifest missing for spool finalization")

        def _progress(stage: str, message: str) -> None:
            try:
                _send_event_message(stage, message)
            except Exception:
                pass

        manifest_path = self._capture_manifest.session_dir / MANIFEST_FILENAME
        try:
            result = finalize_capture(
                manifest_path,
                self.output_path,
                ffmpeg_path=os.environ.get("AVANEVIS_FFMPEG") or "ffmpeg",
                progress_callback=_progress,
                coordinator=self._capture_manifest,
                before_cleanup=recorder_handoff_hook(self),
            )
        except FinalizationError as exc:
            if exc.recoverable_path:
                _final_output_path = exc.recoverable_path
                self.output_path = exc.recoverable_path
            raise

        self.output_path = result.final_path
        _final_output_path = result.final_path
        _recording_duration = float(result.duration)
        print(f"Audio saved!", file=sys.stderr)
        print(f"  File: {Path(result.final_path).name}", file=sys.stderr)
        print(f"  Duration: {result.duration:.2f} seconds", file=sys.stderr)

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
                spool.close(discard=True)
            except Exception:
                pass
        self._mic_spool = None
        self._desktop_spool = None

    def _end_watchdog(self) -> None:
        """Wake the watchdog out of its wait, so nobody waits for its next check."""
        self._watchdog_stop.set()
        if self.callback_watchdog and self.callback_watchdog.is_alive():
            self.callback_watchdog.join(timeout=1.0)

    def cancel_recording(self) -> None:
        """Stop capture, skip Stage A, tombstone-discard spools (no meeting audio)."""
        print("Cancelling recording (discard)...", file=sys.stderr)
        self.is_recording = False
        self._end_watchdog()
        self._close_streams()
        self._close_spool_handles_for_discard()
        mark_capture_discarded_and_cleanup(self._capture_manifest)
        self._capture_manifest = None
        print("Recording cancelled; capture discarded.", file=sys.stderr)

    def _abort_start_recording(self):
        """Reset recording state and close any streams opened during a failed start."""
        self.is_recording = False
        self._end_watchdog()
        # Stop streams before releasing writers so callbacks cannot race discard.
        self._close_streams()
        self._release_and_discard_startup_capture()

    def start_recording(self):
        """Start recording from both sources."""
        print("Starting recording...", file=sys.stderr)

        # Reset counters
        self.mic_frame_count = 0
        self.desktop_frame_count = 0
        self.mic_total_bytes = 0
        self.is_recording = True
        self.mic_watchdog_warning_shown = False
        self.desktop_watchdog_warning_shown = False
        self.last_mic_callback_time = None
        self.last_desktop_callback_time = None
        self._async_capture_error = None
        self._mic_placement = None
        self._desktop_placement = None
        self._desktop_spool_accepted_any = False
        self._desktop_spool_warning = None
        self._desktop_stream_lost = False
        self.end_reason = None
        self._get_mute_controller().reset()

        # Increase chunk size on Windows for better resilience to backgrounding
        # Larger buffers = more tolerance for process scheduling delays
        if self.is_windows:
            self.chunk_size = self.original_chunk_size * WINDOWS_CHUNK_MULTIPLIER
            print(f"Windows: Using {self.chunk_size} frame buffer for background resilience", file=sys.stderr)
            if self.preroll_seconds > 0:
                print(f"  Preroll: {self.preroll_seconds}s (time-based)", file=sys.stderr)
            else:
                print(f"  Preroll disabled (production mode)", file=sys.stderr)

        # Set recording start time BEFORE starting streams
        # This is the single reference point for both streams' preroll timing
        # Setting it here (not in callbacks) ensures both streams use the SAME reference
        self.recording_start_time = self.capture_clock()

        # DEBUG: Track first capture times to verify synchronization
        self.mic_first_capture_time = None
        self.desktop_first_capture_time = None
        self.mic_first_callback_time = None
        self.desktop_first_callback_time = None

        # NOTE: Thread priority boost removed - it only affects main thread, not audio callbacks
        # PyAudio's internal callback threads cannot be easily accessed from Python

        # Open streams with start=False so sample-rate fallback can settle before
        # capture spools/manifests are created with the final rates.
        if self.include_mic:
            try:
                self.mic_stream = self.pa.open(
                    format=pyaudio.paInt16,
                    channels=self.mic_channels,
                    rate=self.mic_sample_rate,
                    input=True,
                    input_device_index=self.mic_device_id,
                    frames_per_buffer=self.chunk_size,
                    stream_callback=self._mic_callback,
                    start=False,
                )
                print(f"✓ Microphone stream opened at {self.mic_sample_rate} Hz", file=sys.stderr)
                _send_event_message("mic_stream_opened", "Microphone stream opened")
            except Exception as e:
                if self.mic_requested_higher_rate:
                    print(f"  Warning: {self.mic_sample_rate} Hz not supported, trying device default...", file=sys.stderr)
                    mic_info = self.pa.get_device_info_by_index(self.mic_device_id)
                    self.mic_sample_rate = int(mic_info['defaultSampleRate'])
                    try:
                        self.mic_stream = self.pa.open(
                            format=pyaudio.paInt16, channels=self.mic_channels,
                            rate=self.mic_sample_rate, input=True,
                            input_device_index=self.mic_device_id,
                            frames_per_buffer=self.chunk_size,
                            stream_callback=self._mic_callback, start=False,
                        )
                        print(f"✓ Microphone stream opened at {self.mic_sample_rate} Hz (fallback)", file=sys.stderr)
                        _send_event_message("mic_stream_opened", "Microphone stream opened")
                    except Exception as e2:
                        self._abort_start_recording()
                        raise StartFailure("MIC_START_FAILED", f"Failed to open microphone stream: {e2}")
                else:
                    self._abort_start_recording()
                    raise StartFailure("MIC_START_FAILED", f"Failed to open microphone stream (device {self.mic_device_id}): {e}")

        if self.include_desktop:
            # Open desktop stream with error handling
            try:
                self.desktop_stream = self.pa.open(
                    format=pyaudio.paInt16,
                    channels=self.loopback_channels,  # Use detected channel count
                    rate=self.loopback_sample_rate,
                    input=True,
                    input_device_index=self.loopback_device_id,
                    frames_per_buffer=self.chunk_size,
                    stream_callback=self._desktop_callback,
                    start=False,
                )
                print(f"✓ Desktop audio stream opened successfully", file=sys.stderr)
                _send_event_message("desktop_stream_opened", "Desktop audio stream opened")
            except Exception as e:
                self._abort_start_recording()
                raise StartFailure("DESKTOP_START_FAILED", f"Failed to open desktop audio stream (device {self.loopback_device_id}): {e}")

        # Open durable spools AFTER rates settle and BEFORE streams start so the
        # first callbacks cannot miss the capture writers.
        self._get_mute_controller().configure_sample_rates(
            mic_sample_rate=self.mic_sample_rate,
            desktop_sample_rate=self.loopback_sample_rate,
        )
        try:
            self._open_capture_spools()
        except Exception as spool_err:
            self._abort_start_recording()
            raise StartFailure("CAPTURE_SPOOL_OPEN_FAILED", f"Failed to open capture spools: {spool_err}") from spool_err

        # Start streams
        try:
            if self.mic_stream:
                self.mic_stream.start_stream()
            if self.desktop_stream:
                self.desktop_stream.start_stream()
        except Exception as e:
            self._abort_start_recording()
            raise RuntimeError(f"Failed to start audio streams: {e}")

        # Start watchdog thread to detect callback stalls
        def watchdog():
            """Monitor audio callback health and warn if stalled."""
            while self.is_recording and not self._watchdog_stop.wait(WATCHDOG_CHECK_INTERVAL):
                if self.is_recording:
                    now = self.capture_clock()
                    self._settle_placements(now)
                    stall_state = evaluate_callback_stalls(
                        now=now,
                        threshold_seconds=WATCHDOG_STALL_THRESHOLD,
                        mixing_mode=self.mixing_mode,
                        last_mic_callback_time=self._mic_heard_since(),
                        last_desktop_callback_time=self.last_desktop_callback_time,
                        mic_warning_shown=self.mic_watchdog_warning_shown,
                        desktop_warning_shown=self.desktop_watchdog_warning_shown,
                    )

                    if stall_state['warn_mic']:
                        elapsed = stall_state['mic_elapsed']
                        print(f"", file=sys.stderr)
                        print(f"=" * 70, file=sys.stderr)
                        print(f"ERROR: Microphone callback stalled!", file=sys.stderr)
                        print(f"  No microphone callback received for {elapsed:.1f} seconds", file=sys.stderr)
                        print(f"  This may indicate the process was suspended by Windows", file=sys.stderr)
                        print(f"  when the app was sent to the background.", file=sys.stderr)
                        print(f"", file=sys.stderr)
                        print(f"  Microphone audio may be incomplete.", file=sys.stderr)
                        print(f"=" * 70, file=sys.stderr)
                        print(f"", file=sys.stderr)
                        _send_warning_message(
                            "MIC_CALLBACK_STALLED",
                            f"No microphone callback received for {elapsed:.1f} seconds. Microphone audio may be incomplete.",
                            help="Keep the app in the foreground and confirm the selected microphone is still active.",
                        )
                        self.mic_watchdog_warning_shown = True

                    if stall_state['warn_desktop']:
                        elapsed = stall_state['desktop_elapsed']
                        print(f"", file=sys.stderr)
                        print(f"=" * 70, file=sys.stderr)
                        print(f"ERROR: Desktop audio callback stalled!", file=sys.stderr)
                        print(f"  No desktop callback received for {elapsed:.1f} seconds", file=sys.stderr)
                        print(f"  This may indicate the process was suspended by Windows", file=sys.stderr)
                        print(f"  when the app was sent to the background.", file=sys.stderr)
                        print(f"", file=sys.stderr)
                        print(f"  Desktop audio may be incomplete.", file=sys.stderr)
                        print(f"=" * 70, file=sys.stderr)
                        print(f"", file=sys.stderr)
                        _send_warning_message(
                            "DESKTOP_CALLBACK_STALLED",
                            f"No desktop callback received for {elapsed:.1f} seconds. Desktop audio may be incomplete.",
                            help="Keep the app in the foreground and confirm system audio is still playing to the selected desktop device.",
                        )
                        self.desktop_watchdog_warning_shown = True

        self._watchdog_stop.clear()
        self.callback_watchdog = threading.Thread(target=watchdog, daemon=True)
        self.callback_watchdog.start()

        _send_event_message(
            "recording_started", "Recording started!",
            bytesPerSecond=track_bytes_per_second(self._capture_manifest))
        self._hold.recorder_ready(self, _send_event_message)
        print("Recording started!", file=sys.stderr)
        # Last, because a sleeping device can take its time and nothing depends on it.
        if self.include_desktop:
            self._silent_output.start(
                self.pa, self.loopback_device_id, self.loopback_sample_rate, self.chunk_size)

    def stop_recording(self):
        """Stop recording and mix the audio."""
        print("Stopping recording...", file=sys.stderr)
        self.is_recording = False

        self._end_watchdog()

        # Stop streams
        self._close_streams()

        print(f"Streams stopped", file=sys.stderr)
        try:
            self._close_capture_spools_for_mix()
        except Exception as spool_err:
            self._note_async_capture_error(f"Failed to close capture spools: {spool_err}")
            # Still release handles; caller / CLI treats async error as failure.
            self._release_capture_spools()
            raise
        print(f"  Mic spool bytes: {self.mic_total_bytes}", file=sys.stderr)
        include = False
        if self._capture_manifest is not None:
            include = bool(self._capture_manifest.to_dict().get("includeDesktop"))
        if self.include_mic:
            print(f"  Desktop spool included: {include}", file=sys.stderr)
        else:
            # Desktop-primary: `includeDesktop` is a secondary-mix flag and is
            # intentionally false; the desktop track is the output itself.
            print("  Desktop-primary track committed for bounded finalization", file=sys.stderr)

        # Async spool failures discovered at close must not continue into mix/success.
        async_err = self.get_async_capture_error()
        if async_err:
            raise RuntimeError(async_err)

        print_timing_report(self)

        # Finalize with detailed error handling
        try:
            self._finalize_from_capture_spools()
        except Exception as e:
            print(f"ERROR in audio processing: {e}", file=sys.stderr)
            import traceback
            traceback.print_exc(file=sys.stderr)
            # Re-raise so caller knows it failed
            raise

        # Manifest lock released after successful finalize cleanup; best-effort
        # close if finalize left the coordinator open after a partial failure.
        self._release_capture_spools()

        print("Recording stopped!", file=sys.stderr)

    def cleanup(self):
        """Clean up resources."""
        self.is_recording = False
        self._end_watchdog()
        self._close_streams()
        # Safety net when stop_recording did not run (should be rare after CLI fix).
        if self._mic_spool is not None or self._desktop_spool is not None or self._capture_manifest is not None:
            self._release_capture_spools()
        # Only here, where the recording is saved and reported and a driver that hangs costs nothing.
        self._silent_output.close()
        if self.pa:
            self.pa.terminate()
            self.pa = None


# CLI interface
def main():
    """
    CLI for the audio recorder.
    """
    import argparse
    import time
    import signal

    _recorder_stdout.survive_app_exit()
    parser = argparse.ArgumentParser(description="Audio Recorder CLI")
    parser.add_argument("--mic", type=int, required=True, help="Microphone device ID")
    parser.add_argument("--loopback", type=int, required=True, help="Loopback device ID")
    add_chosen_devices_argument(parser)
    add_capture_arguments(parser)
    
    args = parser.parse_args()
    log_recorder_ffmpeg_path()
    hold = CaptureHold(args.hold_capture)

    # Ensure output directory exists
    output_path = Path(args.output)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    recorder = None

    # Start a thread to listen for stop/cancel/mute commands from stdin (for Electron)
    from .capture_discard import cancel_failure_message
    from .recorder_stdin import (
        RECORDER_STDIN_CANCEL,
        resolve_post_exception_capture_action,
    )

    stop_event = threading.Event()
    stdin_command = {"cmd": "stop"}
    recording_cancelled = False

    def signal_handler(sig, frame):
        """Ctrl+C asks for a stop. It runs in the middle of the main thread, maybe of a stop or a discard."""
        if stop_event.is_set():
            return  # The first command wins.
        # Not hold.end_command(): the main thread can have its lock.
        if hold.held:
            stdin_command["cmd"] = RECORDER_STDIN_CANCEL
        stop_event.set()

    signal.signal(signal.SIGINT, signal_handler)
    # signal.signal(signal.SIGTERM, signal_handler) # SIGTERM not supported gracefully on Windows

    def input_listener():
        try:
            read_stdin_commands(
                lambda: recorder, stdin_command, stop_event, hold, send_json=lambda message: _send_json_message(message))
        except Exception:
            stdin_command["cmd"] = hold.end_command("stop")
            stop_event.set()

    input_thread = threading.Thread(target=input_listener, daemon=True)
    input_thread.start()

    try:
        recorder = AudioRecorder(
            mic_device_id=args.mic,
            loopback_device_id=args.loopback,
            output_path=str(output_path),
            sample_rate=48000,
            preroll_seconds=0,  # Production mode: no preroll, countdown in Electron app handles device warm-up
            capture_mode=args.capture_mode,
            transcription_selection=parse_transcription_selection_argument(args.transcription_selection),
            audio_only=args.audio_only,
            hold=hold,
            chosen_devices=args.chosen_devices,
        )
        recorder.start_recording()
        
        if args.duration > 0:
            # Record for fixed duration (interruptible on async spool / stop)
            for i in range(args.duration):
                if not recorder.is_recording or stop_event.is_set() or recorder.get_async_capture_error():
                    break
                recorder.check_desktop_stream()
                time.sleep(1)
            if stdin_command["cmd"] == RECORDER_STDIN_CANCEL:
                recorder.cancel_recording()
                recording_cancelled = True
            else:
                recorder.stop_recording()
                async_err = recorder.get_async_capture_error()
                if async_err:
                    raise RuntimeError(async_err)
        else:
            # Record until interrupted
            print("Recording... Send 'stop' or 'cancel' to stdin or Press Ctrl+C to stop", file=sys.stderr)
            
            # Main loop - print audio levels for visualization
            # PERFORMANCE: Reduced from 20 FPS to 5 FPS to minimize CPU/IPC overhead
            # Visualization still looks smooth, but uses 75% less resources
            arrivals = ArrivalWatch()
            while not stop_event.is_set():
                recorder.check_desktop_stream()
                async_err = recorder.get_async_capture_error()
                if async_err or not recorder.is_recording:
                    break
                # Print levels as JSON to stdout (buffered)
                # Electron will parse this
                mute_ctrl = recorder._get_mute_controller()
                mic_lvl = 0.0 if mute_ctrl.mic.is_muted() else recorder.mic_level
                desktop_lvl = 0.0 if mute_ctrl.desktop.is_muted() else recorder.desktop_level
                levels = {
                    "type": "levels",
                    "mic": round(mic_lvl, 3),
                    "desktop": round(desktop_lvl, 3)
                }
                _send_json_message(arrivals.complete(levels, recorder))
                time.sleep(0.2) # 5 FPS updates (was 0.05 = 20 FPS)
            
            if stdin_command["cmd"] == RECORDER_STDIN_CANCEL:
                print("\nCancelling recording...", file=sys.stderr)
                recorder.cancel_recording()
                recording_cancelled = True
            else:
                print("\nStopping recording...", file=sys.stderr)
                # Always close/commit spools before emitting structured failure.
                recorder.stop_recording()
                async_err = recorder.get_async_capture_error()
                if async_err:
                    raise RuntimeError(async_err)

    except Exception as e:
        global _final_output_path
        message = f"Recorder failed: {e}"
        print(f"Error: {e}", file=sys.stderr)
        import traceback
        traceback.print_exc(file=sys.stderr)

        # Cancel intent must never fall through to stop/finalize (would resurrect
        # audio the user asked to discard). Mirror macOS dispatch.
        if recorder is not None:
            cancel_requested = stdin_command.get("cmd") == RECORDER_STDIN_CANCEL
            action = resolve_post_exception_capture_action(
                cancel_requested=cancel_requested,
                recording_cancelled=recording_cancelled,
            )
            if action == "cancel":
                try:
                    recorder.cancel_recording()
                    recording_cancelled = True
                except Exception as cancel_err:
                    print(f"Cancel after failure also failed: {cancel_err}", file=sys.stderr)
                    cancel_message = cancel_failure_message(e, cancel_err)
                    _send_error_message("RECORDING_CANCEL_FAILED", cancel_message)
                    _send_json_message({
                        "success": False,
                        "code": "RECORDING_CANCEL_FAILED",
                        "message": cancel_message,
                        "duration": _recording_duration,
                    })
                    sys.exit(1)
                # Successful discard: finally emits cancelled:true.
            elif action == "noop":
                # Cancel already completed; finally emits cancelled:true.
                pass
            else:
                # Best-effort stop/finalize recovery (same structured failure as before).
                try:
                    if getattr(recorder, "is_recording", False) and not _final_output_path:
                        recorder.stop_recording()
                except Exception as stop_err:
                    print(f"Stop after failure also failed: {stop_err}", file=sys.stderr)

                _send_error_message("RECORDER_FAILED", message, **cause_field(e))
                if _final_output_path:
                    _send_json_message({
                        "success": False,
                        "code": "RECORDER_FAILED",
                        "message": message,
                        "audioPath": str(_final_output_path),
                        "duration": _recording_duration,
                    })
                    _final_output_path = None
                else:
                    _send_json_message({
                        "success": False,
                        "code": "RECORDER_FAILED",
                        "message": message,
                        "duration": _recording_duration,
                    })
                sys.exit(1)
        else:
            _send_error_message("RECORDER_FAILED", message, **cause_field(e))
            if _final_output_path:
                _send_json_message({
                    "success": False,
                    "code": "RECORDER_FAILED",
                    "message": message,
                    "audioPath": str(_final_output_path),
                    "duration": _recording_duration,
                })
                _final_output_path = None
            else:
                _send_json_message({
                    "success": False,
                    "code": "RECORDER_FAILED",
                    "message": message,
                    "duration": _recording_duration,
                })
            sys.exit(1)
    finally:
        # Emit the success payload BEFORE cleanup. pa.terminate() has historically
        # been crash-prone; a raise there must not convert a finished save into
        # exit-1-with-no-payload.
        if recording_cancelled:
            _send_json_message({
                "success": True,
                "cancelled": True,
            })
        elif _final_output_path:
            recording_info = with_transcription_selection({
                "success": True,
                "audioPath": str(_final_output_path),
                "duration": _recording_duration,
            }, getattr(recorder, "transcription_selection", None))
            recording_info = with_end_reason(recording_info, recorder)
            _send_json_message(recording_info)
            _final_output_path = None

        if recorder is not None:
            try:
                recorder.cleanup()
            except Exception as cleanup_err:
                print(f"Warning: Recorder cleanup failed: {cleanup_err}", file=sys.stderr)


if __name__ == "__main__":
    main()
