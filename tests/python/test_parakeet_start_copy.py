"""The copy for a faster start, with the real ONNX Runtime and a model of one product instead of Parakeet."""
import json
import sys
from types import SimpleNamespace

import numpy as np
import pytest

if sys.platform == 'darwin':
    pytest.skip('Parakeet does not use ONNX Runtime on macOS', allow_module_level=True)

import onnxruntime as ort

from backend.transcription import parakeet_int8_check, parakeet_onnx, parakeet_start_copy
from backend.transcription.parakeet_onnx import CpuParakeet, cpu_model_options
from backend.transcription.parakeet_start_copy import BESIDE, GRAPHS, machine_key, make_copy

FEED = {'a': np.arange(128, dtype=np.uint8).reshape(4, 32)}


class Model:
    """What onnx-asr returns, as far as the adapter uses it."""

    def __init__(self, path, options):
        self._encoder, self._decoder_joint = (
            ort.InferenceSession(str(path / name), **options) for name in GRAPHS)
        self.opened = path

    def with_vad(self, vad, **_options):
        self.vad = vad
        return self

    def with_timestamps(self):
        return self


@pytest.fixture
def parakeet(monkeypatch, tmp_path):
    model_dir, copy_dir = tmp_path / 'model', tmp_path / 'copy'
    model_dir.mkdir()
    copy_dir.mkdir()
    for name in GRAPHS:
        (model_dir / name).write_bytes(parakeet_int8_check._MODEL)
    for name in BESIDE:
        (model_dir / name).write_text(name, encoding='utf-8')
    options_seen = []

    def load_model(_name, path, *, quantization, sess_options, providers, asr_config=None):
        options = asr_config or {'sess_options': sess_options, 'providers': providers}
        options_seen.append(options['sess_options'])
        return Model(type(tmp_path)(path), options)

    fake = SimpleNamespace(load_model=load_model, load_vad=lambda *_args, **_options: ort.InferenceSession(
        parakeet_int8_check._MODEL, providers=['CPUExecutionProvider']))
    monkeypatch.setitem(sys.modules, 'onnx_asr', fake)

    def adapter(key=None, folder=copy_dir):
        loaded = CpuParakeet(str(model_dir), start_copy_dir=str(folder) if key is not None else '', start_copy_key=key or '')
        loaded.load_model()
        return loaded
    return SimpleNamespace(model_dir=model_dir, copy_dir=copy_dir, adapter=adapter, options_seen=options_seen,
                           make=lambda: make_copy(ort, lambda: cpu_model_options(ort), str(model_dir), str(copy_dir)),
                           key=lambda: machine_key(ort, cpu_model_options(ort)))


@pytest.mark.parametrize('exact', [True, False])
def test_a_made_copy_is_used_and_calculates_the_same(monkeypatch, parakeet, exact):
    monkeypatch.setattr(parakeet_onnx, 'int8_products_are_exact', lambda *_args: not exact)
    parakeet.make()
    pinned, copied = parakeet.adapter(), parakeet.adapter(parakeet.key())
    assert (pinned.start_copy, copied.start_copy) == ('none', 'used')
    assert (pinned.model.opened, copied.model.opened) == (parakeet.model_dir, parakeet.copy_dir)
    assert pinned.load_seconds > 0 and copied.load_seconds > 0
    for name in ('_encoder', '_decoder_joint'):
        results = [getattr(adapter.model, name).run(None, FEED)[0] for adapter in (pinned, copied)]
        assert np.array_equal(*results)
    options = parakeet.options_seen[-1]
    assert options.graph_optimization_level == ort.GraphOptimizationLevel.ORT_DISABLE_ALL
    assert parakeet_start_copy._entry(options, 'session.x64quantprecision') == ('1' if exact else '')


def test_what_onnx_asr_needs_beside_the_graphs_is_copied_unchanged(parakeet):
    parakeet.make()
    assert sorted(path.name for path in parakeet.copy_dir.iterdir()) == sorted([*GRAPHS, *BESIDE])
    for name in BESIDE:
        assert (parakeet.copy_dir / name).read_bytes() == (parakeet.model_dir / name).read_bytes()


def test_a_copy_of_another_computer_is_left_alone(parakeet):
    parakeet.make()
    adapter = parakeet.adapter('0' * 64)
    assert (adapter.start_copy, adapter.model.opened) == ('other-computer', parakeet.model_dir)


@pytest.mark.parametrize('damage', ['cut', 'rubbish', 'missing'])
def test_a_copy_that_cannot_be_loaded_gives_way_to_the_pinned_files(parakeet, damage):
    parakeet.make()
    graph = parakeet.copy_dir / GRAPHS[1]
    if damage == 'missing':
        graph.unlink()
    else:
        graph.write_bytes(graph.read_bytes()[:40] if damage == 'cut' else b'rubbish' * 50)
    adapter = parakeet.adapter(parakeet.key())
    assert (adapter.start_copy, adapter.model.opened) == ('failed', parakeet.model_dir)
    assert adapter.model._encoder.run(None, FEED)


def test_a_key_that_cannot_be_read_means_no_copy(monkeypatch, parakeet):
    parakeet.make()
    key = parakeet.key()
    monkeypatch.setattr(parakeet_start_copy, '_processor', lambda: 1 / 0)
    adapter = parakeet.adapter(key)
    assert (adapter.start_copy, adapter.model.opened) == ('failed', parakeet.model_dir)


