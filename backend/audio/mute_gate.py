"""Thread-safe live source mute gate for platform audio recorders.

Replaces muted PCM with silence (with a short linear edge fade to prevent
clicks/pops) before TrackSpool.append() and level computation so OS capture
streams stay open and timeline-synced without ever writing muted speech or
system audio to disk.
"""

from __future__ import annotations

import threading
from typing import Optional

import numpy as np

DEFAULT_MUTE_FADE_MS = 5.0
VALID_MUTE_SOURCES = frozenset({"mic", "desktop"})


class SourceMuteGate:
    """Gates one audio track (float32 ndarray or int16 little-endian bytes)."""

    def __init__(self, sample_rate: int = 48000, fade_ms: float = DEFAULT_MUTE_FADE_MS):
        self._lock = threading.Lock()
        self._fade_ms = max(0.0, float(fade_ms))
        self._sample_rate = max(1, int(sample_rate or 48000))
        self._fade_frames = self._compute_fade_frames(self._sample_rate, self._fade_ms)
        self._muted = False
        self._fade_pos = self._fade_frames  # 0 = fully muted, _fade_frames = fully unmuted
        self._cached_zero_array: Optional[np.ndarray] = None
        self._cached_zero_bytes: bytes = b""

    @staticmethod
    def _compute_fade_frames(sample_rate: int, fade_ms: float) -> int:
        if fade_ms <= 0.0:
            return 0
        return max(1, int(sample_rate * fade_ms / 1000.0))

    @property
    def fade_frames(self) -> int:
        with self._lock:
            return self._fade_frames

    def configure_sample_rate(self, sample_rate: int) -> None:
        """Update sample rate (e.g., after Windows WASAPI rate probing/fallback)."""
        rate = max(1, int(sample_rate or 48000))
        with self._lock:
            if rate == self._sample_rate:
                return
            old_total = self._fade_frames
            ratio = (
                (0.0 if self._muted else 1.0)
                if old_total <= 0
                else (self._fade_pos / float(old_total))
            )
            self._sample_rate = rate
            self._fade_frames = self._compute_fade_frames(rate, self._fade_ms)
            if self._fade_frames <= 0:
                self._fade_pos = 0
            else:
                self._fade_pos = max(0, min(self._fade_frames, int(round(ratio * self._fade_frames))))

    def reset(self) -> None:
        """Reset gate to unmuted steady state for a new recording session."""
        with self._lock:
            self._muted = False
            self._fade_pos = self._fade_frames

    def set_muted(self, muted: bool) -> bool:
        """Set target mute state. Returns True if the mute state changed."""
        target = bool(muted)
        with self._lock:
            if target == self._muted:
                return False
            self._muted = target
            if self._fade_frames <= 0:
                self._fade_pos = 0
            return True

    def is_muted(self) -> bool:
        with self._lock:
            return self._muted

    def _get_zero_array_locked(self, shape: tuple[int, ...]) -> np.ndarray:
        cached = self._cached_zero_array
        if cached is None or cached.shape != shape:
            cached = np.zeros(shape, dtype=np.float32)
            cached.flags.writeable = False
            self._cached_zero_array = cached
        return cached

    def _get_zero_bytes_locked(self, length: int) -> bytes:
        if len(self._cached_zero_bytes) != length:
            self._cached_zero_bytes = b"\x00" * length
        return self._cached_zero_bytes

    def process_float32(self, frames: np.ndarray) -> np.ndarray:
        """Gate a 1-D or 2-D float32 numpy frame array."""
        with self._lock:
            muted = self._muted
            total = self._fade_frames
            pos = self._fade_pos

            if not muted and (total <= 0 or pos >= total):
                return frames

            if muted and (total <= 0 or pos <= 0):
                return self._get_zero_array_locked(frames.shape)

            n_frames = int(frames.shape[0]) if frames.ndim >= 1 else 0
            if n_frames <= 0:
                return frames if not muted else self._get_zero_array_locked(frames.shape)

            out = np.array(frames, dtype=np.float32, copy=True)
            if muted:
                ramp_len = min(n_frames, pos)
                if ramp_len > 0:
                    gains = np.arange(pos - 1, pos - ramp_len - 1, -1, dtype=np.float32) / float(total)
                    if out.ndim == 2:
                        out[:ramp_len] *= gains[:, np.newaxis]
                    else:
                        out[:ramp_len] *= gains
                if ramp_len < n_frames:
                    out[ramp_len:] = 0.0
                self._fade_pos = pos - ramp_len
            else:
                need = total - pos
                ramp_len = min(n_frames, need)
                if ramp_len > 0:
                    gains = np.arange(pos + 1, pos + ramp_len + 1, 1, dtype=np.float32) / float(total)
                    if out.ndim == 2:
                        out[:ramp_len] *= gains[:, np.newaxis]
                    else:
                        out[:ramp_len] *= gains
                self._fade_pos = pos + ramp_len
            return out

    def process_int16_bytes(self, pcm_bytes: bytes, channels: int) -> bytes:
        """Gate raw little-endian int16 PCM bytes preserving exact byte length."""
        n_bytes = len(pcm_bytes)
        with self._lock:
            muted = self._muted
            total = self._fade_frames
            pos = self._fade_pos

            if not muted and (total <= 0 or pos >= total):
                return pcm_bytes

            if muted and (total <= 0 or pos <= 0):
                return self._get_zero_bytes_locked(n_bytes)

            ch = max(1, int(channels or 1))
            frame_bytes = ch * 2
            n_frames = n_bytes // frame_bytes
            if n_frames <= 0:
                return pcm_bytes if not muted else self._get_zero_bytes_locked(n_bytes)

            aligned_bytes = n_frames * frame_bytes
            samples = np.frombuffer(pcm_bytes[:aligned_bytes], dtype="<i2").reshape(n_frames, ch)
            out = samples.astype(np.float32, copy=True)

            if muted:
                ramp_len = min(n_frames, pos)
                if ramp_len > 0:
                    gains = np.arange(pos - 1, pos - ramp_len - 1, -1, dtype=np.float32) / float(total)
                    out[:ramp_len] *= gains[:, np.newaxis]
                if ramp_len < n_frames:
                    out[ramp_len:] = 0.0
                self._fade_pos = pos - ramp_len
            else:
                need = total - pos
                ramp_len = min(n_frames, need)
                if ramp_len > 0:
                    gains = np.arange(pos + 1, pos + ramp_len + 1, 1, dtype=np.float32) / float(total)
                    out[:ramp_len] *= gains[:, np.newaxis]
                self._fade_pos = pos + ramp_len

            encoded = np.clip(np.rint(out), -32768.0, 32767.0).astype("<i2").tobytes()
            if aligned_bytes < n_bytes:
                tail = b"\x00" * (n_bytes - aligned_bytes) if muted else pcm_bytes[aligned_bytes:]
                return encoded + tail
            return encoded


