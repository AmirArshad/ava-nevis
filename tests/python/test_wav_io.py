"""Tests for reading the shape of a WAV file."""

from __future__ import annotations

import numpy as np
import pytest

from backend.audio.wav_io import probe_wav_pcm_geometry
from capture_reference import write_int16_pcm_wav


def test_probe_wav_pcm_geometry_reads_standard_wav(tmp_path):
    path = tmp_path / "probe.wav"
    pcm = np.array([1, 2, 3, 4, 5, 6], dtype=np.int16)
    write_int16_pcm_wav(path, pcm, channels=2, sample_rate=48000)
    assert probe_wav_pcm_geometry(path) == {
        "channels": 2,
        "sample_rate": 48000,
        "sample_width": 2,
        "frames": 3,
    }


@pytest.mark.parametrize("content", [b"", b"RIFF\0", b"RIFF\0\0\0\0WAVE"])
def test_a_file_that_ends_inside_its_header_is_not_a_wav(tmp_path, content):
    path = tmp_path / "short.wav"
    path.write_bytes(content)
    assert probe_wav_pcm_geometry(path) is None
