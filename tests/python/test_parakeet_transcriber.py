import json
import math
import shutil
import wave
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.transcription.evened_engines import EVENED_OUT
from backend.transcription.parakeet_mlx import MetalParakeet
from backend.transcription.parakeet_transcriber import ParakeetTranscriber
from backend.transcription.parakeet_segments import InvalidParakeetOutput


class FakeAdapter:
    device = 'metal'

    def __init__(self, invalid=False):
        self.calls = []
        self.invalid = invalid

    def transcribe_window(self, pcm, *, input_start, input_end):
        self.calls.append((len(pcm), input_start, input_end))
        if self.invalid:
            raise InvalidParakeetOutput('bad timestamp')
        return [{'start': input_start + .5, 'end': input_start + .7, 'text': 'hello'}]


def test_bounded_transcription_and_complete_output(tmp_path):
    fake = FakeAdapter()
    transcriber = ParakeetTranscriber(model_dir='unused', adapter_id='parakeet-mlx-metal-v1',
                                     ffmpeg='ffmpeg', artifact_revision='pin', runtime_lock_id='lock')
    transcriber.adapter = fake
    transcriber._duration = lambda _: 37.0
    transcriber._decode = lambda audio, start, end: bytes(int((end-start)*16000)*2)
    audio = tmp_path / 'meeting.opus'
    output = tmp_path / 'meeting.md'
    result = transcriber.transcribe_file(str(audio), str(output))
    assert len(fake.calls) == 3
    assert max(call[0] for call in fake.calls) <= 18.7 * 16000 * 2
    assert result['device'] == 'metal'
    assert result['computeType'] == 'float32'
    assert result['modelId'] == 'parakeet-tdt-0.6b-v3'
    assert result['duration'] == 37
    assert len(result['segments']) == 3
    assert 'Parakeet v3' in output.read_text()


def test_invalid_chunk_never_publishes_output(tmp_path):
    transcriber = ParakeetTranscriber(model_dir='unused', adapter_id='parakeet-mlx-metal-v1', ffmpeg='ffmpeg')
    transcriber.adapter = FakeAdapter(invalid=True)
    transcriber._duration = lambda _: 5
    transcriber._decode = lambda *args: b'\0' * 1000
    output = tmp_path / 'candidate.md'
    with pytest.raises(InvalidParakeetOutput):
        transcriber.transcribe_file('audio.opus', str(output))
    assert not output.exists()


def test_missing_local_mlx_files_fail_before_import(tmp_path):
    with pytest.raises(FileNotFoundError, match='PARAKEET_ARTIFACT_INVALID'):
        MetalParakeet(str(tmp_path)).load_model()


def test_empty_result_has_explicit_markdown(tmp_path):
    transcriber = ParakeetTranscriber(model_dir='unused', adapter_id='parakeet-mlx-metal-v1', ffmpeg='ffmpeg')
    transcriber.adapter = SimpleNamespace(device='metal', transcribe_window=lambda *args, **kwargs: [])
    transcriber._duration = lambda _: 1.0
    transcriber._decode = lambda *args: b'\0' * 32000
    output = tmp_path / 'candidate.md'
    result = transcriber.transcribe_file('audio.opus', str(output))
    assert result['segments'] == []
    assert result['text'] == ''
    assert 'No speech transcribed.' in output.read_text()


@pytest.mark.parametrize('adapter_id', ['parakeet-mlx-metal-v1', 'parakeet-onnx-cpu-v1'])
@pytest.mark.parametrize('recorded_at, dated', [
    ('2026-07-09T23:30:05.123456', '2026-07-09 23:30:05'), ('', None), ('unknown', None),
])
def test_the_date_line_is_the_date_of_the_recording(tmp_path, monkeypatch, capsys, adapter_id, recorded_at, dated):
    from datetime import datetime

    from backend.transcription import parakeet_transcriber
    monkeypatch.setattr(ParakeetTranscriber, 'load_model', lambda self: setattr(self, 'adapter', FakeAdapter()))
    monkeypatch.setattr(ParakeetTranscriber, '_duration', lambda self, _: 1.0)
    monkeypatch.setattr(ParakeetTranscriber, '_decode', lambda self, *args: b'\0' * 32000)
    before = datetime.now().replace(microsecond=0)
    lines = []
    for attempt in ('first', 'retry'):
        output = tmp_path / f'{attempt}.md'
        assert parakeet_transcriber.main([
            '--file', 'audio.opus', '--output', str(output), '--model-dir', 'unused', '--adapter-id', adapter_id,
            '--artifact-revision', 'pin', '--runtime-lock-id', 'lock', '--ffmpeg', 'ffmpeg', f'--recorded-at={recorded_at}',
        ]) == 0
        lines += [line for line in output.read_text(encoding='utf-8').splitlines() if line.startswith('**Date:**')]
    capsys.readouterr()
    if dated:
        assert lines == [f'**Date:** {dated}'] * 2
    else:
        # As before: the time of the transcription.
        assert before <= datetime.strptime(lines[0], '**Date:** %Y-%m-%d %H:%M:%S') <= datetime.now()


def test_guided_turns_retain_speakers_in_the_candidate(tmp_path):
    transcriber = ParakeetTranscriber(model_dir='unused', adapter_id='parakeet-mlx-metal-v1', ffmpeg='ffmpeg')
    transcriber.adapter = FakeAdapter()
    transcriber._duration = lambda _: 5.0
    transcriber._decode = lambda *args: b'\0' * 32000
    output = tmp_path / 'guided-candidate.md'

    result = transcriber.transcribe_file(
        'audio.opus', str(output), guided_turns={
            'speakerSegments': [{'start': 1.0, 'end': 3.0, 'speaker': 'SPEAKER_00'}],
            'speakerCount': 1,
            'modelRef': 'speakrs-community1-vbx',
            'annotationSource': 'exclusive_speaker_diarization',
            'device': 'cuda',
        },
    )

    assert result['segments'] == [{'start': 1.15, 'end': 1.35, 'text': 'hello', 'speaker': 'Speaker 1'}]
    assert result['diarization']['speakerSegments'][0]['speaker'] == 'SPEAKER_00'
    assert '**Speaker 1:**' in output.read_text()
    assert '\nhello\n' in output.read_text()


def test_guided_transcript_keeps_the_first_word_of_a_speaker_turn(tmp_path):
    from backend.transcription.parakeet_segments import token_words

    # Token starts as the ONNX engine reports them, on its 80 ms grid. "I" starts one step
    # before the turn, and the padded windows of both speakers hear it.
    tokens = [(8.0, ' Can'), (8.48, ' you'), (8.96, ' help?'), (9.92, ' I'), (10.0, ' will'),
              (10.4, ' add'), (10.8, ' it.')]

    class OnnxLikeAdapter:
        device = 'cpu'

        def transcribe_window(self, _pcm, *, input_start, input_end):
            return token_words(
                [{'text': text, 'start': start - input_start} for start, text in tokens
                 if input_start <= start < input_end],
                input_start=input_start, input_end=input_end, starts_only=True)

    transcriber = ParakeetTranscriber(model_dir='unused', adapter_id='parakeet-onnx-cpu-v1', ffmpeg='ffmpeg')
    transcriber.adapter = OnnxLikeAdapter()
    transcriber._duration = lambda _: 15.0
    transcriber._decode = lambda *args: b'\0' * 32000
    output = tmp_path / 'guided.md'
    turns = {'speakerSegments': [
        {'start': 7.9, 'end': 9.6, 'speaker': 'SPEAKER_00'},
        {'start': 10.04, 'end': 12.0, 'speaker': 'SPEAKER_01'},
    ]}

    result = transcriber.transcribe_file('audio.opus', str(output), guided_turns=turns)

    assert [(item['speaker'], item['text']) for item in result['segments']] == [
        ('Speaker 1', 'Can you help?'), ('Speaker 2', 'I will add it.'),
    ]
    assert [cue['text'] for cue in result['captionCues']] == ['Can you help?', 'I will add it.']
    assert '\nI will add it.\n' in output.read_text()
    assert '_window' not in json.dumps(result)

    # A short turn of the second speaker between two turns of the first one is too short to
    # transcribe on its own. Its word stays in the transcript, with the speaker around it.
    turns = {
        'speakerSegments': [
            {'start': 7.9, 'end': 9.8, 'speaker': 'SPEAKER_00'},
            {'start': 10.3, 'end': 12.0, 'speaker': 'SPEAKER_00'},
        ],
        'briefSpeakerSegments': [{'start': 9.85, 'end': 10.2, 'speaker': 'SPEAKER_01'}],
    }
    result = transcriber.transcribe_file('audio.opus', guided_turns=turns)
    assert result['text'] == 'Can you help? I will add it.'


