"""
Swift AudioCaptureHelper integration for macOS desktop audio capture.

This module interfaces with the native Swift audiocapture-helper binary
to capture desktop audio using ScreenCaptureKit. This bypasses PyObjC
compatibility issues on macOS 15+.

The Swift helper:
- Uses ScreenCaptureKit directly (native Swift, not PyObjC)
- Outputs raw PCM float32 audio to stdout
- Outputs JSON status messages to stderr
- Accepts "stop" command on stdin
"""

import os
import sys
import subprocess
import threading
import json
import time
import numpy as np
from pathlib import Path
from typing import Optional, Callable

from .recorder_cli import wait_until_ready
from .swift_helper_status import apply_helper_error, process_helper_status_line
from .swift_pcm_alignment import SwiftPcmAligner

# Re-export for characterization tests that import swift_audio_capture._apply_helper_error
_apply_helper_error = apply_helper_error

# First packaged launch pays Gatekeeper + SCShareableContent / TCC registration.
SWIFT_HELPER_READY_TIMEOUT_SECONDS = 15.0

# Batch small CoreAudio/SCK pipe writes (~4-8 KiB every 10-20 ms) up to ~4096
# stereo float32 frames (~85 ms at 48 kHz) or 60 ms max latency before sink
# delivery to cut Python wakeups, lock traffic, and TrackSpool queue churn.
SWIFT_PIPE_BATCH_FRAMES_AT_48K = 4096
SWIFT_PIPE_BATCH_MAX_WAIT_SECONDS = 0.06
# The most sound that the helper keeps for a busy reader (`PcmWriter.swift`). It can come at once.
HELPER_SOUND_BYTES = 4 * 1024 * 1024
# How long a piece of silence waits for a busy sink. After that the sink decides.
SINK_ROOM_WAIT_SECONDS = 5.0


def _float32_peak(audio_data: np.ndarray) -> float:
    """Compute max(abs(audio_data)) without allocating a temporary abs array."""
    if not audio_data.size:
        return 0.0
    hi = float(audio_data.max())
    lo = float(audio_data.min())
    return hi if hi >= -lo else -lo


def _drain_fd_nonblocking(fd: int) -> None:
    try:
        while True:
            chunk = os.read(fd, 64)
            if not chunk:
                break
    except (BlockingIOError, OSError):
        pass


def _log_helper_search_miss(possible_paths: list[Path], *, packaged: bool) -> None:
    if packaged:
        print(
            "audiocapture-helper not found in packaged app resources (PATH lookup skipped):",
            file=sys.stderr,
        )
    else:
        print("audiocapture-helper not found. Searched:", file=sys.stderr)
    for path in possible_paths:
        print(f"  - {path}", file=sys.stderr)


def get_audiocapture_helper_path() -> Optional[Path]:
    """
    Find the audiocapture-helper binary.

    Searches in order:
    1. Bundled in Electron app resources (…/Resources/bin)
    2. Development Swift Package Manager build outputs
    3. System PATH (dev only; skipped when AVANEVIS_PACKAGED=1)

    Returns:
        Path to the binary, or None if not found
    """
    import shutil

    # Check for bundled binary in Electron app
    # When running in Electron, __file__ is in resources/backend/audio/
    current_dir = Path(__file__).parent
    possible_paths = [
        # Bundled in resources (packaged: Contents/Resources/bin; also repo/bin in some layouts)
        current_dir.parent.parent / "bin" / "audiocapture-helper",
        # Development path (Swift Package Manager build) — prefer fresh local builds
        # over any stale binary outside the checkout.
        current_dir.parent.parent / "swift" / "AudioCaptureHelper" / ".build" / "release" / "audiocapture-helper",
        current_dir.parent.parent / "swift" / "AudioCaptureHelper" / ".build" / "arm64-apple-macosx" / "release" / "audiocapture-helper",
        current_dir.parent.parent.parent / "swift" / "AudioCaptureHelper" / ".build" / "release" / "audiocapture-helper",
        current_dir.parent.parent.parent / "swift" / "AudioCaptureHelper" / ".build" / "arm64-apple-macosx" / "release" / "audiocapture-helper",
    ]

    for path in possible_paths:
        if path.exists() and path.is_file():
            print(f"Found audiocapture-helper at: {path}", file=sys.stderr)
            return path

    # Packaged Electron builds ship the helper under Resources/bin; PATH lookup can
    # resolve a stale dev binary and must be skipped when AVANEVIS_PACKAGED=1.
    if os.environ.get('AVANEVIS_PACKAGED') == '1':
        _log_helper_search_miss(possible_paths, packaged=True)
        return None

    # Development: allow a locally built helper on PATH
    which_path = shutil.which("audiocapture-helper")
    if which_path:
        print(f"Found audiocapture-helper in PATH: {which_path}", file=sys.stderr)
        return Path(which_path)

    _log_helper_search_miss(possible_paths, packaged=False)
    return None


