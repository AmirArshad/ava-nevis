"""Tests for pure-FFmpeg Qwen3-ASR audio chunking (zero onnxruntime imports)."""

from __future__ import annotations

import subprocess
import sys
import wave
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.transcription import qwen3_asr_chunking as chunking
from backend.transcription.qwen3_asr_chunking import (
    HARD_MAX_CHUNK_SEC,
    Qwen3AsrChunkingError,
    cleanup_jailed_temp_dir,
    create_jailed_temp_dir,
    iter_audio_chunks,
    parse_silencedetect_output,
    plan_audio_chunks,
    plan_chunk_windows,
)


def _write_pcm_wav(path: Path, *, duration_sec: float, sample_rate: int = 16000) -> Path:
    nframes = int(round(duration_sec * sample_rate))
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(b"\x00\x00" * nframes)
    return path


def test_no_onnxruntime_imported_by_chunking_module():
    import subprocess
    proc = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys; sys.path.insert(0, 'backend'); import backend.transcription.qwen3_asr_chunking; assert 'onnxruntime' not in sys.modules",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr or proc.stdout


def test_parse_silencedetect_output_extracts_intervals():
    stderr = """
[silencedetect @ 000001] silence_start: 12.400
[silencedetect @ 000001] silence_end: 13.100 | silence_duration: 0.700
[silencedetect @ 000001] silence_start: 38.250
[silencedetect @ 000001] silence_end: 39.000 | silence_duration: 0.750
"""
    intervals = parse_silencedetect_output(stderr)
    assert intervals == [(12.4, 13.1), (38.25, 39.0)]


def test_plan_chunk_windows_uses_silence_boundaries():
    # 65s recording with silences around 24.5s and 50.0s.
    windows = plan_chunk_windows(
        65.0,
        silences=[(10.0, 10.6), (24.0, 25.0), (49.5, 50.5)],
        max_chunk_sec=28.0,
        overlap_sec=0.5,
    )
    assert windows == [
        (0.0, 24.5),
        (24.5, 50.0),
        (50.0, 65.0),
    ]
    for start, end in windows:
        assert 0 < (end - start) <= HARD_MAX_CHUNK_SEC


def test_plan_chunk_windows_hard_splits_with_overlap_when_no_silence():
    windows = plan_chunk_windows(
        60.0,
        silences=[],
        max_chunk_sec=28.0,
        overlap_sec=0.5,
    )
    assert windows == [
        (0.0, 28.0),
        (27.5, 55.5),
        (55.0, 60.0),
    ]
    for start, end in windows:
        assert 0 < (end - start) <= 28.0 + 1e-6


def test_plan_chunk_windows_reserves_new_audio_without_losing_hard_split_overlap():
    assert plan_chunk_windows(55.6) == [(0.0, 28.0), (27.5, 51.6), (51.1, 55.6)]
    assert plan_chunk_windows(55.5) == [(0.0, 28.0), (27.5, 55.5)]


def test_plan_chunk_windows_reserves_tail_after_silence_cut():
    windows = plan_chunk_windows(56.1, silences=[(27.5, 28.0), (55.2, 55.6)])
    assert windows == [(0.0, 27.75), (27.75, 52.1), (51.6, 56.1)]


def test_plan_chunk_windows_clips_silence_to_reserved_tail_boundary():
    windows = plan_chunk_windows(60.0, silences=[(28.0, 28.0), (54.0, 59.0)])
    assert windows == [(0.0, 28.0), (28.0, 55.0), (55.0, 60.0)]


def test_plan_chunk_windows_small_custom_size_makes_progress():
    windows = plan_chunk_windows(1.1, max_chunk_sec=1, single_chunk_max_sec=1)
    assert windows == [(0.0, 1.0), (0.75, 1.1)]


