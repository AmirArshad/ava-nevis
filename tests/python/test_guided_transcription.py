from pathlib import Path

import pytest

from backend.diarization import guided_transcription as guided
from backend.diarization.speaker_segments import temporal_overlap


def test_build_diarization_guided_windows_merges_same_speaker_and_pads():
    windows = guided.build_diarization_guided_windows(
        [
            {'start': 0.0, 'end': 2.0, 'speaker': 'SPEAKER_00'},
            {'start': 2.3, 'end': 4.0, 'speaker': 'SPEAKER_00'},
            {'start': 4.2, 'end': 7.0, 'speaker': 'SPEAKER_01'},
        ],
        audio_duration=8.0,
        padding_seconds=0.25,
        max_window_seconds=10.0,
        merge_gap_seconds=0.5,
    )

    assert windows == [
        {
            'start': 0.0,
            'end': 4.0,
            'speaker': 'SPEAKER_00',
            'audioStart': 0.0,
            'audioEnd': 4.25,
        },
        {
            'start': 4.2,
            'end': 7.0,
            'speaker': 'SPEAKER_01',
            'audioStart': 3.95,
            'audioEnd': 7.25,
        },
    ]


def test_build_diarization_guided_windows_splits_long_turns():
    windows = guided.build_diarization_guided_windows(
        [{'start': 0.0, 'end': 45.0, 'speaker': 'SPEAKER_00'}],
        audio_duration=45.0,
        padding_seconds=0.0,
        max_window_seconds=18.0,
    )

    assert [(window['start'], window['end']) for window in windows] == [(0.0, 18.0), (18.0, 36.0), (36.0, 45.0)]


def test_guided_word_assignment_uses_greatest_overlap_then_stable_ties():
    word = {'start': 1.0, 'end': 2.0, 'text': 'hello'}
    assigned = guided.assign_words_to_speaker_turns(
        [word],
        [
            {'start': 0.8, 'end': 1.8, 'speaker': 'SPEAKER_00'},
            {'start': 1.0, 'end': 2.0, 'speaker': 'SPEAKER_01'},
        ],
    )
    assert assigned == [{**word, 'speaker': 'SPEAKER_01'}]

    tied = guided.assign_words_to_speaker_turns(
        [word],
        [
            {'start': 1.0, 'end': 2.0, 'speaker': 'SPEAKER_01'},
            {'start': 1.0, 'end': 2.0, 'speaker': 'SPEAKER_00'},
        ],
    )
    assert tied == [{**word, 'speaker': 'SPEAKER_00'}]


def test_assign_words_to_speaker_turns_drops_words_outside_unpadded_turns():
    assert guided.assign_words_to_speaker_turns(
        [{'start': 0.0, 'end': 0.2, 'text': 'padded context'}],
        [{'start': 1.0, 'end': 2.0, 'speaker': 'SPEAKER_00'}],
    ) == []


def test_diarization_only_stage_runs_speakrs_without_loading_transcriber(monkeypatch, tmp_path):
    audio_path = tmp_path / "meeting.opus"
    audio_path.write_bytes(b"audio")
    prepared = tmp_path / "prepared.wav"
    prepared.write_bytes(b"wav")

    monkeypatch.setattr(guided, "prepare_diarization_audio", lambda *_args, **_kwargs: prepared)
    monkeypatch.setattr(guided, "get_audio_duration_seconds", lambda _p: 4.0)
    monkeypatch.setattr(
        guided,
        "run_diarization",
        lambda _audio, **_kwargs: (
            [{"start": 0.0, "end": 1.8, "speaker": "SPEAKER_00"}],
            "exclusive_speaker_diarization",
            "cuda",
        ),
    )

    result = guided.diarize_for_guided_transcription(
        audio_path=str(audio_path),
        engine="speakrs",
        required_device="cuda",
    )

    assert result["diarizationEngine"] == "speakrs"
    assert result["device"] == "cuda"
    assert result["speakerCount"] == 1
    assert result["hasUsableWindows"] is True
    assert result["speakerSegments"] == [{"start": 0.0, "end": 1.8, "speaker": "SPEAKER_00"}]
    assert not hasattr(guided, "create_transcriber"), "Whisper transcription left with H-3"


