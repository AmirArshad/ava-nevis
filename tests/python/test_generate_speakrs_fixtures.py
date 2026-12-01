"""Tests for Speakrs qualification fixture generator on Python 3.13+."""

import importlib.util
import struct
from pathlib import Path


SCRIPT_PATH = Path(__file__).resolve().parents[2] / 'scripts' / 'generate-speakrs-qualification-fixtures.py'


def _load_module():
    spec = importlib.util.spec_from_file_location('generate_speakrs_qualification_fixtures', SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_resample_mono_pcm16_preserves_duration_without_audioop():
    mod = _load_module()
    src_rate = 22050
    dst_rate = 16000
    samples = [int(10000 * ((i % 20) / 19.0 - 0.5)) for i in range(src_rate)]

    pcm = mod._resample_mono_pcm16(samples, src_rate, dst_rate)

    assert len(pcm) == dst_rate * 2
    unpacked = struct.unpack(f'<{dst_rate}h', pcm)
    assert all(-32768 <= s <= 32767 for s in unpacked)
    assert mod._resample_mono_pcm16([], src_rate, dst_rate) == b''