def test_the_key_changes_with_everything_the_graph_depends_on(monkeypatch, tmp_path):
    def key(runtime=ort, **changes):
        options = parakeet_onnx._build_session_options(ort, intra_threads=changes.pop('threads', 2))
        for name, value in changes.items():
            if name == 'exact':
                options.add_session_config_entry('session.x64quantprecision', '1')
            else:
                setattr(options, name, value)
        return machine_key(runtime, options)

    usual = key()
    assert key() == usual and key(threads=7) == usual
    library = tmp_path / 'onnxruntime' / 'capi'
    library.mkdir(parents=True)

    def other_runtime(content, **changes):
        (library / 'onnxruntime_pybind11_state.pyd').write_bytes(content)
        return SimpleNamespace(**{'__version__': ort.__version__, 'get_build_info': ort.get_build_info,
                                  '__file__': str(library.parent / '__init__.py'), **changes})
    keys = [usual, key(exact=True), key(graph_optimization_level=ort.GraphOptimizationLevel.ORT_ENABLE_BASIC),
            key(other_runtime(b'one')), key(other_runtime(b'two')), key(other_runtime(b'two', __version__='0')),
            key(other_runtime(b'two', get_build_info=lambda: 'another build'))]
    for target, name, value in [(parakeet_start_copy, 'FORMAT', 99), (parakeet_start_copy, '_processor', lambda: ['another']),
                                (parakeet_start_copy.platform, 'machine', lambda: 'another')]:
        with monkeypatch.context() as patch:
            patch.setattr(target, name, value)
            keys.append(key())
    assert len(set(keys)) == len(keys)


def test_the_processor_is_named_with_its_model_and_its_features():
    identity, features = parakeet_start_copy._processor()
    assert all(identity) and len(identity) >= 3
    assert 'SSE2' in features


def test_a_runtime_without_its_library_has_no_key(tmp_path):
    (tmp_path / 'capi').mkdir()
    runtime = SimpleNamespace(__version__='1', get_build_info=lambda: '', __file__=str(tmp_path / '__init__.py'))
    with pytest.raises(RuntimeError):
        machine_key(runtime, cpu_model_options(ort))


class Spoken(CpuParakeet):
    """Hears the given tokens, whatever the sound is."""
    probability = -.25

    def load_model(self):
        self.load_seconds, self.start_copy = 1.5, 'used' if self._start_copy_dir else 'none'
        self.model = SimpleNamespace(recognize=lambda audio, sample_rate: [SimpleNamespace(
            start=0.0, end=1.0, tokens=[' secret', ' words'], timestamps=[.1, .5], logprobs=[self.probability, -.5])])


def measure(monkeypatch, capsys, parakeet, *more, sound=b'\x01\x00' * 1600):
    from backend.transcription.parakeet_transcriber import ParakeetTranscriber

    def decode(_self, _file, _start, _end):
        if sound is None:
            raise OSError('gone')
        return sound
    monkeypatch.setattr(parakeet_onnx, 'CpuParakeet', Spoken)
    monkeypatch.setattr(ParakeetTranscriber, '_decode_window_ffmpeg', decode)
    parakeet_start_copy.main(['--action', 'measure', '--model-dir', str(parakeet.model_dir), '--file', 'x.opus', '--start=0', *more])
    return capsys.readouterr().out


def test_measuring_tells_time_and_a_digest_and_never_a_word(monkeypatch, capsys, parakeet):
    parakeet.make()
    out = measure(monkeypatch, capsys, parakeet)
    assert 'secret' not in out
    pinned = json.loads(out)
    assert (pinned['ok'], pinned['startCopy'], pinned['seconds'], pinned['tokens']) == (True, 'none', 1.5, 2)
    copied = json.loads(measure(monkeypatch, capsys, parakeet, '--copy-dir', str(parakeet.copy_dir), '--copy-key', 'k'))
    assert (copied['startCopy'], copied['digest']) == ('used', pinned['digest'])
    monkeypatch.setattr(Spoken, 'probability', -.2500001)
    assert json.loads(measure(monkeypatch, capsys, parakeet))['digest'] != pinned['digest']


def test_a_recording_that_cannot_be_read_says_nothing_about_the_copy(monkeypatch, capsys, parakeet):
    assert json.loads(measure(monkeypatch, capsys, parakeet, sound=None)) == {'ok': False, 'reason': 'audio', 'detail': 'OSError'}


def test_the_disk_is_read_past_what_the_system_keeps_in_memory(monkeypatch, parakeet):
    parakeet.make()
    size = sum((parakeet.copy_dir / name).stat().st_size for name in GRAPHS)
    monkeypatch.setattr(parakeet_start_copy, '_READ_SAMPLE_BYTES', 1 << 30)
    count, seconds = parakeet_start_copy._read_past_the_cache(parakeet.copy_dir / GRAPHS[0], 1 << 30)
    assert count == (parakeet.copy_dir / GRAPHS[0]).stat().st_size and seconds > 0
    monkeypatch.setattr(parakeet_start_copy, '_read_past_the_cache', lambda path, limit: (size // 10, .7))
    assert parakeet_start_copy.disk_read_seconds(str(parakeet.copy_dir)) == pytest.approx(.7 * size / (size // 10))

    def refuse(_path, _limit):
        raise OSError('not allowed')
    monkeypatch.setattr(parakeet_start_copy, '_read_past_the_cache', refuse)
    assert parakeet_start_copy.disk_read_seconds(str(parakeet.copy_dir)) is None