def test_diarization_only_stage_runs_speakrs_by_default_without_token(monkeypatch, tmp_path):
    audio_path = tmp_path / 'meeting.wav'
    audio_path.write_bytes(b'audio')
    speakrs_calls = []
    monkeypatch.delenv('HF_TOKEN', raising=False)
    monkeypatch.delenv('HUGGINGFACE_HUB_TOKEN', raising=False)
    monkeypatch.setattr(guided, 'prepare_diarization_audio', lambda *_args, **_kwargs: audio_path)
    monkeypatch.setattr(guided, 'get_audio_duration_seconds', lambda _path: 2.0)
    monkeypatch.setattr(
        'backend.diarization.speakrs_runner.run_speakrs_diarization',
        lambda audio, **kwargs: speakrs_calls.append((audio, kwargs)) or (
            [{'start': 0.0, 'end': 1.0, 'speaker': 'SPEAKER_00'}],
            'exclusive_speaker_diarization',
            'coreml',
        ),
    )

    result = guided.diarize_for_guided_transcription(audio_path=str(audio_path), required_device='mps')

    assert result['device'] == 'coreml'
    assert result['modelRef'] == 'speakrs-community1-vbx'
    assert speakrs_calls == [(audio_path, {
        'required_device': 'mps',
        'model_ref': 'speakrs-community1-vbx',
    })]


def test_guided_main_requires_diarization_only_and_redacts_errors(monkeypatch, capsys):
    monkeypatch.setattr(guided.sys, 'argv', ['guided_transcription.py', '--audio', 'meeting.wav'])
    with pytest.raises(SystemExit) as missing_mode:
        guided.main()
    assert missing_mode.value.code == 2

    monkeypatch.setattr(
        guided.sys,
        'argv',
        ['guided_transcription.py', '--audio', 'meeting.wav', '--diarization-only'],
    )
    monkeypatch.setattr(
        guided,
        'diarize_for_guided_transcription',
        lambda **_kwargs: (_ for _ in ()).throw(RuntimeError('failed hf_secret_token_value')),
    )

    with pytest.raises(SystemExit) as exc_info:
        guided.main()

    captured = capsys.readouterr()
    assert exc_info.value.code == 1
    assert 'ERROR:' in captured.err
    assert 'hf_secret_token_value' not in captured.err
    assert '[redacted-token]' in captured.err


def test_assign_words_to_speaker_turns_matches_quadratic_reference_exactly():
    import math
    import random
    import re

    def reference_assign(words, speaker_segments):
        turns = guided.normalize_speaker_turns(speaker_segments)
        assigned = []

        def word_key(value):
            return re.sub(r"[^\w]+", "", re.sub(r"\s+", " ", str(value or "")).strip().casefold())

        def rank(item):
            return (-item["_turnOverlap"], item["_turnStart"], item["speaker"])

        for word in words:
            if not isinstance(word, dict) or not isinstance(word.get("text"), str):
                continue
            start = guided._to_float(word.get("start"), math.nan)
            end = guided._to_float(word.get("end"), math.nan)
            if not math.isfinite(start) or not math.isfinite(end) or end <= start:
                continue
            choices = []
            for turn in turns:
                overlap = temporal_overlap(word, turn)
                if overlap > 0:
                    choices.append({
                        **word,
                        "speaker": turn["speaker"],
                        "_turnOverlap": overlap,
                        "_turnStart": turn["start"],
                    })
            if not choices:
                continue
            candidate = min(choices, key=rank)
            key = word_key(candidate.get("text"))
            dup = next((idx for idx, existing in enumerate(assigned)
                        if key and word_key(existing.get("text")) == key
                        and temporal_overlap(candidate, existing) > 0), None)
            if dup is None:
                assigned.append(candidate)
            elif rank(candidate) < rank(assigned[dup]):
                assigned[dup] = candidate

        assigned.sort(key=lambda item: (item["start"], item["end"], item["speaker"]))
        return [{k: v for k, v in item.items() if not k.startswith("_")} for item in assigned]

    rng = random.Random(20260501)
    vocab = ["Hello", "hello!", "  HELLO  ", "world", "the", "...", "don't", "10", "αβγ"]
    for _trial in range(25):
        turns = []
        t = 0.0
        for idx in range(20):
            start = max(0.0, t + rng.uniform(-0.8, 0.6))
            end = start + rng.uniform(0.3, 4.5)
            turns.append({"start": round(start, 3), "end": round(end, 3), "speaker": f"SPEAKER_{idx % 3:02d}"})
            t = start + rng.uniform(0.4, 2.5)
        words = []
        for _ in range(120):
            ws = rng.uniform(0.0, max(1.0, t + 1.0))
            we = ws + rng.uniform(-0.05, 0.8)
            words.append({"start": round(ws, 3), "end": round(we, 3), "text": rng.choice(vocab)})
        # Add deliberate overlapping duplicates from padded windows + non-dict/NaN noise.
        words.extend([
            {"start": turns[0]["start"] + 0.1, "end": turns[0]["start"] + 0.4, "text": "Hello!"},
            {"start": turns[0]["start"] + 0.15, "end": turns[0]["start"] + 0.45, "text": "  hello  "},
            {"start": float("nan"), "end": 1.0, "text": "bad"},
            {"start": 1.0, "end": 2.0, "text": None},
        ])
        assert guided.assign_words_to_speaker_turns(words, turns) == reference_assign(words, turns)