@pytest.mark.parametrize('guided', [False, True])
def test_a_word_at_a_window_border_is_neither_doubled_nor_lost(guided):
    # What Parakeet v3 heard in a recording of 36 s and more: at the end of a window it times a word too
    # early, at the start too late, and garbles the word that is cut off. "no, no" was said twice.
    windows = {
        0.0: [(17.1, ' two'), (17.5, ' different'), (17.75, ' as'), (17.9, ' shape')],
        17.65: [(17.85, ' different'), (18.1, ' as'), (18.4, ' shared'), (18.9, ' knowledge'),
                (35.5, ' no'), (35.9, ' no')],
        35.65: [(36.2, ' no'), (36.6, ' thanks')],
    }

    class Adapter:
        device = 'cpu'

        def transcribe_window(self, _pcm, *, input_start, input_end):
            from backend.transcription.parakeet_segments import token_words
            heard = next(words for start, words in windows.items() if start == pytest.approx(input_start))
            return token_words([{'text': text, 'start': start - input_start} for start, text in heard],
                               input_start=input_start, input_end=input_end, starts_only=True)

    transcriber = ParakeetTranscriber(model_dir='unused', adapter_id='parakeet-onnx-cpu-v1', ffmpeg='ffmpeg')
    transcriber.adapter = Adapter()
    transcriber._duration = lambda _: 40.0
    transcriber._decode = lambda *args: b'\0' * 32000
    turns = {'speakerSegments': [{'start': 0.0, 'end': 40.0, 'speaker': 'SPEAKER_00'}]} if guided else None

    result = transcriber.transcribe_file('audio.opus', save_markdown=False, guided_turns=turns)

    assert result['text'] == 'two different as shared knowledge no no thanks'
    assert 'no no thanks' in ' '.join(cue['text'] for cue in result['captionCues'])


@pytest.mark.parametrize('guided', [False, True])
@pytest.mark.parametrize('left, right, text', [
    ('1.5', '15', 'pay 1.5 15 today'), ('-5', '5', 'pay -5 5 today'), ('1,500', '1.500', 'pay 1,500 1.500 today'),
    ('1.5', '1.5,', 'pay 1.5 today'), ('-5', '\u22125', 'pay -5 today'),
])
def test_two_windows_that_heard_different_numbers_keep_both(guided, left, right, text):
    class Adapter:
        device = 'metal'

        def transcribe_window(self, _pcm, *, input_start, input_end):
            heard = [('pay', 17.68), (left, 17.84)] if input_start < 1 else [(right, 18.08), ('today', 18.4)]
            return [{'text': word, 'start': start, 'end': start + .1} for word, start in heard]

    transcriber = ParakeetTranscriber(model_dir='unused', adapter_id='parakeet-mlx-metal-v1', ffmpeg='ffmpeg')
    transcriber.adapter = Adapter()
    transcriber._duration = lambda _: 24.0
    transcriber._decode = lambda *args: b'\0' * 32000
    turns = {'speakerSegments': [{'start': 0.0, 'end': 24.0, 'speaker': 'SPEAKER_00'}]} if guided else None
    result = transcriber.transcribe_file('audio.opus', guided_turns=turns)
    assert result['text'] == text
    assert ' '.join(cue['text'] for cue in result['captionCues']) == text


def test_guided_turns_without_usable_windows_do_not_load_parakeet(monkeypatch):
    transcriber = ParakeetTranscriber(model_dir='unused', adapter_id='parakeet-mlx-metal-v1', ffmpeg='ffmpeg')
    transcriber._duration = lambda _: 5.0
    monkeypatch.setattr(transcriber, 'load_model', lambda: pytest.fail('must not load for empty guidance'))

    with pytest.raises(RuntimeError, match='PARAKEET_GUIDED_NO_WINDOWS'):
        transcriber.transcribe_file('audio.opus', guided_turns={
            'speakerSegments': [{'start': 1.0, 'end': 1.2, 'speaker': 'SPEAKER_00'}],
        })


def test_onnx_token_count_mismatch_fails_closed():
    from backend.transcription.parakeet_onnx import CudaParakeet
    adapter = CudaParakeet('unused')
    adapter.model = SimpleNamespace(recognize=lambda *args, **kwargs: [
        SimpleNamespace(start=0.0, end=1.0, tokens=[' hello'], timestamps=[]),
    ])
    with pytest.raises(InvalidParakeetOutput, match='differ'):
        adapter.transcribe_window(b'\0' * 32000, input_start=0, input_end=1)


def test_cuda_loader_uses_the_pinned_onnx_asr_api(monkeypatch, tmp_path):
    import sys
    from types import ModuleType

    from backend.transcription.parakeet_onnx import CudaParakeet

    calls = []

    class Session:
        def get_providers(self):
            return ['CUDAExecutionProvider']

        def run(self, *_args, **_kwargs):
            return []

        def disable_fallback(self):
            calls.append(('disable_fallback',))

    class Model:
        def __init__(self):
            self.asr = SimpleNamespace(_encoder=Session(), _decoder_joint=Session())

        def with_vad(self, vad, **kwargs):
            self.vad = SimpleNamespace(_model=vad)
            calls.append(('with_vad', kwargs))
            return self

        def with_timestamps(self):
            calls.append(('with_timestamps',))
            return self

    vad = Session()
    model = Model()
    onnx_asr = ModuleType('onnx_asr')

    def load_vad(model_name='silero', path=None, *, quantization=None,
                 sess_options=None, providers=None, provider_options=None):
        calls.append(('load_vad', model_name, path, providers))
        return vad

    def load_model(model_name, path=None, *, quantization=None, sess_options=None,
                   providers=None, provider_options=None, cpu_preprocessing=None,
                   asr_config=None, preprocessor_config=None, resampler_config=None):
        calls.append(('load_model', model_name, path, providers))
        return model

    onnx_asr.load_vad = load_vad
    onnx_asr.load_model = load_model
    onnxruntime = ModuleType('onnxruntime')
    onnxruntime.__file__ = str(tmp_path / 'runtime' / 'onnxruntime' / '__init__.py')
    onnxruntime.get_available_providers = lambda: ['CUDAExecutionProvider']
    monkeypatch.setitem(sys.modules, 'onnx_asr', onnx_asr)
    monkeypatch.setitem(sys.modules, 'onnxruntime', onnxruntime)
    from backend.transcription import parakeet_bootstrap
    verified = []
    monkeypatch.setattr(parakeet_bootstrap, 'verify_linux_cuda_library_sources',
                        lambda root, **_kwargs: verified.append(root))

    adapter = CudaParakeet(str(tmp_path / 'model'), str(tmp_path / 'vad'))
    adapter.load_model()
    assert verified == [str((tmp_path / 'runtime').resolve())]

    assert calls[:3] == [
        ('load_vad', 'silero', str(tmp_path / 'vad'), ['CUDAExecutionProvider']),
        ('load_model', 'nemo-parakeet-tdt-0.6b-v3', str(tmp_path / 'model'), ['CUDAExecutionProvider']),
        ('with_vad', {
            'batch_size': 1,
            'threshold': .5,
            'neg_threshold': .35,
            'min_speech_duration_ms': 250,
            'min_silence_duration_ms': 500,
            'max_speech_duration_s': 20,
            'speech_pad_ms': 30,
        }),
    ]
    assert adapter.model is model
    assert calls.count(('disable_fallback',)) == 3


def test_cuda_loader_fails_closed_when_cuda_libraries_load_from_outside_the_pinned_runtime(monkeypatch, tmp_path):
    import sys
    from types import ModuleType

    from backend.transcription import parakeet_bootstrap
    from backend.transcription.parakeet_onnx import CudaParakeet

    class Session:
        def get_providers(self):
            return ['CUDAExecutionProvider']

        def disable_fallback(self):
            pass

    class Model:
        asr = SimpleNamespace(_encoder=Session(), _decoder_joint=Session())

        def with_vad(self, vad, **_kwargs):
            self.vad = SimpleNamespace(_model=vad)
            return self

        def with_timestamps(self):
            return self

    onnx_asr = ModuleType('onnx_asr')
    onnx_asr.load_vad = lambda *args, **kwargs: Session()
    onnx_asr.load_model = lambda *args, **kwargs: Model()
    onnxruntime = ModuleType('onnxruntime')
    onnxruntime.__file__ = str(tmp_path / 'runtime' / 'onnxruntime' / '__init__.py')
    onnxruntime.get_available_providers = lambda: ['CUDAExecutionProvider', 'CPUExecutionProvider']
    monkeypatch.setitem(sys.modules, 'onnx_asr', onnx_asr)
    monkeypatch.setitem(sys.modules, 'onnxruntime', onnxruntime)

    def reject(_root, **_kwargs):
        raise RuntimeError('PARAKEET_GPU_UNAVAILABLE: /opt/cuda/lib64/libcudart.so.13')

    monkeypatch.setattr(parakeet_bootstrap, 'verify_linux_cuda_library_sources', reject)
    adapter = CudaParakeet(str(tmp_path / 'model'), str(tmp_path / 'vad'))
    with pytest.raises(RuntimeError, match='^PARAKEET_GPU_UNAVAILABLE$'):
        adapter.load_model()
    assert adapter.model is None