def _parse_permission_check_output(stderr_output: str, returncode: int) -> tuple[bool, Optional[str]]:
    permission_payload = None
    permission_error = None

    if stderr_output:
        for line in stderr_output.splitlines():
            try:
                payload = json.loads(line)
            except json.JSONDecodeError:
                continue

            if payload.get("type") == "permission_check":
                permission_payload = payload
                continue

            if payload.get("type") == "error" and payload.get("code") == "permission_denied":
                permission_error = payload.get("error") or "Screen Recording permission not granted"

    if permission_payload is not None:
        granted = bool(permission_payload.get("granted"))
        return granted, None if granted else permission_payload.get("error")

    if permission_error:
        return False, permission_error

    return returncode == 0, None if returncode == 0 else "Screen Recording permission check failed"


class SwiftAudioCapture:
    """
    Captures desktop audio using the native Swift audiocapture-helper.

    This class spawns the Swift binary as a subprocess and reads
    raw PCM float32 audio data from its stdout.
    """

    def __init__(
        self,
        sample_rate: int = 48000,
        channels: int = 2,
        helper_path: Optional[Path] = None,
        audio_sink: Optional[Callable[[np.ndarray], bool]] = None,
        audio_filter: Optional[Callable[[np.ndarray], np.ndarray]] = None,
    ):
        """
        Initialize the Swift audio capture.

        Args:
            sample_rate: Sample rate in Hz (default: 48000)
            channels: Number of audio channels (default: 2)
            helper_path: Optional path to audiocapture-helper binary
            audio_sink: Optional callback ``(chunk) -> bool``. When set, chunks are
                forwarded to the sink and are not retained in ``audio_buffer``.
            audio_filter: Optional per-read transform ``(chunk) -> chunk or None`` applied
                to aligned PCM *before* read batching (e.g., live mute gating so
                every frame retains its capture-time mute state).
        """
        self.sample_rate = sample_rate
        self.channels = channels
        self.helper_path = helper_path or get_audiocapture_helper_path()
        self.audio_sink = audio_sink
        self.audio_filter = audio_filter
        # While this is true, missing audio is no fault yet and the filter drops what arrives.
        self.is_held: Callable[[], bool] = lambda: False
        # The silence of a long pause comes all at once, faster than a disk may take it.
        self.sink_has_room: Callable[[], bool] = lambda: True

        self.process: Optional[subprocess.Popen] = None
        self._process_lock = threading.Lock()
        self._abandoned = False
        # Set before the helper is told to stop. After that its end is no fault.
        self._stop_requested = False
        self.audio_buffer: list = []
        self.buffer_lock = threading.Lock()
        self._sink_chunk_count = 0
        self._sink_sample_count = 0

        # Thread-safe state signaling using Events
        self._recording_event = threading.Event()  # Set when recording is active
        self._ready_event = threading.Event()  # Set when Swift helper is ready

        self._stdout_thread: Optional[threading.Thread] = None
        self._stderr_thread: Optional[threading.Thread] = None
        self._wakeup_lock = threading.Lock()
        self._audio_wakeup_r: Optional[int] = None
        self._audio_wakeup_w: Optional[int] = None
        self._status_wakeup_r: Optional[int] = None
        self._status_wakeup_w: Optional[int] = None
        self.status_wakeup_event: Optional[threading.Event] = None

        # Separate buffers for handling chunk boundaries at different alignment stages
        # (byte alignment to float32, then frame alignment to channel count)
        self._pcm_aligner = SwiftPcmAligner(self.channels)

        # Error signaling
        self.error_event = threading.Event()
        self.last_error = None
        # Both in time.monotonic(), the clock of the recorder that places the audio.
        self.first_audio_time: Optional[float] = None
        self.last_audio_time: Optional[float] = None
        self.warning_event = threading.Event()
        self.warning_lock = threading.Lock()
        self.warning_messages: list[dict] = []
        self._warning_codes_sent: set[str] = set()
        self.read_chunk_count = 0
        self.read_sample_count = 0
        self.read_peak_level = 0.0
        self.last_captured_chunk_count = 0
        self.last_captured_sample_count = 0
        self.last_helper_sample_buffers = 0
        self.last_helper_bytes = 0
        self.helper_total_sample_buffers = 0
        self.helper_total_bytes = 0
        self.helper_screen_frames = 0
        self.helper_dropped_chunks = 0
        self.helper_queued_bytes_remaining = 0
        self.helper_capture_backend: Optional[str] = None
        self.helper_audio_format: Optional[dict] = None
        self.helper_content_info: Optional[dict] = None
        self.helper_stream_config: Optional[dict] = None

    def _queue_warning(self, code: str, message: str, **extra):
        """Queue a structured warning for the parent recorder to forward."""
        with self.warning_lock:
            if code in self._warning_codes_sent:
                return

            payload = {
                'type': 'warning',
                'code': code,
                'message': message,
            }
            payload.update({key: value for key, value in extra.items() if value is not None})
            self.warning_messages.append(payload)
            self._warning_codes_sent.add(code)
            self.warning_event.set()
        self._notify_status_wakeup()

    def _notify_status_wakeup(self) -> None:
        wakeup = getattr(self, "status_wakeup_event", None)
        if wakeup is not None:
            wakeup.set()

    def _open_wakeup_pipes(self) -> None:
        self._close_wakeup_pipes()
        lock = getattr(self, "_wakeup_lock", None)
        if lock is None:
            lock = threading.Lock()
            self._wakeup_lock = lock
        with lock:
            opened: list[int] = []
            try:
                audio_r, audio_w = os.pipe()
                opened.extend((audio_r, audio_w))
                status_r, status_w = os.pipe()
                opened.extend((status_r, status_w))
                for fd in opened:
                    os.set_blocking(fd, False)
            except Exception:
                for fd in opened:
                    try:
                        os.close(fd)
                    except OSError:
                        pass
                raise
            self._audio_wakeup_r = audio_r
            self._audio_wakeup_w = audio_w
            self._status_wakeup_r = status_r
            self._status_wakeup_w = status_w

    def _signal_wakeup_pipes(self) -> None:
        lock = getattr(self, "_wakeup_lock", None)
        if lock is None:
            return
        with lock:
            for fd in (
                getattr(self, "_audio_wakeup_w", None),
                getattr(self, "_status_wakeup_w", None),
            ):
                if fd is None:
                    continue
                try:
                    os.write(fd, b"\x01")
                except (BlockingIOError, OSError):
                    pass

    def _close_wakeup_pipes(
        self,
        *,
        close_audio: bool = True,
        close_status: bool = True,
    ) -> None:
        lock = getattr(self, "_wakeup_lock", None)
        if lock is None:
            return
        attrs = []
        if close_audio:
            attrs.extend(("_audio_wakeup_r", "_audio_wakeup_w"))
        if close_status:
            attrs.extend(("_status_wakeup_r", "_status_wakeup_w"))
        with lock:
            for attr in attrs:
                fd = getattr(self, attr, None)
                if fd is not None:
                    setattr(self, attr, None)
                    try:
                        os.close(fd)
                    except OSError:
                        pass

    def _missing_audio_help(self) -> str:
        backend = self.helper_capture_backend
        if backend == 'coreaudio_tap':
            return (
                "If audio is playing and the desktop meter stays flat, grant macOS System Audio "
                "Recording permission to AvaNevis when prompted, then restart the app."
            )

        if backend == 'screencapturekit':
            return (
                "If audio is playing and the desktop meter stays flat, grant Screen Recording "
                "permission to AvaNevis and restart the app."
            )

        return (
            "If audio is playing and the desktop meter stays flat, check macOS System Audio "
            "Recording and Screen Recording permissions for AvaNevis, then restart the app."
        )

    @property
    def is_recording(self) -> bool:
        """Check if recording is active (for backwards compatibility)."""
        return self._recording_event.is_set()

    @is_recording.setter
    def is_recording(self, value: bool):
        """Set recording state (for backwards compatibility)."""
        if value:
            self._recording_event.set()
        else:
            self._recording_event.clear()

    @property
    def is_ready(self) -> bool:
        """Check if Swift helper is ready (for backwards compatibility)."""
        return self._ready_event.is_set()

    @is_ready.setter
    def is_ready(self, value: bool):
        """Set ready state (for backwards compatibility)."""
        if value:
            self._ready_event.set()
        else:
            self._ready_event.clear()

    def is_available(self) -> bool:
        """Check if the Swift helper is available."""
        return self.helper_path is not None and self.helper_path.exists()

    def start_recording(self) -> bool:
        """
        Start capturing desktop audio.

        Returns:
            True if capture started successfully, False otherwise
        """
        if not self.is_available():
            print("ERROR: audiocapture-helper not available", file=sys.stderr)
            return False

        if self._recording_event.is_set():
            print("Already recording", file=sys.stderr)
            return True

        print(f"Starting Swift audio capture...", file=sys.stderr)
        print(f"  Helper: {self.helper_path}", file=sys.stderr)
        print(f"  Sample rate: {self.sample_rate} Hz", file=sys.stderr)
        print(f"  Channels: {self.channels}", file=sys.stderr)

        try:
            # Clear buffer and error state
            with self.buffer_lock:
                self.audio_buffer = []
            self._pcm_aligner.reset()
            self.error_event.clear()
            self._ready_event.clear()
            self.last_error = None
            self.first_audio_time = None
            self.last_audio_time = None
            self.warning_event.clear()
            with self.warning_lock:
                self.warning_messages = []
                self._warning_codes_sent = set()
            self.read_chunk_count = 0
            self.read_sample_count = 0
            self.read_peak_level = 0.0
            self.last_captured_chunk_count = 0
            self.last_captured_sample_count = 0
            self.last_helper_sample_buffers = 0
            self.last_helper_bytes = 0
            self.helper_total_sample_buffers = 0
            self.helper_total_bytes = 0
            self.helper_screen_frames = 0
            self.helper_dropped_chunks = 0
            self.helper_queued_bytes_remaining = 0
            self.helper_capture_backend = None
            self.helper_audio_format = None
            self.helper_content_info = None
            self.helper_stream_config = None

            # Start the Swift helper process
            with self._process_lock:
                if self._abandoned:
                    return False
                self._stop_requested = False
                self.process = subprocess.Popen(
                    [
                        str(self.helper_path),
                        "--sample-rate", str(self.sample_rate),
                        "--channels", str(self.channels)
                    ],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    bufsize=0  # Unbuffered for real-time audio
                )
                process = self.process  # abandon() can clear the field at any time.

            print(f"  Swift helper process started (PID: {self.process.pid})", file=sys.stderr)

            self._recording_event.set()
            self._open_wakeup_pipes()

            # Start threads to read stdout (audio) and stderr (status)
            self._stdout_thread = threading.Thread(target=self._read_audio_data, daemon=True)
            self._stdout_thread.start()

            self._stderr_thread = threading.Thread(target=self._read_status_messages, daemon=True)
            self._stderr_thread.start()

            # Wait for ready signal (covers Gatekeeper + first TCC registration)
            if wait_until_ready(
                self._ready_event, SWIFT_HELPER_READY_TIMEOUT_SECONDS,
                lambda: self._abandoned or self.error_event.is_set() or process.poll() is not None,
            ):
                print("Swift audio capture ready!", file=sys.stderr)
                return True

            if self._abandoned:
                return False

            exit_code = process.poll()
            if exit_code is not None:
                # Its last line can say why, and may not be read yet.
                self._stderr_thread.join(timeout=2.0)

            if self.error_event.is_set():
                error_message = self.last_error or "Swift helper reported an error before becoming ready"
                print(f"ERROR: {error_message}", file=sys.stderr)
                self.cleanup()
                return False

            if exit_code is not None:
                self.last_error = f"The helper exited with code {exit_code}"
            else:
                self.last_error = (
                    f"Swift helper did not send ready signal within "
                    f"{SWIFT_HELPER_READY_TIMEOUT_SECONDS:g} seconds"
                )
            self.error_event.set()
            print(f"ERROR: {self.last_error}", file=sys.stderr)
            self.cleanup()
            return False

        except Exception as e:
            print(f"ERROR starting Swift audio capture: {e}", file=sys.stderr)
            import traceback
            traceback.print_exc(file=sys.stderr)
            # Clean up any resources that may have been allocated
            self.cleanup()
            return False

    def _read_audio_data(self):
        """Read raw PCM float32 audio data from stdout with read batching and event wakeup."""
        import select

        # Target ~4096 frames (~85 ms at 48 kHz) per batch, matching the mic
        # callback blocksize while flushing partial reads within 60 ms.
        frame_bytes = self._pcm_aligner.bytes_per_sample * self.channels
        target_batch_frames = max(
            1024,
            int(round(self.sample_rate * (SWIFT_PIPE_BATCH_FRAMES_AT_48K / 48000.0))),
        )
        target_batch_bytes = target_batch_frames * frame_bytes
        chunk_bytes = max(target_batch_bytes, int(self.sample_rate * 0.1) * frame_bytes)

        # Track samples for debugging
        total_samples = 0
        chunk_count = 0

        # Get file descriptor for non-blocking reads
        process = self.process
        if process is None or process.stdout is None:
            return

        stdout_fd = process.stdout.fileno()
        wakeup_r = getattr(self, "_audio_wakeup_r", None)
        read_fds = [process.stdout] if wakeup_r is None else [process.stdout, wakeup_r]
        process_audio_bytes = self._pcm_aligner.process_audio_bytes

        # Track time for "no audio" warning
        start_time = time.monotonic()
        no_audio_warning_sent = False
        pending_chunks: list[np.ndarray] = []
        pending_frames = 0
        pending_first_time: Optional[float] = None
        batch_deadline = 0.0
        saw_eof = False

        def apply_audio_filter(audio_data: np.ndarray) -> Optional[np.ndarray]:
            audio_filter = getattr(self, "audio_filter", None)
            if audio_filter is not None:
                return audio_filter(audio_data)
            return audio_data

        def flush_pending() -> bool:
            nonlocal pending_frames, pending_first_time, total_samples, chunk_count
            if pending_frames <= 0:
                return True
            audio_data = (
                pending_chunks[0]
                if len(pending_chunks) == 1
                else np.concatenate(pending_chunks, axis=0)
            )
            first_time = pending_first_time
            pending_chunks.clear()
            pending_frames = 0
            pending_first_time = None
            chunk_peak = _float32_peak(audio_data)
            if not self._ingest_audio_chunk(
                audio_data,
                chunk_peak=chunk_peak,
                received_time=first_time,
            ):
                return False
            total_samples += len(audio_data)
            chunk_count += 1
            if chunk_count == 1:
                print(f"  First audio chunk received: {len(audio_data)} samples", file=sys.stderr)
            return True

        try:
            while self.process:
                process = self.process
                if process is None or process.stdout is None:
                    break
                if process.poll() is not None and not self._recording_event.is_set():
                    break

                recording_active = self._recording_event.is_set()
                if pending_frames > 0:
                    remaining = batch_deadline - time.monotonic()
                    if remaining <= 0.0 or not recording_active:
                        if not flush_pending():
                            break
                        continue
                    timeout: Optional[float] = remaining
                elif not recording_active:
                    # Stop/cleanup already waited for the child (or timed out);
                    # do a non-blocking drain check and exit promptly.
                    timeout = 0.0
                elif not no_audio_warning_sent and chunk_count == 0:
                    timeout = max(0.05, 3.0 - (time.monotonic() - start_time))
                elif wakeup_r is not None:
                    timeout = None
                else:
                    timeout = 0.1

                ready, _, _ = select.select(read_fds, [], [], timeout)

                if wakeup_r is not None and wakeup_r in ready:
                    _drain_fd_nonblocking(wakeup_r)
                    if process.stdout not in ready:
                        if pending_frames > 0 and not flush_pending():
                            break
                        if not self._recording_event.is_set():
                            break
                        continue

                if not ready:
                    if pending_frames > 0:
                        if not flush_pending():
                            break
                        continue
                    if not self._recording_event.is_set() or process.poll() is not None:
                        break

                    if self.is_held():
                        start_time = time.monotonic()
                        continue

                    # Warn if no audio received after 3 seconds (and helper is still running)
                    if (
                        not no_audio_warning_sent
                        and chunk_count == 0
                        and self._recording_event.is_set()
                        and (time.monotonic() - start_time) >= 3.0
                    ):
                        message = "Desktop audio stream started but no system audio samples have been received."
                        print(f"  WARNING: {message}", file=sys.stderr)
                        print("    - Check that system audio is playing", file=sys.stderr)
                        if self.helper_capture_backend == 'coreaudio_tap':
                            print("    - Check macOS System Audio Recording permission in System Settings", file=sys.stderr)
                        elif self.helper_capture_backend == 'screencapturekit':
                            print("    - Check Screen Recording permission in System Settings", file=sys.stderr)
                        else:
                            print("    - Check macOS System Audio Recording and Screen Recording permissions", file=sys.stderr)
                        self._queue_warning(
                            'NO_DESKTOP_AUDIO_SAMPLES',
                            message,
                            help=self._missing_audio_help(),
                        )
                        no_audio_warning_sent = True
                    continue

                # Use os.read() which returns immediately with available data
                # Unlike file.read(n) which blocks until n bytes are available
                new_data = os.read(stdout_fd, chunk_bytes)
                if not new_data:
                    saw_eof = True
                    flush_pending()
                    break

                read_time = time.monotonic()
                self._let_silence_wait_for_sink(new_data)
                if pending_first_time is None:
                    pending_first_time = read_time

                # Align and apply capture-time filter (e.g. mute gate) BEFORE
                # batching so every frame keeps its exact arrival-time mute state.
                audio_data = process_audio_bytes(new_data)
                if audio_data is None:
                    continue
                audio_data = apply_audio_filter(audio_data)
                if audio_data is None:
                    pending_first_time = None
                    start_time = time.monotonic()
                    continue

                # Fast path: already a full batch on a single read (avoid list/concat overhead)
                if pending_frames == 0 and (
                    len(audio_data) >= target_batch_frames or not self._recording_event.is_set()
                ):
                    first_time = pending_first_time
                    pending_first_time = None
                    chunk_peak = _float32_peak(audio_data)
                    if not self._ingest_audio_chunk(
                        audio_data,
                        chunk_peak=chunk_peak,
                        received_time=first_time,
                    ):
                        break
                    total_samples += len(audio_data)
                    chunk_count += 1
                    if chunk_count == 1:
                        print(f"  First audio chunk received: {len(audio_data)} samples", file=sys.stderr)
                    continue

                if pending_frames == 0:
                    batch_deadline = time.monotonic() + SWIFT_PIPE_BATCH_MAX_WAIT_SECONDS
                pending_chunks.append(audio_data)
                pending_frames += len(audio_data)

                if pending_frames >= target_batch_frames or not self._recording_event.is_set():
                    if not flush_pending():
                        break

            # Flush any buffered tail bytes before final drain.
            flush_pending()

            # Drain any remaining data after stop signal (with size limit to prevent blocking)
            # This ensures we capture audio right up to the stop point
            if not saw_eof and self.process and self.process.stdout:
                try:
                    # Drain up to 4MB of remaining data to preserve tail audio
                    max_drain = 4 * 1024 * 1024
                    drained_total = 0
                    while drained_total < max_drain:
                        drain_timeout = 0.0 if not self._recording_event.is_set() else 0.2
                        ready, _, _ = select.select([self.process.stdout], [], [], drain_timeout)
                        if not ready:
                            break
                        new_data = os.read(stdout_fd, chunk_bytes)
                        if not new_data:
                            saw_eof = True
                            break

                        read_time = time.monotonic()
                        audio_data = process_audio_bytes(new_data)
                        drained_total += len(new_data)

                        if audio_data is None:
                            continue

                        audio_data = apply_audio_filter(audio_data)
                        if audio_data is None:
                            continue
                        chunk_peak = _float32_peak(audio_data)
                        if not self._ingest_audio_chunk(
                            audio_data,
                            chunk_peak=chunk_peak,
                            received_time=read_time,
                        ):
                            break
                        total_samples += len(audio_data)

                    if drained_total > 0:
                        print(f"  Drained {drained_total} bytes of remaining data", file=sys.stderr)
                except Exception as e:
                    print(f"  Warning: Error draining remaining data: {e}", file=sys.stderr)

            print(f"  Audio reader stopped: {total_samples} total samples in {chunk_count} chunks", file=sys.stderr)
            # Everything the helper wrote has been handed on. Before "ready", the start reports it.
            if (
                saw_eof and self._ready_event.is_set()
                and not self._stop_requested and not self.error_event.is_set()
            ):
                self.last_error = "The macOS audio helper stopped unexpectedly."
                self.error_event.set()
                self._notify_status_wakeup()

        except Exception as e:
            if self._recording_event.is_set():
                msg = f"Error reading audio data: {e}"
                print(msg, file=sys.stderr)
                self.last_error = msg
                self.error_event.set()
                self._notify_status_wakeup()

    def _let_silence_wait_for_sink(self, new_data: bytes) -> None:
        """Hold the reader up while the disk is behind. The helper keeps silence as a mere length meanwhile.

        Only silence waits: sound that waited could be read after an unmute, although it was played before.
        """
        if new_data.strip(b"\0"):
            return
        deadline = time.monotonic() + SINK_ROOM_WAIT_SECONDS
        while not self.sink_has_room() and self._recording_event.is_set() and time.monotonic() < deadline:
            time.sleep(0.005)

    def _process_status_line(self, line: str) -> None:
        """Handle one stderr status line from the Swift helper.

        A line that makes no sense is skipped. The reader must go on: later lines can hold an error,
        and a helper whose stderr nobody reads stops when the pipe is full.
        """
        try:
            process_helper_status_line(self, line)
        except Exception as e:
            print(f"Swift helper: message not understood ({e}): {line}", file=sys.stderr)
        if getattr(self, "error_event", None) is not None and self.error_event.is_set():
            self._notify_status_wakeup()
        elif getattr(self, "warning_event", None) is not None and self.warning_event.is_set():
            self._notify_status_wakeup()

    def _read_status_messages(self):
        """Read JSON status messages from stderr without idle polling."""
        import select

        message_count = 0
        wakeup_r = getattr(self, "_status_wakeup_r", None)
        try:
            while self.process:
                process = self.process
                if process is None or process.stderr is None:
                    break

                process_exited = process.poll() is not None
                should_wait_for_more = self._recording_event.is_set() and not process_exited

                read_fds = (
                    [process.stderr, wakeup_r]
                    if (should_wait_for_more and wakeup_r is not None)
                    else [process.stderr]
                )
                timeout = (
                    None
                    if (should_wait_for_more and wakeup_r is not None)
                    else (0.1 if should_wait_for_more else 0)
                )
                ready, _, _ = select.select(read_fds, [], [], timeout)

                if wakeup_r is not None and wakeup_r in ready:
                    _drain_fd_nonblocking(wakeup_r)
                    if process.stderr not in ready:
                        if process.poll() is not None or not self._recording_event.is_set():
                            # Do one non-blocking drain check before exiting.
                            ready_final, _, _ = select.select([process.stderr], [], [], 0)
                            if not ready_final:
                                break
                            ready = ready_final
                        else:
                            continue

                if not ready:
                    if process_exited or not self._recording_event.is_set():
                        break
                    continue

                drained_any = False
                while True:
                    line = process.stderr.readline()
                    if not line:
                        break

                    drained_any = True
                    line_text = line.decode('utf-8', errors='replace').strip()
                    if not line_text:
                        ready_more, _, _ = select.select([process.stderr], [], [], 0)
                        if not ready_more:
                            break
                        continue

                    message_count += 1
                    self._process_status_line(line_text)

                    ready_more, _, _ = select.select([process.stderr], [], [], 0)
                    if not ready_more:
                        break

                if not drained_any:
                    # process.stderr was readable yet readline() returned b"" (EOF).
                    break

            exit_reason = "unknown"
            if not self._recording_event.is_set():
                exit_reason = "recording stopped"
            elif not self.process:
                exit_reason = "process is None"
            elif self.process.poll() is not None:
                exit_reason = f"process exited with code {self.process.poll()}"
            print(f"  Status reader stopped ({exit_reason}), received {message_count} messages", file=sys.stderr)

        except Exception as e:
            if self._recording_event.is_set():
                print(f"Error reading status messages: {e}", file=sys.stderr)
                # Don't fail completely on status error, but log it


    def stop_recording(self) -> Optional[np.ndarray]:
        """
        Stop capturing and return the captured audio.

        Returns:
            numpy array with audio samples, or None if no audio captured
        """
        if not self._recording_event.is_set():
            return None

        self._stop_requested = True
        print("Stopping Swift audio capture...", file=sys.stderr)

        # Log buffer state before stopping
        with self.buffer_lock:
            buffer_chunks = len(self.audio_buffer)
            print(f"  Buffer state before stop: {buffer_chunks} chunks", file=sys.stderr)

        # Send stop command to the helper BEFORE clearing recording event
        # This allows reader threads to drain remaining data
        if self.process and self.process.poll() is None:
            try:
                if self.process.stdin is None:
                    raise OSError("Swift helper stdin is unavailable")
                self.process.stdin.write(b"stop\n")
                self.process.stdin.flush()
                print("  Sent stop command to Swift helper", file=sys.stderr)
            except (BrokenPipeError, OSError) as e:
                # Process may have already exited
                print(f"  Could not send stop command (process may have exited): {e}", file=sys.stderr)

        # Wait for process to exit while reader threads continue draining stdout/stderr
        exit_code = None
        if self.process and self.process.poll() is None:
            try:
                exit_code = self.process.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                print("  Swift helper did not exit gracefully, terminating...", file=sys.stderr)
                try:
                    self.process.terminate()
                except OSError as e:
                    print(f"  Could not terminate Swift helper: {e}", file=sys.stderr)
                try:
                    exit_code = self.process.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    print("  Swift helper did not respond to terminate, killing...", file=sys.stderr)
                    try:
                        self.process.kill()
                    except OSError as e:
                        print(f"  Could not kill Swift helper: {e}", file=sys.stderr)
                    try:
                        exit_code = self.process.wait(timeout=1.0)
                    except subprocess.TimeoutExpired:
                        # Keep buffered desktop audio even if the child is unreaped.
                        print(
                            "  Swift helper still unreaped after kill; "
                            "continuing with buffered desktop audio",
                            file=sys.stderr,
                        )
                        exit_code = None
        elif self.process:
            exit_code = self.process.poll()

        # Now signal threads to stop and wait for them to flush any final buffered data
        # Keep self.process assigned until after the stderr thread joins; the
        # status reader uses it to drain final capture_stats diagnostics.
        self._recording_event.clear()
        self._signal_wakeup_pipes()

        if self._stdout_thread and self._stdout_thread.is_alive():
            self._stdout_thread.join(timeout=4.0)
            if self._stdout_thread.is_alive():
                print("  WARNING: Audio reader thread did not exit cleanly", file=sys.stderr)
        if self._stderr_thread and self._stderr_thread.is_alive():
            self._stderr_thread.join(timeout=4.0)
        self._close_wakeup_pipes(
            close_audio=not (self._stdout_thread and self._stdout_thread.is_alive()),
            close_status=not (self._stderr_thread and self._stderr_thread.is_alive()),
        )

        if exit_code is not None and exit_code != 0:
            print(f"  Swift helper exited with code {exit_code}", file=sys.stderr)

        # Concatenate all audio buffers while preserving final diagnostics after
        # the buffer is cleared for mixing. Sink mode keeps data out of RAM.
        desktop_audio = None
        audio_sink = getattr(self, "audio_sink", None)
        with self.buffer_lock:
            if audio_sink is not None:
                self.last_captured_chunk_count = self._sink_chunk_count
                self.last_captured_sample_count = self._sink_sample_count
            else:
                self.last_captured_chunk_count = len(self.audio_buffer)
                self.last_captured_sample_count = int(sum(len(chunk) for chunk in self.audio_buffer))
            self.last_helper_sample_buffers = self.helper_total_sample_buffers
            self.last_helper_bytes = self.helper_total_bytes

            if audio_sink is not None:
                if self._sink_sample_count <= 0:
                    message = "Desktop audio stream produced no samples."
                    print("No desktop audio captured", file=sys.stderr)
                    self._queue_warning(
                        'NO_DESKTOP_AUDIO_CAPTURED',
                        message,
                        help=self._missing_audio_help(),
                    )
                desktop_audio = None
            elif not self.audio_buffer:
                message = "Desktop audio stream produced no samples."
                print("No desktop audio captured", file=sys.stderr)
                self._queue_warning(
                    'NO_DESKTOP_AUDIO_CAPTURED',
                    message,
                    help=self._missing_audio_help(),
                )
                desktop_audio = None
            else:
                try:
                    desktop_audio = np.concatenate(self.audio_buffer, axis=0)
                    print(f"Captured {len(desktop_audio)} desktop audio samples", file=sys.stderr)

                    # Clear buffer after taking the final diagnostics snapshot.
                    self.audio_buffer = []

                except Exception as e:
                    print(f"Error concatenating audio buffers: {e}", file=sys.stderr)
                    import traceback
                    traceback.print_exc(file=sys.stderr)
                    desktop_audio = None

        # Clear process reference after final diagnostics are available to callers.
        self.process = None
        return desktop_audio

    def _ingest_audio_chunk(
        self,
        audio_data: np.ndarray,
        *,
        chunk_peak: float,
        received_time: Optional[float] = None,
    ) -> bool:
        """Store one float32 chunk in RAM or forward it to an optional sink."""
        with self.buffer_lock:
            now = time.monotonic()
            if self.first_audio_time is None:
                self.first_audio_time = received_time if received_time is not None else now
            self.last_audio_time = now
            self.read_chunk_count += 1
            self.read_sample_count += len(audio_data)
            self.read_peak_level = max(self.read_peak_level, chunk_peak)

            if self.audio_sink is None:
                self.audio_buffer.append(audio_data)

        if self.audio_sink is not None:
            try:
                accepted = bool(self.audio_sink(audio_data))
            except Exception as sink_err:
                self.last_error = f"Desktop audio sink failed: {sink_err}"
                self.error_event.set()
                self._notify_status_wakeup()
                return False
            if not accepted:
                self.last_error = "Desktop audio sink rejected audio (writer backpressure)"
                self.error_event.set()
                self._notify_status_wakeup()
                return False
            with self.buffer_lock:
                self._sink_chunk_count += 1
                self._sink_sample_count += len(audio_data)
        return True

    def drain_warnings(self) -> list[dict]:
        """Return and clear any queued helper warnings."""
        with self.warning_lock:
            warnings = list(self.warning_messages)
            self.warning_messages = []
            self.warning_event.clear()
            return warnings

    def abandon(self) -> None:
        """Give up a start for good, also one that has not started its helper yet."""
        with self._process_lock:
            self._abandoned = True
        self.cleanup()

    def cleanup(self):
        """Clean up resources, joining reader threads before returning."""
        self._stop_requested = True
        self._recording_event.clear()
        self._ready_event.clear()
        self._signal_wakeup_pipes()

        if self.process and self.process.poll() is None:
            try:
                self.process.terminate()
                self.process.wait(timeout=1.0)
            except (subprocess.TimeoutExpired, OSError):
                try:
                    self.process.kill()
                    self.process.wait(timeout=0.5)
                except (subprocess.TimeoutExpired, OSError):
                    pass  # Already dead, or hung in the system. The rest is still cleaned up.

        # Await readers so startup abort cannot race a live sink callback.
        if self._stdout_thread and self._stdout_thread.is_alive():
            self._stdout_thread.join(timeout=4.0)
        if self._stderr_thread and self._stderr_thread.is_alive():
            self._stderr_thread.join(timeout=4.0)

        self._close_wakeup_pipes(
            close_audio=not (self._stdout_thread and self._stdout_thread.is_alive()),
            close_status=not (self._stderr_thread and self._stderr_thread.is_alive()),
        )
        self.process = None
        self._stdout_thread = None
        self._stderr_thread = None


