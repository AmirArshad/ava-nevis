"""Sample conversion and peak helpers for the macOS recorder."""

from __future__ import annotations

import numpy as np


_FLOAT32_LE_DTYPE = np.dtype("<f4")


def _float32_to_pcm_bytes(frames: np.ndarray) -> bytes:
    """Serialize float32 frames to little-endian PCM bytes without redundant copies."""
    if frames.dtype == _FLOAT32_LE_DTYPE and frames.flags.c_contiguous:
        return frames.tobytes()
    return np.ascontiguousarray(frames, dtype=_FLOAT32_LE_DTYPE).tobytes()


def _compute_subsampled_peak(frames: np.ndarray, stride: int = 8) -> float:
    """Compute peak amplitude over a strided view for live visualization."""
    if not frames.size:
        return 0.0
    subsampled = frames[::stride]
    if not subsampled.size:
        return 0.0
    return float(np.max(np.abs(subsampled)))