def test_cuda_parakeet_rechecks_linux_maps_after_first_inference_for_lazy_cudnn(tmp_path, monkeypatch):
    import sys
    from types import ModuleType
    from backend.transcription import parakeet_bootstrap
    from backend.transcription.parakeet_onnx import CudaParakeet

    class Session:
        def get_providers(self):
            return ['CUDAExecutionProvider', 'CPUExecutionProvider']

        def run(self, *_args, **_kwargs):
            return []

        def disable_fallback(self):
            pass

    class Model:
        asr = SimpleNamespace(_encoder=Session(), _decoder_joint=Session())

        def with_vad(self, vad, **kwargs):
            self.vad = SimpleNamespace(_model=vad)
            return self

        def with_timestamps(self):
            return self

        def recognize(self, _audio, sample_rate=16000):
            return [SimpleNamespace(tokens=['▁hi'], timestamps=[0.0], start=0.0, end=0.5)]

    onnx_asr = ModuleType('onnx_asr')
    onnx_asr.load_vad = lambda *args, **kwargs: Session()
    onnx_asr.load_model = lambda *args, **kwargs: Model()
    onnxruntime = ModuleType('onnxruntime')
    onnxruntime.__file__ = str(tmp_path / 'runtime' / 'onnxruntime' / '__init__.py')
    onnxruntime.get_available_providers = lambda: ['CUDAExecutionProvider', 'CPUExecutionProvider']
    monkeypatch.setitem(sys.modules, 'onnx_asr', onnx_asr)
    monkeypatch.setitem(sys.modules, 'onnxruntime', onnxruntime)

    calls = []

    def check_maps(_root, **_kwargs):
        calls.append('check')
        if len(calls) == 2:
            raise RuntimeError('PARAKEET_GPU_UNAVAILABLE: /usr/lib/libcudnn_cnn.so.9')

    monkeypatch.setattr(parakeet_bootstrap, 'verify_linux_cuda_library_sources', check_maps)
    adapter = CudaParakeet(str(tmp_path / 'model'), str(tmp_path / 'vad'))
    adapter.load_model()
    assert len(calls) == 1
    with pytest.raises(RuntimeError, match='^PARAKEET_GPU_UNAVAILABLE$'):
        adapter.transcribe_window(b'\x00\x00' * 160, input_start=0.0, input_end=1.0)
    assert len(calls) == 2


def test_duration_uses_bundled_ffmpeg_when_ffprobe_is_absent(monkeypatch):
    from backend.transcription import parakeet_transcriber as module
    calls = []
    monkeypatch.setattr(module.shutil, 'which', lambda _: None)
    monkeypatch.setattr(module.subprocess, 'run', lambda args, **kwargs: (
        calls.append(args) or SimpleNamespace(stderr='Duration: 00:00:37.25, start: 0.0')
    ))
    transcriber = ParakeetTranscriber(model_dir='unused', adapter_id='parakeet-mlx-metal-v1',
                                     ffmpeg='/bundle/bin/ffmpeg')
    assert transcriber._duration('meeting.opus') == 37.25
    assert calls[0][0] == '/bundle/bin/ffmpeg'


def test_metal_loader_uses_local_config_weights_float32_and_gpu(tmp_path, monkeypatch):
    import sys
    from types import ModuleType
    model_dir = tmp_path / 'model'
    model_dir.mkdir()
    (model_dir / 'config.json').write_text('{"target":"pinned"}', encoding='utf-8')
    (model_dir / 'model.safetensors').write_bytes(b'pinned-weights')
    events = []

    class Array:
        def __init__(self, value=4):
            self.value = value

        def sum(self):
            return self

        def astype(self, dtype):
            events.append(('cast', dtype))
            return self

        def __float__(self):
            return float(self.value)

    class Model:
        def load_weights(self, path):
            events.append(('weights', path))

        def parameters(self):
            return {'weight': Array()}

        def update(self, params):
            events.append(('update', params))

    core = ModuleType('mlx.core')
    core.gpu = object()
    core.float32 = object()
    core.metal = SimpleNamespace(is_available=lambda: True)
    core.set_default_device = lambda device: events.append(('device', device))
    core.ones = lambda shape, dtype: Array()
    core.eval = lambda *values: events.append(('eval', len(values)))
    mlx = ModuleType('mlx')
    mlx.core = core
    utils = ModuleType('mlx.utils')
    utils.tree_flatten = lambda params: list(params.items())
    utils.tree_unflatten = dict
    parakeet = ModuleType('parakeet_mlx')
    parakeet_utils = ModuleType('parakeet_mlx.utils')
    parakeet_utils.from_config = lambda config: (events.append(('config', config)) or Model())
    for name, module in [('mlx', mlx), ('mlx.core', core), ('mlx.utils', utils),
                         ('parakeet_mlx', parakeet), ('parakeet_mlx.utils', parakeet_utils)]:
        monkeypatch.setitem(sys.modules, name, module)
    adapter = MetalParakeet(str(model_dir))
    adapter.load_model()
    assert ('device', core.gpu) in events
    assert ('config', {'target': 'pinned'}) in events
    assert ('weights', str(model_dir / 'model.safetensors')) in events
    assert ('cast', core.float32) in events
    assert adapter.model is not None


def test_parakeet_transcribe_file_writes_hash_bound_word_captions_and_speaker_runs(tmp_path):
    from backend.transcription.captions import hash_transcript_text, validate_captions_payload

    class MultiSpeakerWordAdapter:
        device = 'cuda'

        def transcribe_window(self, _pcm, *, input_start, input_end):
            if input_start < 1.0:
                return [
                    {'start': 0.2, 'end': 0.6, 'text': 'Hello'},
                    {'start': 0.7, 'end': 1.1, 'text': 'team'},
                ]
            return [
                {'start': 2.6, 'end': 3.0, 'text': 'Second'},
                {'start': 3.1, 'end': 3.6, 'text': 'turn'},
            ]

    transcriber = ParakeetTranscriber(
        model_dir='unused',
        adapter_id='parakeet-onnx-linux-cuda-v1',
        ffmpeg='ffmpeg',
        artifact_revision='pin',
        runtime_lock_id='lock',
    )
    transcriber.adapter = MultiSpeakerWordAdapter()
    transcriber._duration = lambda _: 4.5
    transcriber._decode = lambda _audio, start, end: bytes(int((end - start) * 16000) * 2)

    output_md = tmp_path / 'guided-parakeet.md'
    captions_json = tmp_path / 'guided-parakeet.captions.json'
    result = transcriber.transcribe_file(
        'audio.opus',
        str(output_md),
        guided_turns={
            'speakerSegments': [
                {'start': 0.0, 'end': 1.5, 'speaker': 'SPEAKER_00'},
                {'start': 2.4, 'end': 4.0, 'speaker': 'SPEAKER_01'},
            ],
            'speakerCount': 2,
            'modelRef': 'speakrs-community1-vbx',
            'annotationSource': 'exclusive_speaker_diarization',
            'device': 'cuda',
        },
        captions_output_path=str(captions_json),
    )

    assert result['captionEngine'] == 'parakeet'
    assert result['captionTimingPrecision'] == 'word'
    assert result['captions_file'] == str(captions_json)
    assert result['captionCues'] == [
        {'startMs': 200, 'endMs': 1100, 'text': 'Hello team', 'speaker': 'Speaker 1'},
        {'startMs': 2600, 'endMs': 3600, 'text': 'Second turn', 'speaker': 'Speaker 2'},
    ]
    payload = json.loads(captions_json.read_text(encoding='utf-8'))
    expected_hash = hash_transcript_text(output_md.read_text(encoding='utf-8'))
    assert payload['engine'] == 'parakeet'
    assert payload['timingPrecision'] == 'word'
    assert payload['sourceTranscriptHash'] == expected_hash
    assert validate_captions_payload(payload, expected_transcript_hash=expected_hash, require_non_empty=True) == (True, None)


def test_parakeet_unguided_writes_hash_bound_word_captions(tmp_path):
    from backend.transcription.captions import hash_transcript_text, validate_captions_payload

    transcriber = ParakeetTranscriber(
        model_dir='unused',
        adapter_id='parakeet-mlx-metal-v1',
        ffmpeg='ffmpeg',
        artifact_revision='pin',
        runtime_lock_id='lock',
    )
    transcriber.adapter = FakeAdapter()
    transcriber._duration = lambda _: 2.0
    transcriber._decode = lambda _audio, start, end: bytes(int((end - start) * 16000) * 2)

    output_md = tmp_path / 'unguided.md'
    captions_json = tmp_path / 'unguided.captions.json'
    result = transcriber.transcribe_file(
        'audio.opus',
        str(output_md),
        captions_output_path=str(captions_json),
    )

    assert result['captionEngine'] == 'parakeet'
    assert result['captionTimingPrecision'] == 'word'
    assert result['captions_file'] == str(captions_json)
    assert result['captionCues'] == [{'startMs': 500, 'endMs': 700, 'text': 'hello'}]
    payload = json.loads(captions_json.read_text(encoding='utf-8'))
    expected_hash = hash_transcript_text(output_md.read_text(encoding='utf-8'))
    assert validate_captions_payload(payload, expected_transcript_hash=expected_hash, require_non_empty=True) == (True, None)


def test_interrupted_transcript_write_leaves_the_old_file(tmp_path, monkeypatch):
    from backend.transcription import captions

    transcriber = ParakeetTranscriber(
        model_dir='unused',
        adapter_id='parakeet-mlx-metal-v1',
        ffmpeg='ffmpeg',
        artifact_revision='pin',
        runtime_lock_id='lock',
    )
    transcriber.adapter = FakeAdapter()
    transcriber._duration = lambda _: 2.0
    transcriber._decode = lambda _audio, start, end: bytes(int((end - start) * 16000) * 2)

    def stop(_fd):
        raise OSError('disk full')

    monkeypatch.setattr(captions.os, 'fsync', stop)
    output_md = tmp_path / 'weekly.md'
    output_md.write_text('old', encoding='utf-8')
    with pytest.raises(OSError, match='disk full'):
        transcriber.transcribe_file('audio.opus', str(output_md))
    assert output_md.read_text(encoding='utf-8') == 'old'
    assert list(tmp_path.iterdir()) == [output_md]