class RecorderMuteController:
    """Shared mic/desktop mute coordinator for all three platform recorders."""

    def __init__(
        self,
        *,
        include_mic: bool = True,
        include_desktop: bool = True,
        mic_sample_rate: int = 48000,
        desktop_sample_rate: int = 48000,
        fade_ms: float = DEFAULT_MUTE_FADE_MS,
    ):
        self.include_mic = bool(include_mic)
        self.include_desktop = bool(include_desktop)
        self.mic = SourceMuteGate(sample_rate=mic_sample_rate, fade_ms=fade_ms)
        self.desktop = SourceMuteGate(sample_rate=desktop_sample_rate, fade_ms=fade_ms)

    def configure_sample_rates(
        self,
        *,
        mic_sample_rate: Optional[int] = None,
        desktop_sample_rate: Optional[int] = None,
    ) -> None:
        if mic_sample_rate is not None and mic_sample_rate > 0:
            self.mic.configure_sample_rate(mic_sample_rate)
        if desktop_sample_rate is not None and desktop_sample_rate > 0:
            self.desktop.configure_sample_rate(desktop_sample_rate)

    def reset(self) -> None:
        self.mic.reset()
        self.desktop.reset()

    def is_muted(self, source: str) -> bool:
        if source == "mic":
            return self.mic.is_muted()
        if source == "desktop":
            return self.desktop.is_muted()
        return False

    def get_state(self) -> dict[str, bool]:
        return {
            "micMuted": self.mic.is_muted(),
            "desktopMuted": self.desktop.is_muted(),
        }

    def set_source_muted(self, source: str, muted: bool) -> Optional[dict]:
        """Toggle mute for a requested source. Returns None for unknown/unrequested sources."""
        if source not in VALID_MUTE_SOURCES:
            return None
        if source == "mic" and not self.include_mic:
            return None
        if source == "desktop" and not self.include_desktop:
            return None

        target = bool(muted)
        gate = self.mic if source == "mic" else self.desktop
        changed = gate.set_muted(target)
        snapshot = self.get_state()
        return {
            "source": source,
            "muted": target,
            "changed": changed,
            "micMuted": snapshot["micMuted"],
            "desktopMuted": snapshot["desktopMuted"],
        }