def test_short_clip_produces_single_chunk_without_silencedetect(tmp_path, monkeypatch):
    audio = _write_pcm_wav(tmp_path / "short.wav", duration_sec=18.5)
    ffmpeg_bin = tmp_path / "ffmpeg.exe"
    ffmpeg_bin.write_bytes(b"fake-ffmpeg")
    temp_root = tmp_path / "temp_root"

    ffmpeg_calls = []

    def fake_run(cmd, **kwargs):
        ffmpeg_calls.append(cmd)
        # Write a valid 16kHz mono WAV to the output path (last arg).
        out_path = Path(cmd[-1])
        _write_pcm_wav(out_path, duration_sec=18.5)
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(chunking, "run_program", fake_run)

    with plan_audio_chunks(
        audio,
        ffmpeg_path=str(ffmpeg_bin),
        temp_root=temp_root,
    ) as plan:
        chunks = []
        for chunk in iter_audio_chunks(plan):
            assert Path(chunk.path).is_file()
            chunks.append(chunk)
        assert len(chunks) == 1
        assert chunks[0].index == 0
        assert chunks[0].start_sec == 0.0
        assert chunks[0].end_sec == pytest.approx(18.5, abs=1e-3)
        assert plan.temp_dir.parent == temp_root.resolve()
        # Only one decode call; silencedetect must NOT have been called.
        assert len(ffmpeg_calls) == 1
        assert "-af" not in ffmpeg_calls[0]
        assert "-ss" not in ffmpeg_calls[0]
        created_dir = plan.temp_dir

    # Context manager exit must clean up the jailed temp dir.
    assert not created_dir.exists()


def test_long_clip_silence_bounded_split_and_cleanup(tmp_path, monkeypatch):
    audio = _write_pcm_wav(tmp_path / "long.wav", duration_sec=62.0)
    ffmpeg_bin = tmp_path / "ffmpeg.exe"
    ffmpeg_bin.write_bytes(b"fake-ffmpeg")
    temp_root = tmp_path / "temp_root"

    def fake_run(cmd, **kwargs):
        if "-af" in cmd:
            return SimpleNamespace(
                returncode=0,
                stdout="",
                stderr=(
                    "[silencedetect] silence_start: 25.0\n"
                    "[silencedetect] silence_end: 26.0\n"
                    "[silencedetect] silence_start: 51.0\n"
                    "[silencedetect] silence_end: 52.0\n"
                ),
            )
        out_path = Path(cmd[-1])
        _write_pcm_wav(out_path, duration_sec=5.0)
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(chunking, "run_program", fake_run)

    plan = plan_audio_chunks(
        audio,
        ffmpeg_path=str(ffmpeg_bin),
        temp_root=temp_root,
        max_chunk_sec=28.0,
    )
    try:
        chunks = []
        for chunk in iter_audio_chunks(plan):
            assert Path(chunk.path).is_file()
            chunks.append(chunk)
        assert len(chunks) == 3
        assert [(c.start_sec, c.end_sec) for c in chunks] == [
            (0.0, 25.5),
            (25.5, 51.5),
            (51.5, 62.0),
        ]
        for chunk in chunks:
            assert chunk.duration_sec <= HARD_MAX_CHUNK_SEC
        job_dir = plan.temp_dir
    finally:
        plan.cleanup()

    assert not job_dir.exists()


def test_temp_dir_cleaned_up_when_ffmpeg_decode_fails(tmp_path, monkeypatch):
    audio = _write_pcm_wav(tmp_path / "fail.wav", duration_sec=10.0)
    ffmpeg_bin = tmp_path / "ffmpeg.exe"
    ffmpeg_bin.write_bytes(b"fake-ffmpeg")
    temp_root = tmp_path / "temp_root"

    def fake_run(cmd, **kwargs):
        return SimpleNamespace(returncode=1, stdout="", stderr="decode error")

    monkeypatch.setattr(chunking, "run_program", fake_run)

    with pytest.raises(Qwen3AsrChunkingError, match="FFmpeg failed decoding chunk"):
        with plan_audio_chunks(
            audio,
            ffmpeg_path=str(ffmpeg_bin),
            temp_root=temp_root,
        ) as plan:
            list(iter_audio_chunks(plan))

    # temp_root may exist, but no leftover per-job subdirs should remain.
    assert list(temp_root.iterdir()) == []


def test_cleanup_jailed_temp_dir_refuses_outside_root(tmp_path):
    root = tmp_path / "jail"
    outside = tmp_path / "outside"
    root.mkdir()
    outside.mkdir()
    marker = outside / "keep.txt"
    marker.write_text("safe", encoding="utf-8")

    assert cleanup_jailed_temp_dir(outside, temp_root=root) is False
    assert outside.exists()
    assert marker.exists()

    job_dir, resolved_root = create_jailed_temp_dir(temp_root=root)
    assert job_dir.exists()
    assert cleanup_jailed_temp_dir(job_dir, temp_root=resolved_root) is True
    assert not job_dir.exists()