def test_cpu_loader_uses_int8_and_cpu_execution_provider(monkeypatch, tmp_path):
    import sys
    from types import ModuleType

    from backend.transcription.parakeet_onnx import CpuParakeet

    calls = []

    class Session:
        def get_providers(self):
            return ['CPUExecutionProvider']

        def run(self, *_args, **_kwargs):
            return []

        def disable_fallback(self):
            calls.append(('disable_fallback',))

    class Model:
        def __init__(self):
            self.asr = SimpleNamespace(_encoder=Session(), _decoder_joint=Session())

        def with_vad(self, vad, **kwargs):
            self.vad = SimpleNamespace(_model=vad)
            calls.append(('with_vad', kwargs))
            return self

        def with_timestamps(self):
            calls.append(('with_timestamps',))
            return self

    vad = Session()
    model = Model()
    onnx_asr = ModuleType('onnx_asr')

    def load_vad(model_name='silero', path=None, *, quantization=None,
                 sess_options=None, providers=None, provider_options=None):
        calls.append(('load_vad', model_name, path, providers))
        return vad

    def load_model(model_name, path=None, *, quantization=None, sess_options=None,
                   providers=None, provider_options=None, cpu_preprocessing=None,
                   asr_config=None, preprocessor_config=None, resampler_config=None):
        calls.append(('load_model', model_name, path, quantization, providers))
        return model

    onnx_asr.load_vad = load_vad
    onnx_asr.load_model = load_model
    onnxruntime = ModuleType('onnxruntime')
    onnxruntime.get_available_providers = lambda: ['CPUExecutionProvider']
    monkeypatch.setitem(sys.modules, 'onnx_asr', onnx_asr)
    monkeypatch.setitem(sys.modules, 'onnxruntime', onnxruntime)

    adapter = CpuParakeet(str(tmp_path / 'model'), str(tmp_path / 'vad'))
    adapter.load_model()

    assert calls[:2] == [
        ('load_vad', 'silero', str(tmp_path / 'vad'), ['CPUExecutionProvider']),
        ('load_model', 'nemo-parakeet-tdt-0.6b-v3', str(tmp_path / 'model'), 'int8', ['CPUExecutionProvider']),
    ]
    assert adapter.device == 'cpu'
    assert adapter.compute_type == 'int8'
    assert calls.count(('disable_fallback',)) == 3


def test_detect_parakeet_language_covers_european_scripts_and_conservative_auto():
    from backend.transcription.parakeet_transcriber import detect_parakeet_language

    assert detect_parakeet_language('') is None
    assert detect_parakeet_language('ok') is None
    assert detect_parakeet_language('The team will review the notes and confirm with you.') == 'en'
    assert detect_parakeet_language('Nous allons revoir les notes avec vous dans cette réunion.') == 'fr'
    assert detect_parakeet_language('Wir müssen das Projekt für die nächste Woche besprechen.') == 'de'
    assert detect_parakeet_language('Los datos están listos para la reunión con el equipo.') == 'es'
    assert detect_parakeet_language('Ми обговоримо це питання на наступній зустрічі та підготуємо звіт.') == 'uk'
    assert detect_parakeet_language('Мы обсудим этот вопрос на следующей встрече и подготовим отчёт.') == 'ru'
    assert detect_parakeet_language('Ние ще обсъдим този въпрос и ще подготвим доклада за екипа.') == 'bg'
    assert detect_parakeet_language('Θα συζητήσουμε αυτό το θέμα στην επόμενη συνάντηση.') == 'el'
    assert detect_parakeet_language('Musimy omówić ten projekt i przygotować wszystko na jutro.') == 'pl'


def test_legacy_v2_model_id_keeps_v2_header_and_english_metadata(tmp_path):
    transcriber = ParakeetTranscriber(
        model_dir='unused',
        adapter_id='parakeet-mlx-metal-v1',
        ffmpeg='ffmpeg',
        model_id='parakeet-tdt-0.6b-v2',
    )
    transcriber.adapter = FakeAdapter()
    transcriber._duration = lambda _: 2.0
    transcriber._decode = lambda _audio, start, end: bytes(int((end - start) * 16000) * 2)
    output_md = tmp_path / 'legacy.md'
    result = transcriber.transcribe_file('audio.opus', str(output_md))
    assert result['modelId'] == 'parakeet-tdt-0.6b-v2'
    assert result['language'] == 'en'
    assert result['languageSource'] == 'parakeet-v2-en'
    assert 'Parakeet v2' in output_md.read_text(encoding='utf-8')


def test_detect_parakeet_language_distinguishes_diacritic_overlapping_european_languages():
    from backend.transcription.parakeet_transcriber import detect_parakeet_language

    assert detect_parakeet_language('Qué pasó hoy en la reunión de tecnología') == 'es'
    assert detect_parakeet_language('Questa è una città bellissima e siamo felici') == 'it'
    assert detect_parakeet_language('É muito bom falar com você hoje') == 'pt'
    assert detect_parakeet_language('Tämä päivä on hyvä ja sää on lämmin') == 'fi'
    assert detect_parakeet_language('Kérem beszéljünk a következő lépésről') == 'hu'
    assert detect_parakeet_language('Dobrý den, jak se máte dnes ráno') == 'cs'
    assert detect_parakeet_language('Morning everyone, the design review starts at ten') == 'en'
    assert detect_parakeet_language('alpha beta') is None


def test_onnx_loaders_apply_tuned_session_options_and_cuda_provider_options(monkeypatch, tmp_path):
    import sys
    from types import ModuleType
    from backend.transcription.parakeet_onnx import (
        CpuParakeet,
        CudaParakeet,
        _recommended_cpu_intra_threads,
    )
    from backend.transcription import parakeet_bootstrap

    assert _recommended_cpu_intra_threads(16) == 8
    assert _recommended_cpu_intra_threads(8) == 4
    assert _recommended_cpu_intra_threads(2) == 2
    assert _recommended_cpu_intra_threads(1) == 1

    class FakeSessionOptions:
        def __init__(self):
            self.graph_optimization_level = None
            self.execution_mode = None
            self.enable_cpu_mem_arena = False
            self.enable_mem_pattern = False
            self.inter_op_num_threads = 0
            self.intra_op_num_threads = 0
            self.entries = {}

        def add_session_config_entry(self, key, value):
            self.entries[key] = value

    def make_env(provider):
        captured = []

        class Session:
            def get_providers(self):
                return [provider]

            def run(self, *_args, **_kwargs):
                return []

            def disable_fallback(self):
                pass

        class Model:
            asr = SimpleNamespace(_encoder=Session(), _decoder_joint=Session())

            def with_vad(self, vad, **_kwargs):
                self.vad = SimpleNamespace(_model=vad)
                return self

            def with_timestamps(self):
                return self

        onnx_asr = ModuleType('onnx_asr')
        onnx_asr.load_vad = lambda name, **kwargs: (captured.append(('vad', kwargs)) or Session())
        onnx_asr.load_model = lambda name, **kwargs: (captured.append(('asr', kwargs)) or Model())

        onnxruntime = ModuleType('onnxruntime')
        onnxruntime.__file__ = str(tmp_path / 'runtime' / 'onnxruntime' / '__init__.py')
        onnxruntime.get_available_providers = lambda: [provider]
        onnxruntime.SessionOptions = FakeSessionOptions
        onnxruntime.GraphOptimizationLevel = SimpleNamespace(ORT_ENABLE_ALL='ALL')
        onnxruntime.ExecutionMode = SimpleNamespace(ORT_SEQUENTIAL='SEQ')
        monkeypatch.setitem(sys.modules, 'onnx_asr', onnx_asr)
        monkeypatch.setitem(sys.modules, 'onnxruntime', onnxruntime)
        monkeypatch.setattr(parakeet_bootstrap, 'verify_linux_cuda_library_sources', lambda *_a, **_kw: None)
        return captured

    cpu_calls = make_env('CPUExecutionProvider')
    CpuParakeet(str(tmp_path / 'model'), str(tmp_path / 'vad')).load_model()
    vad_so = cpu_calls[0][1]['sess_options']
    asr_so = cpu_calls[1][1]['sess_options']
    assert vad_so.intra_op_num_threads == 1
    assert vad_so.inter_op_num_threads == 1
    assert vad_so.entries == {'session.intra_op.allow_spinning': '0'}
    assert asr_so.graph_optimization_level == 'ALL'
    assert asr_so.execution_mode == 'SEQ'
    assert asr_so.inter_op_num_threads == 1
    assert asr_so.intra_op_num_threads == _recommended_cpu_intra_threads()
    assert 'provider_options' not in cpu_calls[0][1]

    cuda_calls = make_env('CUDAExecutionProvider')
    CudaParakeet(str(tmp_path / 'model'), str(tmp_path / 'vad')).load_model()
    assert cuda_calls[0][1]['provider_options'] == [{
        'arena_extend_strategy': 'kSameAsRequested',
        'cudnn_conv_algo_search': 'HEURISTIC',
        'do_copy_in_default_stream': '1',
    }]
    assert cuda_calls[1][1]['provider_options'] == cuda_calls[0][1]['provider_options']
    assert cuda_calls[1][1]['sess_options'].intra_op_num_threads == 1


