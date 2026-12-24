"""Which ONNX Runtime session gets the exact int8 maths, and which must not."""
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest

from backend.transcription import parakeet_bootstrap
from backend.transcription.parakeet_transcriber import ParakeetTranscriber

EXACT_INT8 = 'session.x64quantprecision'


class SessionOptions:
    def __init__(self):
        self.entries = {}

    def add_session_config_entry(self, key, value):
        self.entries[key] = value


class RefusingSessionOptions(SessionOptions):
    """ONNX Runtime reports a refused entry as a RuntimeError."""

    def add_session_config_entry(self, key, value):
        if key == EXACT_INT8:
            raise RuntimeError('Config key is not known.')
        super().add_session_config_entry(key, value)


class SessionOptionsWithoutEntries:
    pass


def install_runtime(monkeypatch, tmp_path, provider, options_type):
    """Stand in for onnxruntime and for the way onnx-asr 0.12.0 opens its sessions.

    onnx-asr gives the encoder and the decoder one options object: that of
    asr_config, or else the default one, which the resampler always gets.
    """
    opened = []

    class InferenceSession:
        def __init__(self, path, sess_options=None, providers=None, provider_options=None):
            self.name = Path(path).name
            self.providers = providers
            # The runtime copies the options when it opens the session.
            self.entries = dict(getattr(sess_options, 'entries', {}))
            self.sess_options = sess_options
            opened.append(self)

        def get_providers(self):
            return list(self.providers)

        def run(self, *_args, **_kwargs):
            return []

        def disable_fallback(self):
            pass

    class Model:
        def with_vad(self, vad, **_kwargs):
            self.vad = vad
            return self

        def with_timestamps(self):
            return self

    def load_vad(_name, path=None, **options):
        return SimpleNamespace(_model=InferenceSession(f'{path}/silero_vad.onnx', **options))

    def load_model(_name, path=None, *, quantization=None, asr_config=None, **options):
        suffix = f'.{quantization}' if quantization else ''
        config = options if asr_config is None else asr_config
        model = Model()
        model.asr = SimpleNamespace(
            _encoder=InferenceSession(f'{path}/encoder-model{suffix}.onnx', **config),
            _decoder_joint=InferenceSession(f'{path}/decoder_joint-model{suffix}.onnx', **config),
        )
        model.resampler = InferenceSession('resample_48_16.onnx', **options)
        return model

    onnx_asr = ModuleType('onnx_asr')
    onnx_asr.load_vad = load_vad
    onnx_asr.load_model = load_model
    onnxruntime = ModuleType('onnxruntime')
    onnxruntime.__file__ = str(tmp_path / 'runtime' / 'onnxruntime' / '__init__.py')
    onnxruntime.get_available_providers = lambda: [provider]
    onnxruntime.InferenceSession = InferenceSession
    if options_type is not None:
        onnxruntime.SessionOptions = options_type
    monkeypatch.setitem(sys.modules, 'onnx_asr', onnx_asr)
    monkeypatch.setitem(sys.modules, 'onnxruntime', onnxruntime)
    monkeypatch.setattr(parakeet_bootstrap, 'verify_linux_cuda_library_sources',
                        lambda *_args, **_kwargs: None)
    return opened


def load(monkeypatch, tmp_path, platform, adapter_id, provider, options_type=SessionOptions):
    monkeypatch.setattr(sys, 'platform', platform)
    opened = install_runtime(monkeypatch, tmp_path, provider, options_type)
    transcriber = ParakeetTranscriber(model_dir=str(tmp_path / 'model'), vad_dir=str(tmp_path / 'vad'),
                                      adapter_id=adapter_id, ffmpeg='ffmpeg')
    transcriber.load_model()
    return transcriber.adapter.model, opened


CPU = [('win32', 'parakeet-onnx-win-cpu-v1'), ('linux', 'parakeet-onnx-linux-cpu-v1')]
CUDA = [('win32', 'parakeet-onnx-win-cuda-v1'), ('linux', 'parakeet-onnx-linux-cuda-v1')]


@pytest.mark.parametrize(('platform', 'adapter_id'), CPU)
def test_the_processor_encoder_and_decoder_get_exact_int8_maths(monkeypatch, tmp_path, platform, adapter_id):
    model, opened = load(monkeypatch, tmp_path, platform, adapter_id, 'CPUExecutionProvider')

    assert model.asr._encoder.name == 'encoder-model.int8.onnx'
    assert model.asr._decoder_joint.name == 'decoder_joint-model.int8.onnx'
    for session in (model.asr._encoder, model.asr._decoder_joint):
        assert session.entries == {EXACT_INT8: '1'}
    for other in (model.resampler, model.vad._model):
        assert EXACT_INT8 not in other.entries
    assert all(session.get_providers() == ['CPUExecutionProvider'] for session in opened)
    assert [session.name for session in opened].count('decoder_joint-model.int8.onnx') == 1


@pytest.mark.parametrize(('platform', 'adapter_id'), CPU)
def test_encoder_and_decoder_keep_the_tuned_thread_count(monkeypatch, tmp_path, platform, adapter_id):
    from backend.transcription import parakeet_onnx

    monkeypatch.setattr(parakeet_onnx, '_recommended_cpu_intra_threads', lambda: 6)
    model, _opened = load(monkeypatch, tmp_path, platform, adapter_id, 'CPUExecutionProvider')

    for session in (model.asr._encoder, model.asr._decoder_joint):
        assert session.sess_options.intra_op_num_threads == 6
        assert session.sess_options.inter_op_num_threads == 1


@pytest.mark.parametrize(('platform', 'adapter_id'), CUDA)
def test_no_graphics_card_session_gets_exact_int8_maths(monkeypatch, tmp_path, platform, adapter_id):
    _model, opened = load(monkeypatch, tmp_path, platform, adapter_id, 'CUDAExecutionProvider')

    assert [session.name for session in opened] == [
        'silero_vad.onnx', 'encoder-model.onnx', 'decoder_joint-model.onnx', 'resample_48_16.onnx']
    assert all(EXACT_INT8 not in session.entries for session in opened)


def test_metal_opens_no_onnx_session(monkeypatch, tmp_path):
    from backend.transcription import parakeet_mlx

    monkeypatch.setattr(parakeet_mlx.MetalParakeet, 'load_model', lambda self: setattr(self, 'model', object()))
    monkeypatch.delitem(sys.modules, 'backend.transcription.parakeet_onnx', raising=False)
    _model, opened = load(monkeypatch, tmp_path, 'darwin', 'parakeet-mlx-metal-v1', 'CPUExecutionProvider')

    assert opened == []
    assert 'backend.transcription.parakeet_onnx' not in sys.modules


@pytest.mark.parametrize('options_type', [RefusingSessionOptions, SessionOptionsWithoutEntries, None])
@pytest.mark.parametrize(('platform', 'adapter_id'), CPU)
def test_a_runtime_without_the_option_still_loads(monkeypatch, tmp_path, platform, adapter_id, options_type):
    model, opened = load(monkeypatch, tmp_path, platform, adapter_id, 'CPUExecutionProvider', options_type)

    assert model.asr._encoder.name == 'encoder-model.int8.onnx'
    assert model.asr._decoder_joint.name == 'decoder_joint-model.int8.onnx'
    assert all(EXACT_INT8 not in session.entries for session in opened)
