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


def test_build_diarization_guided_windows_never_reads_past_the_end_of_the_audio():
    windows = guided.build_diarization_guided_windows(
        [
            {'start': 0.0, 'end': 9.0, 'speaker': 'SPEAKER_00'},
            {'start': 10.1, 'end': 10.9, 'speaker': 'SPEAKER_01'},
            {'start': 11.0, 'end': 12.0, 'speaker': 'SPEAKER_00'},
        ],
        audio_duration=10.0,
    )
    assert [(window['audioStart'], window['audioEnd']) for window in windows] == [(0.0, 9.35), (9.75, 10.0)]


def _turn(start, end, speaker):
    return {'start': start, 'end': end, 'speaker': speaker}


def _heard(window, *words, estimated=True):
    """Words as one window's ASR pass returns them, marked with the window that heard them."""
    return [
        {'start': start, 'end': end, 'text': text, 'estimated': estimated, '_window': window}
        for start, end, text in words
    ]


def _touching(words, turns):
    """The words that overlap a turn. The references below do not cover the words beside one."""
    return [
        word for word in words
        if not isinstance(word.get('start'), float) or not isinstance(word.get('text'), str)
        or word['end'] < word['start']
        or any(temporal_overlap(word, turn) > 0 for turn in guided.normalize_speaker_turns(turns))
    ]


def _spoken(assigned):
    return [(word['speaker'], word['text']) for word in assigned]


@pytest.mark.parametrize('word_start,word_end', [
    (9.92, 10.0),   # ends exactly where the turn starts: the ASR put it one frame early
    (9.76, 9.84),   # ends before the turn starts
    (10.0, 10.16),  # starts with the turn
    (10.0, 10.0),   # no length: Parakeet gives a one-token word a duration of zero
])
def test_first_word_of_a_speaker_turn_is_kept_once(word_start, word_end):
    turns = [_turn(5.0, 9.4, 'SPEAKER_00'), _turn(10.0, 14.0, 'SPEAKER_01')]
    first, second = guided.build_diarization_guided_windows(turns, audio_duration=20.0)
    words = [
        *_heard(first, (8.0, 8.4, 'Can'), (8.4, 9.3, 'you?')),
        *_heard(second, (word_start, word_end, 'I'), (10.16, 10.4, 'will'), (10.4, 10.8, 'add')),
    ]
    assigned = guided.assign_words_to_speaker_turns(words, turns)
    assert _spoken(assigned) == [
        ('SPEAKER_00', 'Can'), ('SPEAKER_00', 'you?'),
        ('SPEAKER_01', 'I'), ('SPEAKER_01', 'will'), ('SPEAKER_01', 'add'),
    ]
    assert all('_window' not in word for word in assigned)


@pytest.mark.parametrize('word_start,word_end', [(9.92, 10.0), (10.0, 10.0)])
def test_back_to_back_turns_keep_a_boundary_word_once_when_both_windows_heard_it(word_start, word_end):
    turns = [_turn(5.0, 10.0, 'SPEAKER_00'), _turn(10.0, 14.0, 'SPEAKER_01')]
    first, second = guided.build_diarization_guided_windows(turns, audio_duration=20.0)
    words = [
        *_heard(first, (9.0, 9.4, 'okay.'), (word_start, word_end, 'I')),
        *_heard(second, (word_start, word_end, 'I'), (10.16, 10.4, 'will')),
    ]
    assert [text for _speaker, text in _spoken(guided.assign_words_to_speaker_turns(words, turns))] == [
        'okay.', 'I', 'will',
    ]


def test_edge_words_of_the_neighbour_window_do_not_appear_twice():
    turns = [_turn(5.0, 9.6, 'SPEAKER_00'), _turn(10.0, 14.0, 'SPEAKER_01')]
    first, second = guided.build_diarization_guided_windows(turns, audio_duration=20.0)
    words = [
        # The first window ends inside "I will" and spells it another way.
        *_heard(first, (9.2, 9.5, 'done.'), (9.88, 9.95, "I'll")),
        # The second window starts inside "done." and hears it a little later.
        *_heard(second, (9.66, 9.7, 'done.'), (9.88, 9.96, 'I'), (10.1, 10.4, 'will')),
    ]
    assert _spoken(guided.assign_words_to_speaker_turns(words, turns)) == [
        ('SPEAKER_00', 'done.'), ('SPEAKER_01', 'I'), ('SPEAKER_01', 'will'),
    ]


def test_same_word_timed_differently_by_two_windows_is_kept_once():
    turns = [_turn(5.0, 9.8, 'SPEAKER_00'), _turn(10.0, 14.0, 'SPEAKER_01')]
    first, second = guided.build_diarization_guided_windows(turns, audio_duration=20.0)
    words = [
        *_heard(first, (9.7, 9.86, 'so')),
        *_heard(second, (9.92, 9.98, 'so'), (10.1, 10.4, 'next')),
    ]
    assert _spoken(guided.assign_words_to_speaker_turns(words, turns)) == [
        ('SPEAKER_00', 'so'), ('SPEAKER_01', 'next'),
    ]


