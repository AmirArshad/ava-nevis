"""When the exact int8 maths is switched on, and which ONNX Runtime sessions get it."""
import logging
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace

import numpy as np
import pytest

from backend.transcription import parakeet_bootstrap, parakeet_int8_check
from backend.transcription.parakeet_transcriber import ParakeetTranscriber

EXACT_INT8 = 'session.x64quantprecision'
EXACT_RESULT = 516128
OVERFLOW_RESULT = 4080  # what x64 without VNNI returns for the check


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


def install_runtime(monkeypatch, tmp_path, provider, options_type, check_result):
    """Stand in for onnxruntime and for the way onnx-asr 0.12.0 opens its sessions.

    onnx-asr gives the encoder and the decoder one options object: that of
    asr_config, or else the default one, which the resampler always gets. A
    session made from bytes is the int8 check; it returns check_result.
    """
    opened = []
    checks = []

    class InferenceSession:
        def __init__(self, path, sess_options=None, providers=None, provider_options=None):
            self.providers = providers
            # The runtime copies the options when it opens the session.
            self.entries = dict(getattr(sess_options, 'entries', {}))
            self.sess_options = sess_options
            if isinstance(path, bytes):
                checks.append(self)
                if isinstance(check_result, Exception):
                    raise check_result
                return
            self.name = Path(path).name
            opened.append(self)

        def get_providers(self):
            return list(self.providers)

        def run(self, _outputs, _inputs):
            return [np.full((4, 32), check_result, np.int32)]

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
        model.load_options = {**options, **({} if asr_config is None else {'asr_config': asr_config})}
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
    if check_result is not None:
        onnxruntime.InferenceSession = InferenceSession
    if options_type is not None:
        onnxruntime.SessionOptions = options_type
    monkeypatch.setitem(sys.modules, 'onnx_asr', onnx_asr)
    monkeypatch.setitem(sys.modules, 'onnxruntime', onnxruntime)
    monkeypatch.setattr(parakeet_bootstrap, 'verify_linux_cuda_library_sources',
                        lambda *_args, **_kwargs: None)
    return opened, checks


def load(monkeypatch, tmp_path, platform, adapter_id, provider, options_type=SessionOptions,
         check_result=OVERFLOW_RESULT):
    monkeypatch.setattr(sys, 'platform', platform)
    opened, checks = install_runtime(monkeypatch, tmp_path, provider, options_type, check_result)
    transcriber = ParakeetTranscriber(model_dir=str(tmp_path / 'model'), vad_dir=str(tmp_path / 'vad'),
                                      adapter_id=adapter_id, ffmpeg='ffmpeg')
    transcriber.load_model()
    return transcriber.adapter.model, opened, checks


def log_lines(caplog):
    return [record.getMessage() for record in caplog.records
            if record.name == 'backend.transcription.parakeet_onnx']


CPU = [('win32', 'parakeet-onnx-win-cpu-v1'), ('linux', 'parakeet-onnx-linux-cpu-v1')]
CUDA = [('win32', 'parakeet-onnx-win-cuda-v1'), ('linux', 'parakeet-onnx-linux-cuda-v1')]


@pytest.mark.parametrize('check_result', [OVERFLOW_RESULT, RuntimeError('no kernel'), None])
@pytest.mark.parametrize(('platform', 'adapter_id'), CPU)
def test_a_wrong_or_failed_check_puts_exact_maths_on_encoder_and_decoder(
        monkeypatch, tmp_path, platform, adapter_id, check_result):
    model, opened, _checks = load(monkeypatch, tmp_path, platform, adapter_id, 'CPUExecutionProvider',
                                  check_result=check_result)

    assert model.asr._encoder.name == 'encoder-model.int8.onnx'
    assert model.asr._decoder_joint.name == 'decoder_joint-model.int8.onnx'
    for session in (model.asr._encoder, model.asr._decoder_joint):
        assert session.entries == {EXACT_INT8: '1'}
    for other in (model.resampler, model.vad._model):
        assert EXACT_INT8 not in other.entries
    assert all(session.get_providers() == ['CPUExecutionProvider'] for session in opened)
    assert [session.name for session in opened].count('decoder_joint-model.int8.onnx') == 1


