import json
from pathlib import Path

import pytest

from backend.diarization import diarization_pipeline as pipeline


def test_normalize_required_device_accepts_only_accelerators():
    assert pipeline.normalize_required_device(None) is None
    assert pipeline.normalize_required_device('') is None
    assert pipeline.normalize_required_device('auto') is None
    assert pipeline.normalize_required_device('CUDA') == 'cuda'
    assert pipeline.normalize_required_device('mps') == 'mps'
    assert pipeline.normalize_required_device('CoreML') == 'coreml'

    with pytest.raises(ValueError, match='CPU fallback is disabled'):
        pipeline.normalize_required_device('cpu')


def test_build_audio_conversion_command_targets_16khz_mono(tmp_path):
    source = tmp_path / 'meeting.opus'
    target = tmp_path / 'meeting.wav'

    assert pipeline.build_audio_conversion_command('ffmpeg', source, target) == [
        'ffmpeg',
        '-y',
        '-i',
        str(source),
        '-ac',
        '1',
        '-ar',
        '16000',
        str(target),
    ]


def test_load_transcript_segments_accepts_list_or_object(tmp_path):
    list_path = tmp_path / 'segments-list.json'
    object_path = tmp_path / 'segments-object.json'
    list_path.write_text(json.dumps([{'start': 0, 'end': 1, 'text': 'hello'}]), encoding='utf-8')
    object_path.write_text(json.dumps({'segments': [{'start': 1, 'end': 2, 'text': 'there'}]}), encoding='utf-8')

    assert pipeline.load_transcript_segments(str(list_path))[0]['text'] == 'hello'
    assert pipeline.load_transcript_segments(str(object_path))[0]['text'] == 'there'


def test_select_annotation_prefers_exclusive_output():
    result = {
        'speaker_diarization': [{'start': 0, 'end': 1, 'speaker': 'SPEAKER_00'}],
        'exclusive_speaker_diarization': [{'start': 1, 'end': 2, 'speaker': 'SPEAKER_01'}],
    }

    annotation, source = pipeline.select_annotation(result)

    assert source == 'exclusive_speaker_diarization'
    assert annotation == result['exclusive_speaker_diarization']


def test_annotation_to_speaker_segments_accepts_list_and_filters_invalid_items():
    assert pipeline.annotation_to_speaker_segments([
        {'start': 0, 'end': 2, 'speaker': 'SPEAKER_00'},
        {'start': 2, 'end': 2, 'speaker': 'SPEAKER_01'},
        {'start': 3, 'end': 4, 'speaker': ''},
    ]) == [{'start': 0.0, 'end': 2.0, 'speaker': 'SPEAKER_00'}]


def test_build_diarization_result_merges_speakers_without_transcript_leakage_in_progress():
    result = pipeline.build_diarization_result(
        audio_path='meeting.opus',
        transcript_segments=[{'start': 0, 'end': 2, 'text': 'hello'}],
        speaker_segments=[{'start': 0, 'end': 2, 'speaker': 'SPEAKER_00'}],
        model_ref='speakrs-community1-vbx',
        annotation_source='exclusive_speaker_diarization',
        device='cuda',
    )

    assert result['status'] == 'completed'
    assert result['speakerCount'] == 1
    assert result['segments'][0]['speaker'] == 'Speaker 1'
    assert result['speakerSegments'][0]['speaker'] == 'SPEAKER_00'


def test_build_diarization_result_splits_coarse_transcript_segments_by_speaker_turns():
    result = pipeline.build_diarization_result(
        audio_path='meeting.opus',
        transcript_segments=[{
            'start': 0,
            'end': 30,
            'text': 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima',
        }],
        speaker_segments=[
            {'start': 10, 'end': 20, 'speaker': 'SPEAKER_01'},
            {'start': 20, 'end': 30, 'speaker': 'SPEAKER_00'},
            {'start': 0, 'end': 10, 'speaker': 'SPEAKER_00'},
        ],
        model_ref='speakrs-community1-vbx',
        annotation_source='exclusive_speaker_diarization',
        device='coreml',
    )

    assert [segment['speaker'] for segment in result['segments']] == ['Speaker 1', 'Speaker 2', 'Speaker 1']
    assert [(segment['start'], segment['end']) for segment in result['segments']] == [(0, 10), (10, 20), (20, 30)]
    assert 'alpha' in result['segments'][0]['text']
    assert 'lima' in result['segments'][-1]['text']


def test_build_diarization_result_splits_short_text_across_longest_speaker_blocks():
    result = pipeline.build_diarization_result(
        audio_path='meeting.opus',
        transcript_segments=[{'start': 0, 'end': 30, 'text': 'yes'}],
        speaker_segments=[
            {'start': 0, 'end': 2, 'speaker': 'SPEAKER_00'},
            {'start': 2, 'end': 20, 'speaker': 'SPEAKER_01'},
            {'start': 20, 'end': 30, 'speaker': 'SPEAKER_00'},
        ],
        model_ref='speakrs-community1-vbx',
        annotation_source='exclusive_speaker_diarization',
        device='coreml',
    )

    assert result['segments'] == [{
        'start': 2,
        'end': 20,
        'text': 'yes',
        'speaker': 'Speaker 2',
    }]