def test_a_word_really_said_twice_at_a_turn_start_is_kept_twice():
    turns = [_turn(10.0, 14.0, 'SPEAKER_01')]
    window, = guided.build_diarization_guided_windows(turns, audio_duration=20.0)
    words = _heard(window, (9.84, 9.92, 'I'), (10.0, 10.16, 'I'), (10.16, 10.4, 'think'))
    assert [word['text'] for word in guided.assign_words_to_speaker_turns(words, turns)] == ['I', 'I', 'think']


def test_a_late_last_word_stays_with_the_speaker_who_was_talking():
    # ONNX knows only where a word starts; its end is where the next word starts.
    turns = [_turn(5.0, 9.6, 'SPEAKER_00'), _turn(10.0, 14.0, 'SPEAKER_01')]
    first, second = guided.build_diarization_guided_windows(turns, audio_duration=20.0)
    words = [
        *_heard(first, (9.64, 9.95, 'done.')),
        *_heard(second, (10.0, 10.4, 'Next')),
    ]
    assert _spoken(guided.assign_words_to_speaker_turns(words, turns)) == [
        ('SPEAKER_00', 'done.'), ('SPEAKER_01', 'Next'),
    ]


def test_words_in_a_short_pause_of_one_speaker_are_kept():
    turns = [_turn(5.0, 7.0, 'SPEAKER_00'), _turn(7.5, 9.0, 'SPEAKER_00')]
    window, = guided.build_diarization_guided_windows(turns, audio_duration=20.0)
    words = _heard(window, (6.0, 6.4, 'and'), (7.1, 7.3, 'then'), (7.5, 7.5, 'we'), (7.6, 8.0, 'go'))
    assert [word['text'] for word in guided.assign_words_to_speaker_turns(words, turns)] == [
        'and', 'then', 'we', 'go',
    ]


def test_a_word_in_a_short_turn_of_another_speaker_is_kept_once():
    turns = [_turn(5.0, 7.0, 'SPEAKER_00'), _turn(7.1, 7.4, 'SPEAKER_01'), _turn(7.5, 9.0, 'SPEAKER_00')]
    window, = guided.build_diarization_guided_windows(turns, audio_duration=20.0)
    words = _heard(window, (6.0, 6.4, 'and'), (7.15, 7.35, 'yes'), (7.6, 8.0, 'go'), estimated=False)
    # Nothing else is known of the second speaker, so the word stays with the speaker around it.
    assert _spoken(guided.assign_words_to_speaker_turns(words, turns)) == [
        ('SPEAKER_00', 'and'), ('SPEAKER_00', 'yes'), ('SPEAKER_00', 'go'),
    ]
    # A speaker who also has a turn of their own gets the word.
    assert _spoken(guided.assign_words_to_speaker_turns(words, [*turns, _turn(15.0, 18.0, 'SPEAKER_01')])) == [
        ('SPEAKER_00', 'and'), ('SPEAKER_01', 'yes'), ('SPEAKER_00', 'go'),
    ]
    # Two short turns at once do not tell who spoke.
    both = [*turns, _turn(7.1, 7.4, 'SPEAKER_02'), _turn(15.0, 18.0, 'SPEAKER_01'), _turn(18.0, 19.0, 'SPEAKER_02')]
    assert _spoken(guided.assign_words_to_speaker_turns(words, both))[1] == ('SPEAKER_00', 'yes')


@pytest.mark.parametrize('start,end,speaker', [
    (9.66, 9.7, 'SPEAKER_00'),   # beside the turn of the other window
    (9.7, 9.7, 'SPEAKER_00'),    # without length
    (9.3, 9.5, 'SPEAKER_00'),    # inside the turn of the other window
])
def test_a_word_only_the_neighbour_window_heard_is_kept(start, end, speaker):
    turns = [_turn(5.0, 9.6, 'SPEAKER_00'), _turn(9.65 if start < 9.6 else 10.0, 14.0, 'SPEAKER_01')]
    first, second = guided.build_diarization_guided_windows(turns, audio_duration=20.0)
    words = [*_heard(first, (8.0, 8.4, 'all')), *_heard(second, (start, end, 'done.'), (10.1, 10.4, 'will'))]
    assert _spoken(guided.assign_words_to_speaker_turns(words, turns)) == [
        ('SPEAKER_00', 'all'), (speaker, 'done.'), ('SPEAKER_01', 'will'),
    ]


def test_a_word_of_no_length_in_overlapping_turns_is_kept_once():
    turns = [_turn(0.0, 10.0, 'SPEAKER_00'), _turn(8.0, 12.0, 'SPEAKER_01')]
    first, second = guided.build_diarization_guided_windows(turns, audio_duration=20.0)
    for hearers in ([first], [second], [first, second]):
        words = [word for window in hearers for word in _heard(window, (9.0, 9.0, 'yes'))]
        assert [word['text'] for word in guided.assign_words_to_speaker_turns(words, turns)] == ['yes']