@pytest.mark.parametrize(('platform', 'adapter_id'), CPU)
def test_a_right_check_leaves_every_session_with_the_normal_options(monkeypatch, tmp_path, platform, adapter_id):
    model, opened, _checks = load(monkeypatch, tmp_path, platform, adapter_id, 'CPUExecutionProvider',
                                  check_result=EXACT_RESULT)

    assert set(model.load_options) == {'sess_options', 'providers'}
    shared = model.load_options['sess_options']
    for session in (model.asr._encoder, model.asr._decoder_joint, model.resampler):
        assert session.sess_options is shared
    assert all(EXACT_INT8 not in session.entries for session in opened)


@pytest.mark.parametrize('check_result', [EXACT_RESULT, OVERFLOW_RESULT])
@pytest.mark.parametrize(('platform', 'adapter_id'), CPU)
def test_encoder_and_decoder_keep_the_tuned_thread_count(
        monkeypatch, tmp_path, platform, adapter_id, check_result):
    from backend.transcription import parakeet_onnx

    monkeypatch.setattr(parakeet_onnx, '_recommended_cpu_intra_threads', lambda: 6)
    model, _opened, _checks = load(monkeypatch, tmp_path, platform, adapter_id, 'CPUExecutionProvider',
                                   check_result=check_result)

    for session in (model.asr._encoder, model.asr._decoder_joint):
        assert session.sess_options.intra_op_num_threads == 6
        assert session.sess_options.inter_op_num_threads == 1


@pytest.mark.parametrize(('platform', 'adapter_id'), CPU)
def test_the_check_runs_once_per_load_without_the_option(monkeypatch, tmp_path, platform, adapter_id):
    _model, _opened, checks = load(monkeypatch, tmp_path, platform, adapter_id, 'CPUExecutionProvider')

    assert len(checks) == 1
    assert checks[0].providers == ['CPUExecutionProvider']
    assert checks[0].entries == {}
    assert checks[0].sess_options.intra_op_num_threads == 1


@pytest.mark.parametrize(('platform', 'adapter_id'), CUDA)
def test_graphics_card_sessions_get_neither_the_check_nor_the_option(
        monkeypatch, tmp_path, caplog, platform, adapter_id):
    caplog.set_level(logging.INFO)
    _model, opened, checks = load(monkeypatch, tmp_path, platform, adapter_id, 'CUDAExecutionProvider')

    assert checks == []
    assert log_lines(caplog) == []
    assert [session.name for session in opened] == [
        'silero_vad.onnx', 'encoder-model.onnx', 'decoder_joint-model.onnx', 'resample_48_16.onnx']
    assert all(EXACT_INT8 not in session.entries for session in opened)


def test_metal_opens_no_onnx_session(monkeypatch, tmp_path):
    from backend.transcription import parakeet_mlx

    monkeypatch.setattr(parakeet_mlx.MetalParakeet, 'load_model', lambda self: setattr(self, 'model', object()))
    monkeypatch.delitem(sys.modules, 'backend.transcription.parakeet_onnx', raising=False)
    _model, opened, checks = load(monkeypatch, tmp_path, 'darwin', 'parakeet-mlx-metal-v1', 'CPUExecutionProvider')

    assert opened == checks == []
    assert 'backend.transcription.parakeet_onnx' not in sys.modules