def check_screen_recording_permission_detail() -> tuple[bool, str]:
    """
    Check if Screen Recording permission is granted.

    Returns:
        True if permission is granted, False otherwise
    """
    helper_path = get_audiocapture_helper_path()

    if helper_path is None:
        return False, "audiocapture-helper not available"

    try:
        result = subprocess.run(
            [str(helper_path), "--check-permission"],
            capture_output=True,
            text=True,
            timeout=5.0,
            check=False,
        )

        return _parse_permission_check_output(result.stderr.strip(), result.returncode)
    except Exception as error:
        print(f"Error checking Screen Recording permission via Swift helper: {error}", file=sys.stderr)
        return False, str(error)


def check_screen_recording_permission() -> bool:
    """
    Check if Screen Recording permission is granted.

    Returns:
        True if permission is granted, False otherwise
    """
    granted, _error = check_screen_recording_permission_detail()
    return granted


# For backwards compatibility with existing code
def is_swift_capture_available() -> bool:
    """Check if Swift audio capture is available on this system."""
    import platform

    # Only available on macOS
    if platform.system() != 'Darwin':
        return False

    # Check macOS version (need 13.0+)
    try:
        version = platform.mac_ver()[0]
        major = int(version.split('.')[0])
        if major < 13:
            return False
    except:
        return False

    # Check if helper binary exists
    return get_audiocapture_helper_path() is not None