def test_save_diarization_result_writes_json_sidecar(tmp_path):
    output_path = tmp_path / 'meeting.speakers.json'
    pipeline.save_diarization_result(str(output_path), {'status': 'completed', 'segments': []})

    assert json.loads(output_path.read_text(encoding='utf-8'))['status'] == 'completed'
    assert not list(tmp_path.glob('*.tmp'))


def test_emit_progress_redacts_token_values(capsys):
    pipeline.emit_progress('loading model', 'Using hf_secret_token Authorization: token ghp_secret X-Api-Key: key123 api_key=third for setup', percent=120)
    captured = capsys.readouterr()
    event = json.loads(captured.err)

    assert event == {
        'type': 'progress',
        'feature': 'diarization',
        'phase': 'loading-model',
        'message': 'Using [redacted-token] Authorization: token [redacted-token] X-Api-Key: [redacted-token] api_key=[redacted-token] for setup',
        'percent': 100.0,
    }


SPEAKERS_JSON_TOP_LEVEL_FIELDS = frozenset({
    'status',
    'model',
    'completedAt',
    'audioPath',
    'speakerCount',
    'annotationSource',
    'device',
    'speakerSegments',
    'segments',
})
SPEAKER_SEGMENT_FIELDS = frozenset({'start', 'end', 'speaker'})
MERGED_SEGMENT_FIELDS = frozenset({'start', 'end', 'text', 'speaker'})
ANNOTATION_SOURCE_VALUES = frozenset({
    'exclusive_speaker_diarization',
    'speaker_diarization',
})


def _capture_progress_phases(monkeypatch, *modules):
    phases = []
    original = pipeline.emit_progress

    def wrapped(phase, message, *, percent=None):
        phases.append(str(phase))
        return original(phase, message, percent=percent)

    for module in modules:
        monkeypatch.setattr(module, 'emit_progress', wrapped)
    return phases


def test_build_diarization_result_speakers_json_field_sets_are_pinned():
    result = pipeline.build_diarization_result(
        audio_path='meeting.opus',
        transcript_segments=[{'start': 0, 'end': 2, 'text': 'hello'}],
        speaker_segments=[{'start': 0, 'end': 2, 'speaker': 'SPEAKER_00'}],
        model_ref='speakrs-community1-vbx',
        annotation_source='exclusive_speaker_diarization',
        device='cuda',
    )

    assert set(result) == SPEAKERS_JSON_TOP_LEVEL_FIELDS
    assert result['annotationSource'] in ANNOTATION_SOURCE_VALUES
    assert result['annotationSource'] == 'exclusive_speaker_diarization'
    assert all(set(segment) == SPEAKER_SEGMENT_FIELDS for segment in result['speakerSegments'])
    assert all(MERGED_SEGMENT_FIELDS <= set(segment) for segment in result['segments'])


def test_select_annotation_source_values_are_the_sidecar_contract():
    exclusive, exclusive_source = pipeline.select_annotation({
        'exclusive_speaker_diarization': [{'start': 0, 'end': 1, 'speaker': 'SPEAKER_00'}],
        'speaker_diarization': [{'start': 0, 'end': 1, 'speaker': 'SPEAKER_01'}],
    })
    fallback, fallback_source = pipeline.select_annotation({
        'speaker_diarization': [{'start': 0, 'end': 1, 'speaker': 'SPEAKER_01'}],
    })

    assert exclusive_source == 'exclusive_speaker_diarization'
    assert fallback_source == 'speaker_diarization'
    assert {exclusive_source, fallback_source} == ANNOTATION_SOURCE_VALUES
    assert exclusive == [{'start': 0, 'end': 1, 'speaker': 'SPEAKER_00'}]
    assert fallback == [{'start': 0, 'end': 1, 'speaker': 'SPEAKER_01'}]


def test_normalize_engine_is_speakrs_only():
    assert pipeline.normalize_engine(None) == 'speakrs'
    assert pipeline.normalize_engine('') == 'speakrs'
    assert pipeline.normalize_engine('auto') == 'speakrs'
    assert pipeline.normalize_engine('SPEAKRS') == 'speakrs'
    with pytest.raises(ValueError, match='engine must be speakrs'):
        pipeline.normalize_engine('pyannote')
    with pytest.raises(ValueError, match='engine must be speakrs'):
        pipeline.normalize_engine('other')


def test_run_diarization_rejects_pyannote_engine(tmp_path):
    audio_path = tmp_path / 'meeting.wav'
    audio_path.write_text('audio', encoding='utf-8')

    with pytest.raises(ValueError, match='engine must be speakrs'):
        pipeline.run_diarization(audio_path, engine='pyannote')


