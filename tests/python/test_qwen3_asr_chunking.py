"""Tests for pure-FFmpeg Qwen3-ASR audio chunking (zero onnxruntime imports)."""

from __future__ import annotations

import shutil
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
        assert "null" not in ffmpeg_calls[0]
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
        if "null" in cmd:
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
        if "null" in cmd:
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


def _loud_and_quiet_wav(path: Path, seconds: int):
    """A loud and a quiet voice in turn, 7 seconds each: tones of a quarter of a second, with pauses at the changes."""
    np = pytest.importorskip("numpy")
    time = np.arange(seconds * 16000)
    level = np.where(time // 112000 % 2, 0.01, 0.5) * np.where(time // 4000 % 2, 0.01, 1) * (time % 112000 > 16000)
    sound = np.round(32767 * level * np.sin(time * 0.2)).astype("<i2")
    with wave.open(str(path), "wb") as out:
        out.setparams((1, 2, 16000, 0, "NONE", ""))
        out.writeframes(sound.tobytes())
    return sound


def _samples(path):
    with wave.open(str(path), "rb") as source:
        return source.readframes(source.getnframes())


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="needs FFmpeg")
@pytest.mark.parametrize("seconds", [20, 100])
def test_the_engine_hears_quiet_speech_raised_and_the_recording_stays(tmp_path, seconds):
    np = pytest.importorskip("numpy")
    from backend.transcription.evened_sound import evened
    audio = tmp_path / "recording.wav"
    sound = _loud_and_quiet_wav(audio, seconds)
    before = audio.read_bytes()
    with plan_audio_chunks(audio, ffmpeg_path=shutil.which("ffmpeg"), temp_root=tmp_path / "temp") as plan:
        plan.raise_quiet = True
        spans = []
        for chunk in iter_audio_chunks(plan):
            first = round(chunk.start_sec * 16000)
            heard = np.frombuffer(_samples(chunk.path), "<i2")
            # No sample is added or left out, so the times of the words are those of the recording.
            assert len(heard) == round(chunk.duration_sec * 16000)
            expected = evened(lambda a, b: sound[a:b], len(sound), first, first + len(heard))
            # FFmpeg finds the start of a part within one sample.
            assert np.abs(heard.astype(int) - expected).max() <= 1 or any(
                np.array_equal(heard, evened(lambda a, b: sound[a:b], len(sound), first + step, first + step + len(heard)))
                for step in (-1, 1))
            assert not np.array_equal(heard, sound[first:first + len(heard)])
            assert [path.name for path in plan.temp_dir.iterdir()] == [Path(chunk.path).name]
            spans.append((chunk.start_sec, chunk.end_sec))
        # Where the recording is cut is decided on the sound as it was recorded.
        assert spans == plan.windows
    assert audio.read_bytes() == before
    assert list((tmp_path / "temp").iterdir()) == []


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="needs FFmpeg")
def test_an_engine_that_is_off_hears_the_sound_as_recorded(tmp_path):
    audio = tmp_path / "recording.wav"
    sound = _loud_and_quiet_wav(audio, 20)
    with plan_audio_chunks(audio, ffmpeg_path=shutil.which("ffmpeg"), temp_root=tmp_path / "temp") as plan:
        assert [_samples(chunk.path) for chunk in iter_audio_chunks(plan)] == [sound.tobytes()]


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="needs FFmpeg")
def test_sound_that_cannot_be_evened_out_is_heard_as_recorded(tmp_path, monkeypatch, caplog):
    pytest.importorskip("numpy")
    from backend.transcription import evened_sound
    from backend.transcription.qwen3_asr_chunking import decode_wav_chunk
    audio = tmp_path / "recording.wav"
    _loud_and_quiet_wav(audio, 100)
    monkeypatch.setattr(evened_sound, "evened", lambda *_: 1 / 0)
    with plan_audio_chunks(audio, ffmpeg_path=shutil.which("ffmpeg"), temp_root=tmp_path / "temp") as plan:
        plan.raise_quiet = True
        for chunk in iter_audio_chunks(plan):
            plain = decode_wav_chunk(audio, tmp_path / "plain.wav", ffmpeg_path=plan.ffmpeg_path,
                                     start_sec=chunk.start_sec, duration_sec=chunk.duration_sec)
            assert _samples(chunk.path) == _samples(plain)
    assert "Quiet speech is not raised" in caplog.text


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="needs FFmpeg")
def test_a_piece_that_cannot_be_read_before_a_chunk_does_not_move_it(tmp_path):
    np = pytest.importorskip("numpy")
    from backend.transcription.qwen3_asr_chunking import decode_heard_chunk
    wav, flac = tmp_path / "recording.wav", tmp_path / "recording.flac"
    _loud_and_quiet_wav(wav, 42)
    chunking.run_program([shutil.which("ffmpeg"), "-v", "error", "-i", str(wav), str(flac)], timeout=60)
    heard = []
    for damaged in (False, True):
        if damaged:
            data = bytearray(flac.read_bytes())
            first, last = int(len(data) * 0.42), int(len(data) * 0.45)      # a second or so, close before the chunk
            data[first:last] = bytes(last - first)
            flac.write_bytes(data)
        path = decode_heard_chunk(flac, tmp_path / "chunk.wav", ffmpeg_path=shutil.which("ffmpeg"), raise_quiet=True, start_sec=20.5, duration_sec=20)
        heard.append(np.frombuffer(_samples(path), "<i2").astype(float))
    assert [len(sound) for sound in heard] == [320000, 320000]
    # The loud and quiet turns behind the damage are where they were.
    assert np.abs(heard[0][160000:] - heard[1][160000:]).max() <= 2
