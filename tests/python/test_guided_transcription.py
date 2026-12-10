from pathlib import Path

import pytest

from backend.diarization import guided_transcription as guided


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


def test_attach_speakers_to_caption_cues_assigns_normalized_speakers():
    from backend.diarization.speaker_segments import attach_speakers_to_caption_cues

    attached = attach_speakers_to_caption_cues(
        [
            {'startMs': 100, 'endMs': 900, 'text': 'hi'},
            {'startMs': 1100, 'endMs': 1900, 'text': 'hello'},
            {'startMs': 3000, 'endMs': 3500, 'text': 'unmatched'},
        ],
        [
            {'start': 0.0, 'end': 1.0, 'speaker': 'SPEAKER_02'},
            {'start': 1.0, 'end': 2.0, 'speaker': 'SPEAKER_00'},
        ],
    )

    assert attached == [
        {'startMs': 100, 'endMs': 900, 'text': 'hi', 'speaker': 'Speaker 2'},
        {'startMs': 1100, 'endMs': 1900, 'text': 'hello', 'speaker': 'Speaker 1'},
        {'startMs': 3000, 'endMs': 3500, 'text': 'unmatched', 'speaker': 'Unknown'},
    ]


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