@pytest.mark.parametrize('options_type', [RefusingSessionOptions, SessionOptionsWithoutEntries, None])
@pytest.mark.parametrize(('platform', 'adapter_id'), CPU)
def test_a_runtime_without_the_option_still_loads(
        monkeypatch, tmp_path, caplog, platform, adapter_id, options_type):
    caplog.set_level(logging.INFO)
    model, opened, _checks = load(monkeypatch, tmp_path, platform, adapter_id, 'CPUExecutionProvider', options_type)

    assert model.asr._encoder.name == 'encoder-model.int8.onnx'
    assert model.asr._decoder_joint.name == 'decoder_joint-model.int8.onnx'
    assert all(EXACT_INT8 not in session.entries for session in opened)
    assert log_lines(caplog) == [
        'Parakeet int8 check: overflow found, exact maths not available in this runtime']


@pytest.mark.parametrize(('check_result', 'line'), [
    (OVERFLOW_RESULT, 'Parakeet int8 check: overflow found, exact maths on'),
    (EXACT_RESULT, 'Parakeet int8 check: no overflow, normal maths'),
    (RuntimeError('no kernel'), 'Parakeet int8 check: check failed (RuntimeError), exact maths on'),
])
@pytest.mark.parametrize(('platform', 'adapter_id'), CPU)
def test_one_log_line_says_what_the_check_found(
        monkeypatch, tmp_path, caplog, capsys, platform, adapter_id, check_result, line):
    caplog.set_level(logging.INFO)
    load(monkeypatch, tmp_path, platform, adapter_id, 'CPUExecutionProvider', check_result=check_result)

    assert log_lines(caplog) == [line]
    # The app parses stdout and shows the start of stderr when a transcription fails.
    assert capsys.readouterr() == ('', '')


def protobuf_fields(data):
    """Return [(field number, value)] of one protobuf message, enough for the check's bytes."""
    def varint(at):
        value = shift = 0
        while True:
            byte = data[at]
            at, value, shift = at + 1, value | (byte & 127) << shift, shift + 7
            if byte < 128:
                return value, at

    fields, at = [], 0
    while at < len(data):
        key, at = varint(at)
        assert key & 7 in (0, 2)
        value, at = varint(at)
        if key & 7 == 2:
            value, at = data[at:at + value], at + value
        fields.append((key >> 3, value))
    assert at == len(data)
    return fields


def test_the_built_in_bytes_are_one_matmulinteger_whose_pairs_overflow_16_bits():
    graph = protobuf_fields(dict(protobuf_fields(parakeet_int8_check._MODEL))[7])
    nodes = [protobuf_fields(value) for number, value in graph if number == 1]
    assert len(nodes) == 1
    assert dict(nodes[0])[4] == b'MatMulInteger'
    names = [value.decode() for number, value in nodes[0] if number == 1]

    constants = {}
    for number, value in graph:
        if number == 5:
            tensor = protobuf_fields(value)
            shape = [size for field, size in tensor if field == 1]
            kind = {2: np.uint8, 3: np.int8}[dict(tensor)[2]]
            constants[dict(tensor)[8].decode()] = np.frombuffer(dict(tensor)[9], kind).reshape(shape)
    inputs = [dict(protobuf_fields(value))[1].decode() for number, value in graph if number == 11]
    assert inputs == names[:1] == ['a']
    assert set(names[1:]) == set(constants)

    weights = constants[names[1]]
    assert weights.dtype == np.int8 and weights.ndim == 2
    received = {}

    class Session:
        def __init__(self, model, sess_options=None, providers=None):
            assert model is parakeet_int8_check._MODEL

        def run(self, _outputs, feed):
            received.update(feed)
            left, zeros = feed['a'].astype(np.int64), constants[names[2]].astype(np.int64)
            return [((left - zeros) @ (weights.astype(np.int64) - constants[names[3]])).astype(np.int32)]

    assert parakeet_int8_check.int8_products_are_exact(SimpleNamespace(InferenceSession=Session), None) is True
    left = received['a']
    assert left.dtype == np.uint8 and left.shape == (4, weights.shape[0])
    pairs = left[:, :, None].astype(np.int64) * weights[None]
    assert (pairs[:, 0::2] + pairs[:, 1::2]).min() > np.iinfo(np.int16).max