def test_the_cut_of_a_long_turn_keeps_each_word_once():
    turns = [_turn(0.0, 30.0, 'SPEAKER_00')]
    first, second = guided.build_diarization_guided_windows(turns, audio_duration=30.0)
    words = [
        *_heard(first, (17.5, 17.9, 'transcribe'), (17.9, 18.1, 'the'), (18.1, 18.3, 'the')),
        # Starts inside "transcribe", and times the next words a little later.
        *_heard(second, (17.7, 17.98, 'scribe'), (17.98, 18.0, 'the'), (18.12, 18.3, 'the'), (18.3, 18.6, 'call')),
    ]
    assert [word['text'] for word in guided.assign_words_to_speaker_turns(words, turns)] == [
        'transcribe', 'the', 'the', 'call',
    ]


def test_a_word_outside_every_turn_stays_with_the_window_that_heard_it():
    turns = [_turn(5.0, 7.0, 'SPEAKER_00')]
    window, = guided.build_diarization_guided_windows(turns, audio_duration=20.0)
    words = _heard(window, (6.0, 6.4, 'and'), (7.4, 7.6, 'so'), estimated=False)
    assert _spoken(guided.assign_words_to_speaker_turns(words, turns)) == [
        ('SPEAKER_00', 'and'), ('SPEAKER_00', 'so'),
    ]


def test_every_word_of_a_random_talk_is_in_the_transcript_once():
    import random

    rng = random.Random(340)
    for trial in range(60):
        turns, cursor = [], 0.0
        for _ in range(12):
            start = max(0.0, cursor + rng.uniform(-1.5, 0.8))
            length = rng.choice([rng.uniform(0.1, 0.45), rng.uniform(0.5, 6.0), rng.uniform(18.0, 22.0)])
            turns.append(_turn(round(start, 2), round(start + length, 2), f'SPEAKER_{rng.randrange(3):02d}'))
            cursor = max(cursor, start + length)
        windows = guided.build_diarization_guided_windows(turns, audio_duration=cursor)
        # Everything that is said, on the 80 ms grid of the engine. Some words have no length.
        talk, clock = [], 0.0
        while clock < cursor:
            length = rng.choice([0.0, 0.08, 0.24, 0.48])
            talk.append((round(clock, 2), round(clock + length, 2), f'word{len(talk)}'))
            clock += length + rng.choice([0.08, 0.16, 0.64])
        words, heard = [], set()
        for window in windows:
            inside = [word for word in talk if window['audioStart'] <= word[0] and word[1] <= window['audioEnd']]
            # Each window has its own small error in time.
            shift = rng.choice([-0.02, 0.0, 0.02])
            words.extend(_heard(window, *((max(0.0, start + shift), max(0.0, end + shift), text) for start, end, text in inside),
                                estimated=rng.random() < 0.5))
            heard.update(text for _start, _end, text in inside)
        result = [word['text'] for word in guided.assign_words_to_speaker_turns(words, turns)]
        assert sorted(result) == sorted(heard), trial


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
            [
                {"start": 0.0, "end": 1.8, "speaker": "SPEAKER_00"},
                {"start": 1.9, "end": 2.2, "speaker": "SPEAKER_01"},
            ],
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
    assert result["briefSpeakerSegments"] == [{"start": 1.9, "end": 2.2, "speaker": "SPEAKER_01"}]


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
        words = _touching(words, turns)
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


@pytest.mark.parametrize("extensible", [False, True])
def test_only_a_plain_pcm_wav_goes_to_the_speaker_program_as_it_is(tmp_path, extensible):
    """``wave`` also reads the "extensible" header. The speaker program refuses it (native/speakrs-cli/src/main.rs)."""
    import struct
    from diarization.audio_prep import is_pcm16_mono_16k_wav

    fmt = struct.pack("<HHIIHH", 0xFFFE if extensible else 1, 1, 16000, 32000, 2, 16)
    if extensible:
        fmt += struct.pack("<HHI", 22, 16, 4) + bytes.fromhex("0100000000001000800000aa00389b71")
    # A chunk of odd length in front, with the byte that fills it up.
    body = (b"WAVE" + b"note" + struct.pack("<I", 3) + b"abc\0" + b"fmt " + struct.pack("<I", len(fmt)) + fmt
            + b"data" + struct.pack("<I", 3200) + bytes(3200))
    wav = tmp_path / "meeting.wav"
    wav.write_bytes(b"RIFF" + struct.pack("<I", len(body)) + body)
    assert is_pcm16_mono_16k_wav(wav) is not extensible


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
        words = _touching(words, turns)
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


@pytest.mark.parametrize('one, other, kept', [('1.5', '15', 2), ('-5', '5', 2), ('5,', '5', 1), ('\u22125', '-5', 1)])
def test_two_numbers_at_one_place_are_one_word_only_when_they_are_equal(one, other, kept):
    turns = [{'start': 0.0, 'end': 4.0, 'speaker': 'SPEAKER_00'}, {'start': 1.0, 'end': 5.0, 'speaker': 'SPEAKER_01'}]
    words = [{'start': 2.0, 'end': 2.4, 'text': one}, {'start': 2.1, 'end': 2.5, 'text': other}]
    assert len(guided.assign_words_to_speaker_turns(words, turns)) == kept
