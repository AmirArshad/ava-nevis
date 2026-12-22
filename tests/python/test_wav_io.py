"""Tests for shared WAV writing helpers."""

from __future__ import annotations

import wave

import numpy as np

from backend.audio.wav_io import write_int16_pcm_wav


def test_write_int16_pcm_wav_writes_stereo_frames(tmp_path):
    path = tmp_path / "out.wav"
    pcm = np.array([0, 1000, -1000, 2000], dtype=np.int16)

    write_int16_pcm_wav(path, pcm, channels=2, sample_rate=48000)

    with wave.open(str(path), "rb") as wf:
        assert wf.getnchannels() == 2
        assert wf.getsampwidth() == 2
        assert wf.getframerate() == 48000
        assert wf.readframes(wf.getnframes()) == pcm.tobytes()


def test_probe_wav_pcm_geometry_reads_standard_wav(tmp_path):
    from backend.audio.wav_io import probe_wav_pcm_geometry

    path = tmp_path / "probe.wav"
    pcm = np.array([1, 2, 3, 4, 5, 6], dtype=np.int16)
    write_int16_pcm_wav(path, pcm, channels=2, sample_rate=48000)
    assert probe_wav_pcm_geometry(path) == {
        "channels": 2,
        "sample_rate": 48000,
        "sample_width": 2,
        "frames": 3,
    }