def test_metal_parakeet_clears_mlx_cache_periodically_and_on_error(monkeypatch):
    import sys
    from types import ModuleType
    from backend.transcription.parakeet_mlx import _CACHE_CLEAR_INTERVAL

    cleared = []

    class FakeArray:
        def astype(self, _dtype):
            return self

        def __truediv__(self, _other):
            return self

    fake_mx = SimpleNamespace(
        float32='f32',
        bfloat16='bf16',
        array=lambda _arr: FakeArray(),
        clear_cache=lambda: cleared.append('clear'),
    )
    audio_mod = ModuleType('parakeet_mlx.audio')
    audio_mod.get_logmel = lambda _audio, _cfg: FakeArray()
    parakeet_mod = ModuleType('parakeet_mlx.parakeet')
    parakeet_mod.DecodingConfig = lambda decoding=None: decoding
    parakeet_mod.Greedy = lambda: 'greedy'
    monkeypatch.setitem(sys.modules, 'parakeet_mlx.audio', audio_mod)
    monkeypatch.setitem(sys.modules, 'parakeet_mlx.parakeet', parakeet_mod)

    adapter = MetalParakeet('unused')
    adapter.mx = fake_mx
    adapter._dtype = fake_mx.bfloat16
    adapter.model = SimpleNamespace(
        preprocessor_config=SimpleNamespace(hop_length=160),
        generate=lambda _mel, decoding_config=None: [
            SimpleNamespace(tokens=[SimpleNamespace(text=' hello', start=0.1, duration=0.2)])
        ],
    )
    for idx in range(_CACHE_CLEAR_INTERVAL):
        words = adapter.transcribe_window(b'\x00\x00' * 320, input_start=0.0, input_end=1.0)
        assert words == [{'start': 0.1, 'end': 0.30000000000000004, 'text': 'hello', 'estimated': False}]
        if idx < _CACHE_CLEAR_INTERVAL - 1:
            assert cleared == []
    assert cleared == ['clear']

    adapter.clear_cache()
    assert cleared == ['clear', 'clear']

    adapter.model = SimpleNamespace(
        preprocessor_config=SimpleNamespace(hop_length=160),
        generate=lambda _mel, decoding_config=None: [SimpleNamespace(tokens=None)],
    )
    with pytest.raises(InvalidParakeetOutput, match='Aligned tokens are missing'):
        adapter.transcribe_window(b'\x00\x00' * 320, input_start=0.0, input_end=1.0)
    assert cleared == ['clear', 'clear', 'clear']

    # Best-effort _clear_mlx_cache failure must never mask generate() or get_logmel() errors.
    adapter.mx = SimpleNamespace(
        float32='f32',
        bfloat16='bf16',
        array=lambda _arr: FakeArray(),
        clear_cache=lambda: (_ for _ in ()).throw(RuntimeError('metal cache wedged')),
    )
    with pytest.raises(InvalidParakeetOutput, match='Aligned tokens are missing'):
        adapter.transcribe_window(b'\x00\x00' * 320, input_start=0.0, input_end=1.0)

    audio_mod.get_logmel = lambda _audio, _cfg: (_ for _ in ()).throw(RuntimeError('PARAKEET_OUT_OF_MEMORY'))
    cleared_on_logmel = []
    adapter.mx = SimpleNamespace(
        float32='f32',
        bfloat16='bf16',
        array=lambda _arr: FakeArray(),
        clear_cache=lambda: cleared_on_logmel.append('clear'),
    )
    with pytest.raises(RuntimeError, match='PARAKEET_OUT_OF_MEMORY'):
        adapter.transcribe_window(b'\x00\x00' * 320, input_start=0.0, input_end=1.0)
    assert cleared_on_logmel == ['clear']


def test_metal_loader_casts_to_bfloat16_and_reports_truthful_compute_type(tmp_path, monkeypatch):
    import sys
    from types import ModuleType
    model_dir = tmp_path / 'model'
    model_dir.mkdir()
    (model_dir / 'config.json').write_text('{"target":"pinned"}', encoding='utf-8')
    (model_dir / 'model.safetensors').write_bytes(b'pinned-weights')
    casts = []

    class Array:
        def sum(self):
            return self

        def astype(self, dtype):
            casts.append(dtype)
            return self

        def __float__(self):
            return 4.0

    class Model:
        def load_weights(self, _path):
            pass

        def parameters(self):
            return {'weight': Array()}

        def update(self, _params):
            pass

    core = ModuleType('mlx.core')
    core.gpu = object()
    core.float32 = 'f32'
    core.bfloat16 = 'bf16'
    core.metal = SimpleNamespace(is_available=lambda: True)
    core.set_default_device = lambda _device: None
    core.ones = lambda _shape, dtype: Array()
    core.eval = lambda *_values: None
    mlx = ModuleType('mlx')
    mlx.core = core
    utils = ModuleType('mlx.utils')
    utils.tree_flatten = lambda params: list(params.items())
    utils.tree_unflatten = dict
    parakeet = ModuleType('parakeet_mlx')
    parakeet_utils = ModuleType('parakeet_mlx.utils')
    parakeet_utils.from_config = lambda _config: Model()
    for name, module in [('mlx', mlx), ('mlx.core', core), ('mlx.utils', utils),
                         ('parakeet_mlx', parakeet), ('parakeet_mlx.utils', parakeet_utils)]:
        monkeypatch.setitem(sys.modules, name, module)
    adapter = MetalParakeet(str(model_dir))
    adapter.load_model()
    assert casts == ['bf16']
    assert adapter.compute_type == 'bfloat16'

    # Fallback when mx.bfloat16 is unavailable must truthfully report float32 (M11).
    delattr(core, 'bfloat16')
    casts.clear()
    adapter2 = MetalParakeet(str(model_dir))
    adapter2.load_model()
    assert casts == ['f32']
    assert adapter2.compute_type == 'float32'


def test_parakeet_direct_wav_decode_uses_zero_ffmpeg_spawns_and_reuses_prepared_wav(tmp_path, monkeypatch):
    import wave
    from backend.transcription import parakeet_transcriber as pt_mod

    wav_path = tmp_path / 'speech.wav'
    sample_count = 16000 * 3
    pcm_data = b''.join(int(i % 1000).to_bytes(2, 'little', signed=True) for i in range(sample_count))
    with wave.open(str(wav_path), 'wb') as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(16000)
        handle.writeframes(pcm_data)

    spawns = []
    monkeypatch.setattr(pt_mod.subprocess, 'run', lambda *a, **kw: spawns.append(a) or (_ for _ in ()).throw(AssertionError('unexpected ffmpeg spawn')))

    transcriber = ParakeetTranscriber(model_dir='unused', adapter_id='parakeet-mlx-metal-v1', ffmpeg='ffmpeg')
    assert transcriber._duration(str(wav_path)) == pytest.approx(3.0)
    win1 = transcriber._decode(str(wav_path), 0.0, 1.5)
    win2 = transcriber._decode(str(wav_path), 1.5, 3.0)
    assert len(win1) == 16000 * 1.5 * 2
    assert len(win2) == 16000 * 1.5 * 2
    assert win1 == pcm_data[:len(win1)]
    assert win2 == pcm_data[len(win1):]
    assert spawns == []
    transcriber.close()

    # Reuse prepared WAV when source is compressed (e.g. Opus) while preserving source audioPath metadata.
    fake_source = tmp_path / 'original.opus'
    fake_source.write_bytes(b'OggS-fake')
    out_md = tmp_path / 'out.md'
    transcriber.adapter = FakeAdapter()
    result = transcriber.transcribe_file(
        str(fake_source),
        str(out_md),
        prepared_audio_path=str(wav_path),
        guided_turns={
            'speakerSegments': [{'start': 0.0, 'end': 2.5, 'speaker': 'SPEAKER_00'}],
            'speakerCount': 1,
            'modelRef': 'speakrs-community1-vbx',
            'annotationSource': 'exclusive_speaker_diarization',
            'device': 'coreml',
        },
    )
    assert spawns == []
    assert result['diarization']['audioPath'] == str(fake_source)
    assert out_md.exists()


def test_parakeet_non_16k_audio_decodes_once_and_cleans_up_temp_dir(tmp_path, monkeypatch):
    import wave
    from backend.transcription import parakeet_transcriber as pt_mod

    source_48k = tmp_path / 'recording-48k.wav'
    with wave.open(str(source_48k), 'wb') as handle:
        handle.setnchannels(2)
        handle.setsampwidth(2)
        handle.setframerate(48000)
        handle.writeframes(b'\x01\x00' * (48000 * 2 * 2))

    ffmpeg_calls = []
    created_temp_dirs = []

    def fake_run(cmd, **kwargs):
        ffmpeg_calls.append(cmd)
        target_wav = Path(cmd[-1])
        created_temp_dirs.append(target_wav.parent)
        with wave.open(str(target_wav), 'wb') as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(16000)
            handle.writeframes(b'\x02\x00' * (16000 * 2))
        return SimpleNamespace(returncode=0, stdout=b'', stderr=b'')

    monkeypatch.setattr(pt_mod.subprocess, 'run', fake_run)

    transcriber = ParakeetTranscriber(model_dir='unused', adapter_id='parakeet-mlx-metal-v1', ffmpeg='ffmpeg')
    transcriber.adapter = FakeAdapter()
    result = transcriber.transcribe_file(str(source_48k), save_markdown=False)
    assert len(ffmpeg_calls) == 1
    assert result['duration'] == pytest.approx(2.0)
    assert len(created_temp_dirs) == 1
    assert not created_temp_dirs[0].exists()