# CLI for testing
if __name__ == "__main__":
    import time

    print("Swift Audio Capture Test")
    print("=" * 40)

    if not is_swift_capture_available():
        print("ERROR: Swift audio capture not available")
        print("  - Requires macOS 13.0+")
        print("  - Requires audiocapture-helper binary")
        sys.exit(1)

    capture = SwiftAudioCapture(sample_rate=48000, channels=2)

    print(f"\nHelper path: {capture.helper_path}")
    print(f"Starting capture for 5 seconds...")

    if not capture.start_recording():
        print("Failed to start capture")
        sys.exit(1)

    # Record for 5 seconds
    time.sleep(5)

    # Stop and get audio
    audio = capture.stop_recording()

    if audio is not None:
        print(f"\nCaptured audio:")
        print(f"  Shape: {audio.shape}")
        print(f"  Duration: {len(audio) / 48000:.2f} seconds")
        print(f"  Max amplitude: {np.max(np.abs(audio)):.4f}")

        # Save to WAV for testing
        import wave
        audio_int16 = (audio * 32767).astype(np.int16)
        with wave.open("test_swift_capture.wav", 'wb') as wf:
            wf.setnchannels(2)
            wf.setsampwidth(2)
            wf.setframerate(48000)
            wf.writeframes(audio_int16.tobytes())
        print(f"\nSaved to test_swift_capture.wav")
    else:
        print("No audio captured")

    capture.cleanup()