def test_iter_audio_chunks_decodes_and_unlinks_one_chunk_at_a_time(tmp_path, monkeypatch):
    audio = _write_pcm_wav(tmp_path / "long_inc.wav", duration_sec=62.0)
    ffmpeg_bin = tmp_path / "ffmpeg.exe"
    ffmpeg_bin.write_bytes(b"fake-ffmpeg")
    temp_root = tmp_path / "temp_root"

    def fake_run(cmd, **kwargs):
        if "-af" in cmd:
            return SimpleNamespace(
                returncode=0,
                stdout="",
                stderr=(
                    "[silencedetect] silence_start: 25.0\n"
                    "[silencedetect] silence_end: 26.0\n"
                    "[silencedetect] silence_start: 51.0\n"
                    "[silencedetect] silence_end: 52.0\n"
                ),
            )
        out_path = Path(cmd[-1])
        _write_pcm_wav(out_path, duration_sec=5.0)
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(chunking, "run_program", fake_run)

    with plan_audio_chunks(
        audio,
        ffmpeg_path=str(ffmpeg_bin),
        temp_root=temp_root,
        max_chunk_sec=28.0,
    ) as plan:
        assert len(plan.windows) == 3
        # No WAV files should exist yet before iteration begins.
        assert list(plan.temp_dir.glob("*.wav")) == []

        seen_paths = []
        for chunk in iter_audio_chunks(plan):
            wav_files = list(plan.temp_dir.glob("*.wav"))
            assert wav_files == [Path(chunk.path)]
            for prev_path in seen_paths:
                assert not prev_path.exists()
            seen_paths.append(Path(chunk.path))

        assert len(seen_paths) == 3
        assert list(plan.temp_dir.glob("*.wav")) == []
        job_dir = plan.temp_dir

    assert not job_dir.exists()


def test_plan_audio_chunks_honors_cancel_check_before_silencedetect_and_cleans_up(tmp_path, monkeypatch):
    audio = _write_pcm_wav(tmp_path / "cancel_prep.wav", duration_sec=62.0)
    ffmpeg_bin = tmp_path / "ffmpeg.exe"
    ffmpeg_bin.write_bytes(b"fake-ffmpeg")
    temp_root = tmp_path / "temp_root"

    ffmpeg_calls = []

    def fake_run(cmd, **kwargs):
        ffmpeg_calls.append(cmd)
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(chunking, "run_program", fake_run)

    class _Cancelled(RuntimeError):
        pass

    check_count = 0

    def cancel_before_silencedetect():
        nonlocal check_count
        check_count += 1
        # 1st check: start, 2nd: after ffmpeg resolve, 3rd: after probe, 4th: before silencedetect
        if check_count >= 4:
            raise _Cancelled("cancelled during prep")

    with pytest.raises(_Cancelled, match="cancelled during prep"):
        plan_audio_chunks(
            audio,
            ffmpeg_path=str(ffmpeg_bin),
            temp_root=temp_root,
            cancel_check=cancel_before_silencedetect,
        )

    assert ffmpeg_calls == []
    assert list(temp_root.iterdir()) == []


def test_plan_chunk_windows_prefers_longer_sentence_pause_over_brief_later_dip():
    # Models a real recording where a 0.96s sentence-end pause at 50.36..51.32s
    # precedes a brief 0.50s mid-word hesitation at 52.35..52.85s.
    windows = plan_chunk_windows(
        104.11,
        silences=[
            (23.84, 24.60),  # 0.76s turn boundary
            (26.35, 26.85),  # 0.50s brief pause
            (50.36, 51.32),  # 0.96s sentence boundary
            (52.35, 52.85),  # 0.50s mid-word dip
            (76.71, 77.30),  # 0.59s sentence boundary
        ],
        max_chunk_sec=28.0,
    )
    assert windows == [
        (0.0, 24.22),
        (24.22, 50.84),
        (50.84, 77.005),
        (77.005, 104.11),
    ]
    for start, end in windows:
        assert 0 < (end - start) <= HARD_MAX_CHUNK_SEC