def test_cpu_parakeet_skips_pure_silence_windows_without_running_onnx():
    from backend.transcription.parakeet_onnx import CpuParakeet

    recognize_calls = []
    adapter = CpuParakeet('unused')
    adapter.model = SimpleNamespace(
        recognize=lambda audio, sample_rate=16000: (
            recognize_calls.append((len(audio), float(audio.max()), sample_rate))
            or [SimpleNamespace(start=0.0, end=1.0, tokens=['▁hi'], timestamps=[0.1])]
        ),
    )
    assert adapter.transcribe_window(b'\x00\x00' * 16000, input_start=0.0, input_end=1.0) == []
    assert recognize_calls == []

    words = adapter.transcribe_window(b'\x00\x40' * 160, input_start=0.0, input_end=1.0)
    assert len(recognize_calls) == 1
    assert recognize_calls[0][0] == 160
    assert recognize_calls[0][1] == pytest.approx(16384.0 / 32768.0)
    assert len(words) == 1


def test_recommended_cpu_intra_threads_ignores_bool_and_honors_process_cpu_count(monkeypatch):
    import os
    from backend.transcription.parakeet_onnx import _recommended_cpu_intra_threads

    monkeypatch.setattr(os, 'process_cpu_count', lambda: 6, raising=False)
    monkeypatch.setattr(os, 'cpu_count', lambda: 32)
    assert _recommended_cpu_intra_threads() == 3
    res = _recommended_cpu_intra_threads(True)
    assert type(res) is int
    assert res == 3


def test_parakeet_caller_owned_decode_temp_dir_unlinks_wav_and_keeps_dir(tmp_path, monkeypatch):
    """H5: --decode-temp-dir writes inside caller-owned dir and unlinks decoded WAV on close."""
    import wave
    from backend.transcription import parakeet_transcriber as pt_mod

    source_48k = tmp_path / 'recording-48k.wav'
    with wave.open(str(source_48k), 'wb') as handle:
        handle.setnchannels(2)
        handle.setsampwidth(2)
        handle.setframerate(48000)
        handle.writeframes(b'\x01\x00' * (48000 * 2))

    caller_dir = tmp_path / 'avanevis-parakeet-decode-owned'
    caller_dir.mkdir()
    written_paths = []

    def fake_run(cmd, **kwargs):
        target_wav = Path(cmd[-1])
        written_paths.append(target_wav)
        with wave.open(str(target_wav), 'wb') as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(16000)
            handle.writeframes(b'\x02\x00' * 16000)
        return SimpleNamespace(returncode=0, stdout=b'', stderr=b'')

    monkeypatch.setattr(pt_mod.subprocess, 'run', fake_run)

    transcriber = ParakeetTranscriber(
        model_dir='unused',
        adapter_id='parakeet-mlx-metal-v1',
        ffmpeg='ffmpeg',
        decode_temp_dir=str(caller_dir),
    )
    transcriber.adapter = FakeAdapter()
    transcriber.transcribe_file(str(source_48k), save_markdown=False)

    assert len(written_paths) == 1
    assert written_paths[0].parent == caller_dir
    assert not written_paths[0].exists()
    assert caller_dir.exists()


def test_probe_wav_info_rejects_junk_chunk_truncated_riff_and_read_window_rejects_short_read(tmp_path):
    """M10: RIFF WAV with large JUNK chunk + truncated data chunk must fail _probe_wav_info."""
    import struct
    from backend.transcription.parakeet_transcriber import _CachedPcmWavSource, _probe_wav_info
    from backend.transcription.parakeet_segments import InvalidParakeetOutput

    # Build a RIFF WAV with a 4096-byte JUNK chunk, valid 16k mono fmt chunk,
    # and a data chunk header declaring 2000 bytes (1000 frames) but only 200 bytes on disk!
    # Total file size is ~4348 bytes (> 2000 + 44), which previously tricked the naive +44 check.
    fmt_payload = struct.pack('<HHIIHH', 1, 1, 16000, 32000, 2, 16)
    junk_payload = b'\x00' * 4096
    truncated_data_payload = b'\x01\x00' * 100  # only 200 bytes instead of 2000
    body = (
        b'WAVE'
        + b'JUNK' + struct.pack('<I', len(junk_payload)) + junk_payload
        + b'fmt ' + struct.pack('<I', len(fmt_payload)) + fmt_payload
        + b'data' + struct.pack('<I', 2000) + truncated_data_payload
    )
    riff_bytes = b'RIFF' + struct.pack('<I', len(body)) + body
    bad_wav = tmp_path / 'truncated-with-junk.wav'
    bad_wav.write_bytes(riff_bytes)

    assert _probe_wav_info(str(bad_wav)) is None

    # Directly reading a truncated WAV through _CachedPcmWavSource must raise instead of returning short PCM.
    source = _CachedPcmWavSource(source_key=(str(bad_wav), len(riff_bytes), 0), wav_path=str(bad_wav), nframes=1000)
    try:
        with pytest.raises(InvalidParakeetOutput, match='truncated'):
            source.read_window(0.0, 0.05)  # 800 frames > 100 available
    finally:
        source.close()


def test_cuda_parakeet_verifies_linux_maps_after_first_nonsilent_and_speech_windows(tmp_path, monkeypatch):
    """Linux ONNX CUDA: leading digital silence must not skip /proc/self/maps verification on first real ASR window."""
    import sys
    from types import ModuleType
    from backend.transcription import parakeet_bootstrap
    from backend.transcription.parakeet_onnx import CudaParakeet

    class Session:
        def get_providers(self):
            return ['CUDAExecutionProvider', 'CPUExecutionProvider']

        def run(self, *_args, **_kwargs):
            return []

        def disable_fallback(self):
            pass

    class Model:
        asr = SimpleNamespace(_encoder=Session(), _decoder_joint=Session())

        def with_vad(self, vad, **_kw):
            self.vad = SimpleNamespace(_model=vad)
            return self

        def with_timestamps(self):
            return self

        def recognize(self, audio, sample_rate=16000):
            if float(abs(audio).max()) > 0.2:
                return [SimpleNamespace(start=0.0, end=0.5, tokens=['▁hello'], timestamps=[0.1])]
            return []

    onnx_asr = ModuleType('onnx_asr')
    onnx_asr.load_vad = lambda *a, **kw: Session()
    onnx_asr.load_model = lambda *a, **kw: Model()
    onnxruntime = ModuleType('onnxruntime')
    onnxruntime.__file__ = str(tmp_path / 'runtime' / 'onnxruntime' / '__init__.py')
    onnxruntime.get_available_providers = lambda: ['CUDAExecutionProvider', 'CPUExecutionProvider']
    monkeypatch.setitem(sys.modules, 'onnx_asr', onnx_asr)
    monkeypatch.setitem(sys.modules, 'onnxruntime', onnxruntime)

    calls = []

    def check_maps(_root, **_kwargs):
        calls.append(len(calls) + 1)
        # Simulate a rogue cuDNN sub-library lazily dlopen'd on the first non-silent speech window!
        if len(calls) == 3:
            raise RuntimeError('PARAKEET_GPU_UNAVAILABLE: /usr/lib/libcudnn_adv.so.9')

    monkeypatch.setattr(parakeet_bootstrap, 'verify_linux_cuda_library_sources', check_maps)
    adapter = CudaParakeet(str(tmp_path / 'model'), str(tmp_path / 'vad'))
    adapter.load_model()
    assert len(calls) == 1

    # Window 0: pure digital silence (verifies initial VAD maps -> call #2).
    assert adapter.transcribe_window(b'\x00\x00' * 160, input_start=0.0, input_end=1.0) == []
    assert len(calls) == 2

    # Window 1: first non-silent speech window MUST re-verify /proc/self/maps and fail closed (call #3)!
    with pytest.raises(RuntimeError, match='^PARAKEET_GPU_UNAVAILABLE$'):
        adapter.transcribe_window(b'\x00\x40' * 160, input_start=1.0, input_end=2.0)
    assert len(calls) == 3