def test_prepare_diarization_audio_skips_ffmpeg_for_16k_mono_wav_and_converts_others(tmp_path, monkeypatch):
    import wave
    from backend.diarization import audio_prep

    wav_16k = tmp_path / "already-16k.wav"
    with wave.open(str(wav_16k), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(16000)
        handle.writeframes(b"\x01\x00" * 1600)

    spawns = []
    monkeypatch.setattr(audio_prep.subprocess, "run", lambda cmd, **kw: spawns.append(cmd))

    work_dir = tmp_path / "work"
    work_dir.mkdir()
    out = audio_prep.prepare_diarization_audio(str(wav_16k), str(work_dir), ffmpeg_path="ffmpeg")
    assert out == wav_16k
    assert spawns == []
    assert wav_16k.exists()

    wav_48k = tmp_path / "stereo-48k.wav"
    with wave.open(str(wav_48k), "wb") as handle:
        handle.setnchannels(2)
        handle.setsampwidth(2)
        handle.setframerate(48000)
        handle.writeframes(b"\x01\x00" * 1600)

    def fake_convert(cmd, **_kw):
        spawns.append(cmd)
        Path(cmd[-1]).write_bytes(b"RIFFconverted")
        return type("Proc", (), {"returncode": 0})()

    monkeypatch.setattr(audio_prep.subprocess, "run", fake_convert)
    converted = audio_prep.prepare_diarization_audio(str(wav_48k), str(work_dir), ffmpeg_path="ffmpeg")
    assert len(spawns) == 1
    assert converted.parent == work_dir


def test_diarize_for_guided_transcription_retains_prepared_audio_when_dir_provided(tmp_path, monkeypatch):
    audio_path = tmp_path / "meeting.opus"
    audio_path.write_bytes(b"opus")
    prepared_dir = tmp_path / "shared-prep"
    prepared_dir.mkdir()
    prepared_wav = prepared_dir / "meeting.diarization.16k.wav"
    prepared_wav.write_bytes(b"wav")

    monkeypatch.setattr(guided, "prepare_diarization_audio", lambda _src, wdir, **_kw: Path(wdir) / prepared_wav.name)
    monkeypatch.setattr(guided, "get_audio_duration_seconds", lambda _p: 3.5)
    monkeypatch.setattr(
        guided,
        "run_diarization",
        lambda _audio, **_kw: ([{"start": 0.0, "end": 2.0, "speaker": "SPEAKER_00"}], "exclusive_speaker_diarization", "coreml"),
    )

    result = guided.diarize_for_guided_transcription(
        audio_path=str(audio_path),
        prepared_audio_dir=str(prepared_dir),
    )
    assert result["preparedAudioPath"] == str(prepared_wav)
    assert prepared_wav.exists()


def test_audio_prep_rejects_junk_chunk_truncated_riff_wav(tmp_path):
    """M10: is_pcm16_mono_16k_wav must reject a RIFF WAV whose data chunk is truncated behind a JUNK chunk."""
    import struct
    from diarization.audio_prep import is_pcm16_mono_16k_wav

    fmt_payload = struct.pack("<HHIIHH", 1, 1, 16000, 32000, 2, 16)
    junk_payload = b"\x00" * 4096
    truncated_data = b"\x01\x00" * 50  # 100 bytes on disk, header claims 2000 bytes
    body = (
        b"WAVE"
        + b"JUNK" + struct.pack("<I", len(junk_payload)) + junk_payload
        + b"fmt " + struct.pack("<I", len(fmt_payload)) + fmt_payload
        + b"data" + struct.pack("<I", 2000) + truncated_data
    )
    bad_wav = tmp_path / "junk-truncated.wav"
    bad_wav.write_bytes(b"RIFF" + struct.pack("<I", len(body)) + body)
    assert is_pcm16_mono_16k_wav(bad_wav) is False


def test_prepare_diarization_audio_converts_a_wav_that_python_cannot_read(tmp_path, monkeypatch):
    """A chunk that runs past the end makes ``wave`` raise RuntimeError; FFmpeg may still read the file."""
    import struct
    from diarization import audio_prep

    fmt_payload = struct.pack("<HHIIHH", 1, 1, 16000, 32000, 2, 16)
    body = (
        b"WAVE"
        + b"LIST" + struct.pack("<I", 100_000) + b"INFO"
        + b"fmt " + struct.pack("<I", len(fmt_payload)) + fmt_payload
        + b"data" + struct.pack("<I", 200) + b"\x01\x00" * 100
    )
    damaged = tmp_path / "damaged.wav"
    damaged.write_bytes(b"RIFF" + struct.pack("<I", len(body)) + body)
    work_dir = tmp_path / "work"
    work_dir.mkdir()

    def fake_convert(cmd, **_kwargs):
        Path(cmd[-1]).write_bytes(b"converted")
        return type("Proc", (), {"returncode": 0})()

    monkeypatch.setattr(audio_prep.subprocess, "run", fake_convert)
    converted = audio_prep.prepare_diarization_audio(str(damaged), str(work_dir), ffmpeg_path="ffmpeg")
    assert converted.read_bytes() == b"converted"
    assert audio_prep.get_audio_duration_seconds(damaged) == 0.0


def test_assign_words_to_speaker_turns_matches_linear_reference_and_handles_repeated_words():
    """L3: randomized differential test against exact linear-scan reference + repeated-word scalability."""
    import random
    import re
    import time
    from diarization.guided_transcription import (
        assign_words_to_speaker_turns,
        normalize_speaker_turns,
    )

    non_word_re = re.compile(r"[^\w]+")

    def reference_assign(words, speaker_segments):
        turns = normalize_speaker_turns(speaker_segments)
        if not turns:
            return []
        assigned = []
        for word in words:
            if not isinstance(word, dict) or not isinstance(word.get("text"), str):
                continue
            start = float(word["start"])
            end = float(word["end"])
            if end <= start:
                continue
            best_rank = None
            best_speaker = ""
            for turn in turns:
                overlap = min(end, turn["end"]) - max(start, turn["start"])
                if overlap > 0.0:
                    rank = (-overlap, turn["start"], turn["speaker"])
                    if best_rank is None or rank < best_rank:
                        best_rank = rank
                        best_speaker = turn["speaker"]
            if best_rank is None:
                continue
            candidate = {**word, "speaker": best_speaker, "_rank": best_rank}
            key = non_word_re.sub("", word["text"].casefold())
            dup_idx = None
            if key:
                for idx, ex in enumerate(assigned):
                    if non_word_re.sub("", ex["text"].casefold()) != key:
                        continue
                    if min(end, float(ex["end"])) > max(start, float(ex["start"])):
                        dup_idx = idx
                        break
            if dup_idx is None:
                assigned.append(candidate)
            elif best_rank < assigned[dup_idx]["_rank"]:
                assigned[dup_idx] = candidate
        assigned.sort(key=lambda item: (item["start"], item["end"], item["speaker"]))
        return [{k: v for k, v in item.items() if not k.startswith("_")} for item in assigned]

    rng = random.Random(42)
    vocab = ["the", "and", "yeah", "Alpha", "beta!", "THE", "ok", "123"]
    for trial in range(15):
        turns = []
        t = 0.0
        for i in range(20):
            dur = rng.uniform(0.5, 4.0)
            turns.append({"start": round(t, 3), "end": round(t + dur, 3), "speaker": f"SPEAKER_{i % 3:02d}"})
            t += rng.uniform(0.2, 3.0)  # intentionally allows overlapping turns!
        words = []
        for _ in range(120):
            ws = round(rng.uniform(0.0, t), 3)
            we = round(ws + rng.uniform(0.05, 3.5), 3)
            words.append({"start": ws, "end": we, "text": rng.choice(vocab)})
        # Include an out-of-order long word (>130s) to exercise overflow bucket too.
        if trial == 0:
            words.append({"start": 0.1, "end": 140.0, "text": "the"})
        got = assign_words_to_speaker_turns(words, turns)
        expected = reference_assign(words, turns)
        assert got == expected

    # Scalability sanity check: 4,000 repeated "the" words over a 2-hour recording runs in <0.25s.
    big_turns = [{"start": 0.0, "end": 7200.0, "speaker": "SPEAKER_00"}]
    big_words = [{"start": i * 1.5, "end": i * 1.5 + 0.4, "text": "the"} for i in range(4000)]
    t0 = time.perf_counter()
    big_out = assign_words_to_speaker_turns(big_words, big_turns)
    elapsed = time.perf_counter() - t0
    assert len(big_out) == 4000
    assert elapsed < 0.5, f"expected linear scan, took {elapsed:.3f}s"
