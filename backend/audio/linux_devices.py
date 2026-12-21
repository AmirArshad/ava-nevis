"""SoundCard and Pulse helpers for the Linux recorder."""

from __future__ import annotations

import errno
import sys
from typing import Any

import numpy as np


def _is_audio_resource_exhaustion(exc: BaseException) -> bool:
    """Identify non-retryable ALSA/Pulse resource exhaustion errors."""
    if isinstance(exc, OSError) and exc.errno == errno.ENOSPC:
        return True
    text = str(exc).lower()
    return "no space left on device" in text or "set_hw_params" in text


def _load_soundcard():
    """Import SoundCard after padding argv (Pulse backend indexes sys.argv[1])."""
    argv_before = list(sys.argv)
    if len(sys.argv) < 2:
        sys.argv = [*sys.argv, "linux-recorder"]
    try:
        import soundcard as sc  # noqa: WPS433 - lazy, test-injectable
        return sc
    finally:
        sys.argv = argv_before


def _default_pulse_factory():
    import pulsectl  # noqa: WPS433 - lazy, test-injectable
    return pulsectl.Pulse("avanevis-linux-recorder")


def _normalize_capture_frames(chunk: np.ndarray, expected_channels: int) -> np.ndarray:
    data = np.asarray(chunk, dtype=np.float32)
    if data.ndim == 1:
        data = data.reshape(-1, 1)
    if data.ndim != 2:
        raise ValueError(f"Expected 1-D or 2-D capture frames, got shape {data.shape}")
    have = int(data.shape[1])
    want = int(expected_channels)
    if have == want:
        return np.ascontiguousarray(data, dtype=np.float32)
    if have == 1 and want > 1:
        return np.ascontiguousarray(np.repeat(data, want, axis=1), dtype=np.float32)
    if have > want:
        return np.ascontiguousarray(data[:, :want], dtype=np.float32)
    pad = np.zeros((data.shape[0], want - have), dtype=np.float32)
    return np.ascontiguousarray(np.concatenate([data, pad], axis=1), dtype=np.float32)


def _pulse_source_names(pulse: Any) -> list[str]:
    return [str(getattr(source, "name", "") or "") for source in pulse.source_list()]


def _soundcard_device_matches(device: Any, pulse_name: str) -> bool:
    """Exact id/name match only — SoundCard's own lookup is substring-based."""
    if device is None:
        return False
    device_id = str(getattr(device, "id", "") or "")
    device_name = str(getattr(device, "name", "") or "")
    return pulse_name in (device_id, device_name)