def test_m3_scaled_whole_file_timeout_and_enospc_per_window_fallback(tmp_path, monkeypatch):
    """M3: whole-file decode scales timeout with duration and falls back to per-window on ENOSPC."""
    import errno
    import subprocess
    import wave
    from backend.transcription import parakeet_transcriber as pt_mod

    # 1. Timeout scales with duration (floor 300s, cap 1800s).
    assert pt_mod._compute_whole_file_decode_timeout(None) == 300.0
    assert pt_mod._compute_whole_file_decode_timeout(60.0) == 300.0
    assert pt_mod._compute_whole_file_decode_timeout(3600.0) == pytest.approx(1020.0)
    assert pt_mod._compute_whole_file_decode_timeout(20000.0) == 1800.0

    # 2. Whole-file decode hitting ENOSPC falls back cleanly to per-window decode without retrying whole-file.
    source_48k = tmp_path / 'long-48k.wav'
    with wave.open(str(source_48k), 'wb') as handle:
        handle.setnchannels(2)
        handle.setsampwidth(2)
        handle.setframerate(48000)
        handle.writeframes(b'\x01\x00' * (48000 * 2 * 2))

    whole_file_attempts = []
    per_window_attempts = []

    def fake_run(cmd, **kwargs):
        if cmd[-1] == '-':
            per_window_attempts.append((cmd, kwargs.get('timeout')))
            seconds = float(cmd[cmd.index('-t') + 1])
            return SimpleNamespace(returncode=0, stdout=b'\x02\x00' * round(16000 * seconds), stderr=b'')
        whole_file_attempts.append((cmd, kwargs.get('timeout')))
        raise subprocess.CalledProcessError(
            1, cmd, output=b'', stderr=b'Error writing decoded_16k_mono.wav: No space left on device'
        )

    monkeypatch.setattr(pt_mod.subprocess, 'run', fake_run)
    transcriber = ParakeetTranscriber(
        model_dir='unused',
        adapter_id='parakeet-mlx-metal-v1',
        ffmpeg='ffmpeg',
        decode_temp_dir=str(tmp_path),
    )
    transcriber._active_duration = 3600.0
    pcm1 = transcriber._decode(str(source_48k), 0.0, 1.0)
    pcm2 = transcriber._decode(str(source_48k), 1.0, 2.0)
    assert len(pcm1) == 32000
    assert len(pcm2) == 32000
    assert len(whole_file_attempts) == 1, 'whole-file decode should not be retried after ENOSPC'
    assert whole_file_attempts[0][1] == pytest.approx(1020.0)
    assert len(per_window_attempts) == 2
    assert per_window_attempts[0][1] == 120
    assert not (tmp_path / 'decoded_16k_mono.wav').exists()

    # 3. Low free disk space precheck skips whole-file temp decode completely.
    transcriber2 = ParakeetTranscriber(
        model_dir='unused',
        adapter_id='parakeet-mlx-metal-v1',
        ffmpeg='ffmpeg',
        decode_temp_dir=str(tmp_path),
    )
    transcriber2._active_duration = 3600.0
    monkeypatch.setattr(
        pt_mod.shutil,
        'disk_usage',
        lambda _p: SimpleNamespace(total=100_000_000, used=99_000_000, free=1_000_000),
    )
    whole_file_attempts.clear()
    per_window_attempts.clear()
    pcm3 = transcriber2._decode(str(source_48k), 0.0, 1.0)
    assert len(pcm3) == 32000
    assert whole_file_attempts == []
    assert len(per_window_attempts) == 1


def _reading(words, start, end, sure=-.05):
    return SimpleNamespace(start=start, end=end, tokens=[f' {text}' for text, _ in words],
                           timestamps=[at for _, at in words], logprobs=[sure] * len(words))


def test_onnx_reads_speech_without_words_again_and_fills_only_the_gap():
    from backend.transcription.parakeet_onnx import CpuParakeet

    lengths = []
    readings = [
        [_reading([('so', .1), ('we', .5), ('home', 5.0)], 1.0, 7.0)],
        [_reading([('we', .1), ('all', .5), ('went', 1.0), ('back', 2.0)], 0.0, 4.5)],
    ]
    adapter = CpuParakeet('unused')
    adapter.model = SimpleNamespace(
        recognize=lambda audio, sample_rate=16000: lengths.append(len(audio)) or readings[len(lengths) - 1])
    words = adapter.transcribe_window(b'\x00\x40' * 16000 * 8, input_start=36.0, input_end=44.0)
    assert [word['text'] for word in words] == ['so', 'we', 'all', 'went', 'back', 'home']
    assert [word['start'] for word in words] == pytest.approx([37.1, 37.5, 38.0, 38.5, 39.5, 42.0])
    assert lengths == [128000, 72000]


def test_a_second_reading_never_takes_the_place_of_a_word_that_was_heard():
    from backend.transcription.parakeet_onnx import CpuParakeet

    readings = [[_reading([('I', .8), ('disagree', 1.04)], 0.0, 4.0)],
                [_reading([('I', .08), ('do', .4), ('not', .56), ('want', .96), ('it', 1.44)], 0.0, 2.96)]]
    adapter = CpuParakeet('unused')
    adapter.model = SimpleNamespace(recognize=lambda _audio, sample_rate=16000: readings.pop(0))
    words = adapter.transcribe_window(b'\x00\x40' * 16000 * 4, input_start=0.0, input_end=4.0)
    assert [word['text'] for word in words] == ['I', 'disagree', 'do', 'not', 'want', 'it']
    assert readings == []


def test_onnx_does_not_use_a_second_reading_the_model_is_not_sure_of():
    from backend.transcription.parakeet_onnx import CpuParakeet

    calls = []
    first = [_reading([('so', .1), ('we', .5), ('home', 5.0)], 1.0, 7.0)]
    adapter = CpuParakeet('unused')

    def recognize(_audio, sample_rate=16000):
        calls.append(1)
        return first if len(calls) == 1 else second

    adapter.model = SimpleNamespace(recognize=recognize)
    wrong = _reading([('then', .6), ('got', 1.0), ('to', 1.2), ('see', 2.0)], 0.0, 4.0, sure=-1.1)
    without = SimpleNamespace(start=0.0, end=4.0, tokens=wrong.tokens, timestamps=wrong.timestamps, logprobs=None)
    for second in ([wrong], [without]):
        calls.clear()
        words = adapter.transcribe_window(b'\x00\x40' * 16000 * 8, input_start=36.0, input_end=44.0)
        assert [word['text'] for word in words] == ['so', 'we', 'home']
        assert len(calls) == 3


@pytest.mark.parametrize('scores', [
    None, [], [None] * 3, [-.1], [-.1] * 4, [1.0] * 3, [-.1, .1, -.1], [math.inf] * 3, [-.1, -math.inf, -.1],
    [math.nan] * 3, [-.1, math.nan, -.1], ['sure'] * 3, 7,
])
def test_onnx_missing_or_odd_confidence_changes_no_first_reading_and_makes_a_second_one_unsure(scores):
    import numpy as np

    from backend.transcription.parakeet_onnx import CpuParakeet

    calls = []

    def recognize(_audio, sample_rate=16000):
        calls.append(1)
        return [first] if len(calls) == 1 else [second]

    adapter = CpuParakeet('unused')
    adapter.model = SimpleNamespace(recognize=recognize)
    spoken = [('a', .2), ('b', .5), ('c', 1.0)]
    for values in (scores, np.array(scores) if isinstance(scores, list) else scores):
        first = second = _reading(spoken, 0.0, 2.9)
        first.logprobs = values
        words = adapter.transcribe_window(b'\x00\x40' * 16000 * 3, input_start=0.0, input_end=3.0)
        assert [word['text'] for word in words] == ['a', 'b', 'c'] and len(calls) == 1
        calls.clear()
        first = _reading([], 0.0, 3.0)
        assert adapter.transcribe_window(b'\x00\x40' * 16000 * 3, input_start=0.0, input_end=3.0) == []
        assert len(calls) == 3
        calls.clear()


def test_onnx_does_not_read_again_where_the_voice_detection_hears_nothing():
    from backend.transcription.parakeet_onnx import CpuParakeet

    calls = []
    adapter = CpuParakeet('unused')
    adapter.model = SimpleNamespace(recognize=lambda audio, sample_rate=16000: calls.append(1) or [])
    assert adapter.transcribe_window(b'\x00\x40' * 16000 * 8, input_start=0.0, input_end=8.0) == []
    assert calls == [1]


def _metal(monkeypatch, readings, confidence=lambda: .95):
    """The Metal adapter over a stand-in for its runtime. It hears `readings` in turn, and the last one again and again."""
    import sys
    from types import ModuleType
    import numpy as np

    lengths = []
    audio_mod = ModuleType('parakeet_mlx.audio')
    audio_mod.get_logmel = lambda audio, _config: lengths.append(len(audio)) or audio
    parakeet_mod = ModuleType('parakeet_mlx.parakeet')
    parakeet_mod.DecodingConfig = lambda decoding=None: decoding
    parakeet_mod.Greedy = lambda: 'greedy'
    monkeypatch.setitem(sys.modules, 'parakeet_mlx.audio', audio_mod)
    monkeypatch.setitem(sys.modules, 'parakeet_mlx.parakeet', parakeet_mod)
    adapter = MetalParakeet('unused')
    adapter.mx = SimpleNamespace(float32=np.float32, array=lambda samples: samples, clear_cache=lambda: None)

    def token(text, at):
        value = confidence()
        given = {} if value is Ellipsis else {'confidence': value}
        return SimpleNamespace(text=text, start=at, duration=.2, **given)

    adapter.model = SimpleNamespace(
        preprocessor_config=SimpleNamespace(hop_length=160),
        generate=lambda _mel, decoding_config=None: [SimpleNamespace(tokens=[
            token(text, at) for text, at in readings[min(len(lengths), len(readings)) - 1]])],
    )
    return adapter, lengths


def _loud(start, end, seconds):
    import numpy as np
    samples = np.zeros(int(16000 * seconds), dtype='<i2')
    samples[int(16000 * start):int(16000 * end)] = 8000
    return samples.tobytes()


def test_metal_reads_loud_sound_without_words_again(monkeypatch):
    sure = [.95]
    adapter, lengths = _metal(monkeypatch, [
        [(' so', 1.0), (' we', 1.5)],
        [(' we', .1), (' all', .5), (' went', 1.0), (' home', 2.0)],
    ], lambda: sure[0])
    words = adapter.transcribe_window(_loud(1, 6, 8), input_start=18.0, input_end=26.0)
    assert [word['text'] for word in words] == ['so', 'we', 'all', 'went', 'home']
    assert len(lengths) == 2 and lengths[1] == pytest.approx(4.5 * 16000, abs=480)

    lengths.clear()
    adapter.transcribe_window(_loud(0, 0, 8), input_start=18.0, input_end=26.0)
    assert len(lengths) == 1        # silence is not read again

    lengths.clear()
    sure[0] = .7                    # the model is not sure of the second reading
    words = adapter.transcribe_window(_loud(1, 6, 8), input_start=18.0, input_end=26.0)
    assert [word['text'] for word in words] == ['so', 'we']
    assert len(lengths) == 3