def test_build_diarization_result_preserves_coreml_device():
    result = pipeline.build_diarization_result(
        audio_path='meeting.opus',
        transcript_segments=[{'start': 0, 'end': 2, 'text': 'hello'}],
        speaker_segments=[{'start': 0, 'end': 2, 'speaker': 'SPEAKER_00'}],
        model_ref='speakrs-community1-vbx',
        annotation_source='exclusive_speaker_diarization',
        device='coreml',
    )

    assert result['device'] == 'coreml'
    assert result['annotationSource'] == 'exclusive_speaker_diarization'
    assert result['model'] == 'speakrs-community1-vbx'


def test_diarize_transcript_speakrs_matches_inner_phases(monkeypatch, tmp_path):
    audio_path = tmp_path / 'meeting.wav'
    audio_path.write_text('audio', encoding='utf-8')
    segments_path = tmp_path / 'segments.json'
    segments_path.write_text(json.dumps([{'start': 0, 'end': 1, 'text': 'hello'}]), encoding='utf-8')
    output_path = tmp_path / 'meeting.speakers.json'
    phases = _capture_progress_phases(monkeypatch, pipeline)

    monkeypatch.setattr(pipeline, 'prepare_diarization_audio', lambda *_args, **_kwargs: audio_path)
    monkeypatch.setattr(
        'backend.diarization.speakrs_runner.run_speakrs_diarization',
        lambda *_args, **_kwargs: (
            pipeline.emit_progress('validating-accelerator', 'check', percent=30),
            pipeline.emit_progress('loading-model', 'load', percent=35),
            pipeline.emit_progress('running-model', 'run', percent=55),
            pipeline.emit_progress('merging-speakers', 'merge', percent=80),
            ([{'start': 0, 'end': 1, 'speaker': 'SPEAKER_00'}], 'exclusive_speaker_diarization', 'coreml'),
        )[-1],
    )

    result = pipeline.diarize_transcript(
        audio_path=str(audio_path),
        segments_json_path=str(segments_path),
        output_json=str(output_path),
        required_device='mps',
        engine='speakrs',
    )

    assert result['device'] == 'coreml'
    assert result['model'] == 'speakrs-community1-vbx'
    assert result['annotationSource'] == 'exclusive_speaker_diarization'
    assert phases == [
        'loading-transcript',
        'preparing-audio',
        'validating-accelerator',
        'loading-model',
        'running-model',
        'merging-speakers',
        'completed',
    ]


def test_validate_setup_speakrs_progress_phases_include_parent_and_inner(monkeypatch, tmp_path):
    wav_path = Path(__file__).resolve().parents[2] / 'tests' / 'fixtures' / 'speakrs-two-speaker-16k.wav'
    cli = tmp_path / 'fake_speakrs_cli.py'
    payload = json.dumps({
        'success': True,
        'device': 'cuda',
        'annotationSource': 'exclusive_speaker_diarization',
        'segments': [{'start': 0, 'end': 1, 'speaker': 'SPEAKER_00'}],
    }, separators=(',', ':'))
    cli.write_text(
        'import sys\n'
        f'print({payload!r})\n'
        'sys.exit(0)\n',
        encoding='utf-8',
    )
    monkeypatch.setenv('SPEAKRS_CLI_PATH', str(cli))
    monkeypatch.setenv('SPEAKRS_MODELS_DIR', str(tmp_path))
    monkeypatch.setenv('SPEAKRS_VALIDATE_WAV', str(wav_path))
    monkeypatch.delenv('AVANEVIS_PACKAGED', raising=False)
    monkeypatch.setattr(
        pipeline.sys,
        'argv',
        ['diarization_pipeline.py', '--validate-setup', '--engine', 'speakrs', '--require-device', 'cuda'],
    )
    phases = _capture_progress_phases(monkeypatch, pipeline)

    pipeline.main()

    assert phases == [
        'validating-runtime',
        'validating-accelerator',
        'loading-model',
        'running-model',
        'merging-speakers',
        'ready',
    ]


def test_validate_setup_speakrs_cli_path(monkeypatch, capsys):
    calls = []

    monkeypatch.setattr(
        'backend.diarization.speakrs_runner.validate_speakrs_setup',
        lambda **kwargs: calls.append(kwargs) or {'status': 'ready', 'model': 'speakrs-community1-vbx', 'device': 'cuda'},
    )
    monkeypatch.setattr(
        pipeline.sys,
        'argv',
        ['diarization_pipeline.py', '--validate-setup', '--engine', 'speakrs', '--require-device', 'cuda'],
    )

    pipeline.main()

    captured = capsys.readouterr()
    assert json.loads(captured.out) == {'status': 'ready', 'model': 'speakrs-community1-vbx', 'device': 'cuda'}
    assert calls == [{'model_ref': 'speakrs-community1-vbx', 'required_device': 'cuda'}]