@pytest.mark.parametrize('first, second, loud, text', [
    # The loud part begins at 0.99 s, inside "yes", or ends inside or just before "home".
    ([(' yes', .96)], [(' yes', .02), (' we', .5), (' will', 1.0), (' go', 1.5)], (1, 4), 'yes we will go'),
    ([(' home', 4.1)], [(' we', .2), (' all', .6), (' went', 1.0), (' home', 2.95)], (1, 4), 'we all went home'),
    ([(' home', 3.9)], [(' we', .2), (' all', .6), (' went', 1.0), (' home', 2.85)], (1, 4), 'we all went home'),
])
def test_metal_gives_the_word_at_the_edge_of_loud_sound_once(monkeypatch, first, second, loud, text):
    adapter, lengths = _metal(monkeypatch, [first, second])
    words = adapter.transcribe_window(_loud(*loud, 5), input_start=0.0, input_end=5.0)
    assert ' '.join(word['text'] for word in words) == text
    assert len(lengths) == 2


@pytest.mark.parametrize('value', [Ellipsis, None, math.nan, math.inf, -math.inf, 1.5, -.1, 'sure'])
def test_metal_missing_or_odd_confidence_changes_no_first_reading_and_makes_a_second_one_unsure(monkeypatch, value):
    adapter, lengths = _metal(monkeypatch, [[(' yes', 1.0)], [(' we', 1.0), (' will', 1.5), (' go', 2.0)]], lambda: value)
    words = adapter.transcribe_window(_loud(1, 6, 8), input_start=0.0, input_end=8.0)
    assert [word['text'] for word in words] == ['yes']
    assert len(lengths) == 3


def _loud_and_quiet(seconds: int):
    """A loud and a quiet voice in turn, 5 seconds each: tones of a quarter of a second with pauses between them."""
    np = pytest.importorskip('numpy')
    time = np.arange(seconds * 16000)
    level = np.where(time // 80000 % 2, .01, .5) * np.where(time // 4000 % 2, .01, 1)
    return np.round(32767 * level * np.sin(time * .2)).astype('<i2')


def _write_wav(path, samples):
    with wave.open(str(path), 'wb') as out:
        out.setparams((1, 2, 16000, 0, 'NONE', ''))
        out.writeframes(samples.tobytes())


def _windows_heard(transcriber, audio_path):
    """The sound of every window that the engine is given."""
    heard = []

    class Adapter:
        device = 'cpu'

        def transcribe_window(self, pcm, *, input_start, input_end):
            heard.append((round(input_start * 16000), round(input_end * 16000), pcm))
            return []

    transcriber.adapter = Adapter()
    transcriber.transcribe_file(str(audio_path), save_markdown=False)
    return heard


def _transcriber(kind='onnx-linux-cpu', **options):
    return ParakeetTranscriber(model_dir='', adapter_id=f'parakeet-{kind}-v1', **options, ffmpeg=shutil.which('ffmpeg') or 'ffmpeg')


@pytest.fixture
def raised(monkeypatch):
    """As if every engine were on, whatever the table says."""
    for kind in ('cpu', 'cuda', 'mlx'):
        monkeypatch.setitem(EVENED_OUT, f'parakeet-{kind}', True)


def test_the_table_says_for_each_parakeet_whether_it_hears_quiet_speech_raised(tmp_path, monkeypatch):
    pytest.importorskip('numpy')
    sound = _loud_and_quiet(20)
    path = tmp_path / 'recording.wav'
    _write_wav(path, sound)
    adapters = {'onnx-win-cpu': 'cpu', 'onnx-linux-cpu': 'cpu', 'onnx-win-cuda': 'cuda', 'onnx-linux-cuda': 'cuda', 'mlx-metal': 'mlx'}
    for on in ('cpu', 'cuda', 'mlx'):
        for kind in ('cpu', 'cuda', 'mlx'):
            monkeypatch.setitem(EVENED_OUT, f'parakeet-{kind}', kind == on)
        for adapter, kind in adapters.items():
            as_recorded = all(pcm == sound[a:b].tobytes() for a, b, pcm in _windows_heard(_transcriber(adapter), path))
            assert as_recorded == (kind != on), adapter
            old = _transcriber(adapter, model_id='parakeet-tdt-0.6b-v2')
            assert all(pcm == sound[a:b].tobytes() for a, b, pcm in _windows_heard(old, path))


def test_the_engine_hears_quiet_speech_raised_and_the_recording_stays(tmp_path, raised):
    np = pytest.importorskip('numpy')
    from backend.transcription.evened_sound import evened
    sound = _loud_and_quiet(40)
    path = tmp_path / 'recording.wav'
    _write_wav(path, sound)
    before = path.read_bytes()
    heard = _windows_heard(_transcriber(), path)
    assert len(heard) == 3
    for first, last, pcm in heard:
        # No sample is added or left out, so the times of the words are those of the recording.
        assert len(pcm) == (last - first) * 2
        expected = evened(lambda a, b: sound[a:b], len(sound), first, last)
        assert np.array_equal(np.frombuffer(pcm, '<i2'), expected)
        assert not np.array_equal(expected, sound[first:last])
    assert path.read_bytes() == before
    assert list(tmp_path.iterdir()) == [path]


def test_with_speakers_the_engine_hears_the_copy_of_the_speaker_program_raised_and_the_copy_stays(tmp_path, raised):
    np = pytest.importorskip('numpy')
    from backend.transcription.evened_sound import evened
    sound = _loud_and_quiet(40)
    recording, copy = tmp_path / 'recording.opus', tmp_path / 'prepared.wav'
    recording.write_bytes(b'only the copy is read')
    _write_wav(copy, sound)
    before = copy.read_bytes()
    heard = []

    class Adapter:
        device = 'cpu'

        def transcribe_window(self, pcm, *, input_start, input_end):
            heard.append((round(input_start * 16000), round(input_end * 16000), pcm))
            return []

    transcriber = _transcriber()
    transcriber.adapter = Adapter()
    # The quiet voice is a speaker of its own.
    turns = [{'start': n * 5.0, 'end': n * 5.0 + 5, 'speaker': f'SPEAKER_0{n % 2}'} for n in range(8)]
    transcriber.transcribe_file(str(recording), save_markdown=False, prepared_audio_path=str(copy),
                                guided_turns={'speakerSegments': turns, 'speakerCount': 2})
    assert len(heard) >= 8
    for first, last, pcm in heard:
        assert len(pcm) == (last - first) * 2
        assert np.array_equal(np.frombuffer(pcm, '<i2'), evened(lambda a, b: sound[a:b], len(sound), first, last))
    quiet = [pcm for first, last, pcm in heard if (first + last) // 2 // 80000 % 2]
    assert quiet and all(np.abs(np.frombuffer(pcm, '<i2')[32000:48000].astype(int)).max() > .1 * 32768 for pcm in quiet)
    assert copy.read_bytes() == before
    assert sorted(path.name for path in tmp_path.iterdir()) == ['prepared.wav', 'recording.opus']


def test_sound_that_cannot_be_evened_out_is_heard_as_recorded(tmp_path, monkeypatch, caplog, raised):
    pytest.importorskip('numpy')
    from backend.transcription import evened_sound
    sound = _loud_and_quiet(20)
    path = tmp_path / 'recording.wav'
    _write_wav(path, sound)
    monkeypatch.setattr(evened_sound, 'evened', lambda *_: 1 / 0)
    for first, last, pcm in _windows_heard(_transcriber(), path):
        assert pcm == sound[first:last].tobytes()
    assert 'Quiet speech is not raised' in caplog.text


@pytest.mark.skipif(not shutil.which('ffmpeg'), reason='needs FFmpeg')
def test_a_recording_that_is_decoded_window_by_window_is_evened_out_alike(tmp_path, monkeypatch, raised):
    path = tmp_path / 'recording.wav'
    _write_wav(path, _loud_and_quiet(40))
    from_file = _windows_heard(_transcriber(), path)
    transcriber = _transcriber()
    monkeypatch.setattr(transcriber, '_ensure_pcm_source', lambda *_args, **_kwargs: None)
    assert _windows_heard(transcriber, path) == from_file


def test_the_second_reading_and_the_loud_parts_are_of_the_evened_sound():
    # Quiet speech of which the engine wrote nothing: both adapters find it in the raised sound and read that.
    pytest.importorskip('numpy')
    from backend.transcription.evened_sound import evened
    from backend.transcription.parakeet_segments import loud_parts, read_silent_speech_again
    sound = _loud_and_quiet(15)
    audio = evened(lambda a, b: sound[a:b], len(sound), 0, len(sound)).astype('float32') / 32768
    parts = loud_parts(audio)
    assert any(start <= 6 and end >= 9 for start, end in parts)
    loudest = []

    def read(piece, *_):
        loudest.append(float(abs(piece).max()))
        return []

    read_silent_speech_again(read, audio, [], [(5.0, 9.5)], 0.0)
    assert loudest and min(loudest) > .1
