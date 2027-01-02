"""Pinned onnx-asr Parakeet CUDA and CPU adapters over bounded PCM windows."""
from __future__ import annotations

import logging
import math
import os
import time

from .parakeet_int8_check import int8_products_are_exact
from .parakeet_segments import (SAMPLE_RATE, InvalidParakeetOutput, read_silent_speech_again,
                                token_scores, token_words)

_LOGGER = logging.getLogger(__name__)

_ONNX_MODEL_NAMES = {
    'parakeet-tdt-0.6b-v2': 'nemo-parakeet-tdt-0.6b-v2',
    'nemo-parakeet-tdt-0.6b-v2': 'nemo-parakeet-tdt-0.6b-v2',
    'parakeet-tdt-0.6b-v3': 'nemo-parakeet-tdt-0.6b-v3',
    'nemo-parakeet-tdt-0.6b-v3': 'nemo-parakeet-tdt-0.6b-v3',
}

_MAX_CPU_INTRA_THREADS = 8
_INV_INT16_SCALE = 1.0 / 32768.0
# Mean log probability of the tokens from which a second reading of left out speech is used.
_SURE_LOG_PROBABILITY = -.3
# Variable-length 0.5-18.7 s audio windows benefit from kSameAsRequested
# (avoiding power-of-two VRAM spikes on 6-8 GB GPUs) and HEURISTIC cuDNN
# algorithm selection (avoiding per-shape exhaustive benchmark stalls).
_CUDA_PROVIDER_OPTIONS = {
    'arena_extend_strategy': 'kSameAsRequested',
    'cudnn_conv_algo_search': 'HEURISTIC',
    'do_copy_in_default_stream': '1',
}


def _recommended_cpu_intra_threads(cpu_count: int | None = None) -> int:
    """Return a physical-core-friendly intra-op thread count for CPU int8 ASR."""
    if isinstance(cpu_count, int) and not isinstance(cpu_count, bool) and cpu_count > 0:
        logical = cpu_count
    else:
        proc_cpus = getattr(os, 'process_cpu_count', None)
        logical = (proc_cpus() if callable(proc_cpus) else None) or os.cpu_count() or 1
    if logical >= 4:
        return max(1, min(_MAX_CPU_INTRA_THREADS, logical // 2))
    return max(1, logical)


def _build_session_options(ort, *, intra_threads: int | None = None, disable_spinning: bool = False):
    """Build tuned ONNX Runtime SessionOptions when supported by the runtime."""
    factory = getattr(ort, 'SessionOptions', None)
    if not callable(factory):
        return None
    so = factory()
    graph_level = getattr(getattr(ort, 'GraphOptimizationLevel', None), 'ORT_ENABLE_ALL', None)
    if graph_level is not None:
        so.graph_optimization_level = graph_level
    exec_mode = getattr(getattr(ort, 'ExecutionMode', None), 'ORT_SEQUENTIAL', None)
    if exec_mode is not None:
        so.execution_mode = exec_mode
    so.enable_cpu_mem_arena = True
    so.enable_mem_pattern = True
    so.inter_op_num_threads = 1
    if intra_threads is not None and intra_threads > 0:
        so.intra_op_num_threads = int(intra_threads)
    if disable_spinning:
        add_entry = getattr(so, 'add_session_config_entry', None)
        if callable(add_entry):
            add_entry('session.intra_op.allow_spinning', '0')
    return so


def _build_exact_int8_options(ort, *, intra_threads: int):
    """Return tuned options with exact int8 maths, or None when the runtime has no such option.

    x64 processors without VNNI add up int8 products in 16 bits, which overflows
    without an error and garbles the text. The entry makes ONNX Runtime use its
    exact, slower maths. It also acts on processors with VNNI and costs speed
    there, so it is set only after the check. A runtime that does not know the key
    stores and ignores it; a refused entry is a RuntimeError.
    """
    so = _build_session_options(ort, intra_threads=intra_threads)
    add_entry = getattr(so, 'add_session_config_entry', None)
    if not callable(add_entry):
        return None
    try:
        add_entry('session.x64quantprecision', '1')
    except RuntimeError:
        return None
    return so


def _exact_int8_options_if_needed(ort, *, intra_threads: int):
    """Return exact int8 options when this processor overflows, or None for the normal ones."""
    try:
        if int8_products_are_exact(ort, _build_session_options(ort, intra_threads=1)):
            _LOGGER.info('Parakeet int8 check: no overflow, normal maths')
            return None
        finding = 'overflow found'
    except Exception as error:  # right text comes before speed
        finding = f'check failed ({type(error).__name__})'
    so = _build_exact_int8_options(ort, intra_threads=intra_threads)
    _LOGGER.info('Parakeet int8 check: %s, exact maths %s', finding,
                 'on' if so is not None else 'not available in this runtime')
    return so


def cpu_model_options(ort, *, intra_threads: int | None = None):
    """The options of the encoder and the decoder on the processor, with exact int8 maths where it is needed."""
    threads = _recommended_cpu_intra_threads() if intra_threads is None else intra_threads
    return (_exact_int8_options_if_needed(ort, intra_threads=threads)
            or _build_session_options(ort, intra_threads=threads))


def _resolve_onnx_model_name(model_id: str) -> str:
    key = str(model_id or 'parakeet-tdt-0.6b-v3').strip()
    return _ONNX_MODEL_NAMES.get(key, 'nemo-parakeet-tdt-0.6b-v3')


class _BaseOnnxParakeet:
    device = ''
    compute_type = 'float32'
    _provider = ''
    _quantization = None
    _unavailable_code = 'PARAKEET_GPU_UNAVAILABLE'

    def __init__(self, model_dir: str, vad_dir: str = '', *, model_id: str = 'parakeet-tdt-0.6b-v3'):
        self.model_dir = model_dir
        self.vad_dir = vad_dir
        self.model_id = model_id
        self.model = None

    @staticmethod
    def _sessions(value, seen=None):
        seen = set() if seen is None else seen
        if id(value) in seen:
            return []
        seen.add(id(value))
        if hasattr(value, 'get_providers') and hasattr(value, 'run'):
            return [value]
        sessions = []
        for name in ('asr', 'vad', 'encoder', 'decoder', 'encoder_session',
                     'decoder_session', 'session', 'model', '_model', '_encoder',
                     '_decoder_joint'):
            child = getattr(value, name, None)
            if child is not None:
                sessions.extend(_BaseOnnxParakeet._sessions(child, seen))
        return sessions

    def _provider_options(self):
        if self._provider == 'CUDAExecutionProvider':
            return [dict(_CUDA_PROVIDER_OPTIONS)]
        return None

    def load_model(self):
        import onnx_asr
        import onnxruntime as ort
        if self._provider not in ort.get_available_providers():
            raise RuntimeError(self._unavailable_code)
        provider_options = self._provider_options()
        # Silero VAD is a small sequential LSTM; single-threaded non-spinning
        # options avoid spawning an idle thread pool on every window.
        vad_sess_options = _build_session_options(ort, intra_threads=1, disable_spinning=True)
        asr_intra_threads = _recommended_cpu_intra_threads() if self.device == 'cpu' else 1
        asr_sess_options = _build_session_options(ort, intra_threads=asr_intra_threads)

        vad_kwargs = {'path': self.vad_dir, 'providers': [self._provider]}
        if vad_sess_options is not None:
            vad_kwargs['sess_options'] = vad_sess_options
        if provider_options is not None:
            vad_kwargs['provider_options'] = provider_options
        vad = onnx_asr.load_vad('silero', **vad_kwargs)

        load_kwargs = {'path': self.model_dir, 'providers': [self._provider]}
        if asr_sess_options is not None:
            load_kwargs['sess_options'] = asr_sess_options
        if provider_options is not None:
            load_kwargs['provider_options'] = provider_options
        if self._quantization is not None:
            load_kwargs['quantization'] = self._quantization
        exact_options = None
        if self.device == 'cpu' and self._quantization == 'int8':
            exact_options = _exact_int8_options_if_needed(ort, intra_threads=asr_intra_threads)
        if exact_options is not None:
            # onnx-asr opens the encoder and the decoder with asr_config, and the
            # resamplers with sess_options.
            load_kwargs['asr_config'] = {'sess_options': exact_options, 'providers': [self._provider]}

        def open_model(**changes):
            return self._open_model(onnx_asr, vad, {**load_kwargs, **changes})
        model = self._open_start_copy(ort, open_model, exact=exact_options is not None, intra_threads=asr_intra_threads)
        if model is None:
            model = open_model()
        self._verified_maps_after_infer = False
        self._verified_maps_after_nonsilent_infer = False
        self._verified_maps_after_speech_infer = False
        self._pinned_ort_root = None
        if self.device == 'cuda':
            # Linux: every mapped CUDA/cuDNN library must be CUDA 13 from the
            # pinned runtime (one source per process); anything else fails closed.
            from .parakeet_bootstrap import pinned_runtime_root, verify_linux_cuda_library_sources
            self._pinned_ort_root = pinned_runtime_root(ort)
            try:
                verify_linux_cuda_library_sources(self._pinned_ort_root)
            except RuntimeError as error:
                raise RuntimeError(self._unavailable_code) from error
        self.model = model

    def _open_model(self, onnx_asr, vad, load_kwargs: dict):
        model = onnx_asr.load_model(_resolve_onnx_model_name(self.model_id), **load_kwargs)
        model = model.with_vad(vad, batch_size=1, threshold=.5, neg_threshold=.35,
                               min_speech_duration_ms=250, min_silence_duration_ms=500,
                               max_speech_duration_s=20, speech_pad_ms=30).with_timestamps()
        sessions = self._sessions(model)
        if len(sessions) < 3 or any(session.get_providers()[0] != self._provider
                                    for session in sessions):
            raise RuntimeError(self._unavailable_code)
        for session in sessions:
            session.disable_fallback()
        return model

    def _open_start_copy(self, ort, open_model, *, exact: bool, intra_threads: int):
        """Only the processor has a copy for a faster start."""
        return None

    def _verify_cuda_maps(self) -> None:
        from .parakeet_bootstrap import pinned_runtime_root, verify_linux_cuda_library_sources
        root = getattr(self, '_pinned_ort_root', None)
        if not root:
            import onnxruntime as ort
            root = pinned_runtime_root(ort)
            self._pinned_ort_root = root
        try:
            verify_linux_cuda_library_sources(root)
        except RuntimeError as error:
            raise RuntimeError(self._unavailable_code) from error

    def transcribe_window(self, pcm: bytes, *, input_start: float, input_end: float):
        if self.model is None:
            raise RuntimeError('Parakeet model is not loaded.')
        import numpy as np
        if len(pcm) % 2:
            raise InvalidParakeetOutput('Invalid PCM length.')
        samples = np.frombuffer(pcm, dtype='<i2')
        if len(samples) == 0:
            return []
        has_nonzero = bool(samples.any())
        # Skip Silero VAD + Conformer execution for pure digital-silence windows
        # (short-circuits at the first non-zero sample in C for active speech),
        # except before the first CUDA window when lazy VAD/CUDA maps must be
        # verified. We also re-verify after the first non-silent window and the
        # first window that yields speech so lazily dlopen'd cuDNN 9 sub-libs
        # cannot slip past a recording that begins with digital silence.
        verified_first = getattr(self, '_verified_maps_after_infer', False)
        if (self.device != 'cuda' or verified_first) and not has_nonzero:
            return []
        audio = samples.astype(np.float32)
        audio *= _INV_INT16_SCALE
        words, speech, _ = self._read(audio, input_start, input_end)
        if self.device == 'cuda':
            need_verify = (
                not verified_first
                or (has_nonzero and not getattr(self, '_verified_maps_after_nonsilent_infer', False))
                or (speech and not getattr(self, '_verified_maps_after_speech_infer', False))
            )
            if need_verify:
                self._verify_cuda_maps()
                self._verified_maps_after_infer = True
                if has_nonzero:
                    self._verified_maps_after_nonsilent_infer = True
                if speech:
                    self._verified_maps_after_speech_infer = True

        def read(*piece):
            heard, _, confidence = self._read(*piece)
            return heard if confidence >= _SURE_LOG_PROBABILITY else []
        return read_silent_speech_again(read, audio, words, speech, input_start)

    def _read(self, audio, input_start: float,
              input_end: float) -> tuple[list[dict], list[tuple[float, float]], float]:
        """Return the words, where the voice detection heard speech, and the mean log probability of the tokens."""
        words = []
        speech = []
        log_probabilities = []
        for segment in self.model.recognize(audio, sample_rate=SAMPLE_RATE):
            speech.append((input_start + float(segment.start), input_start + float(segment.end)))
            tokens = getattr(segment, 'tokens', None)
            starts = getattr(segment, 'timestamps', None)
            if tokens is None or starts is None or len(tokens) != len(starts):
                raise InvalidParakeetOutput('ONNX tokens and timestamps differ.')
            words.extend(token_words([{'text': text, 'start': start}
                                      for text, start in zip(tokens, starts)],
                                     input_start=input_start, input_end=input_end,
                                     segment_start=float(segment.start),
                                     segment_end=float(segment.end), starts_only=True))
            log_probabilities.extend(token_scores(getattr(segment, 'logprobs', None), len(tokens), -math.inf, 0.0))
        confidence = sum(log_probabilities) / len(log_probabilities) if log_probabilities else -math.inf
        return words, speech, confidence


class CudaParakeet(_BaseOnnxParakeet):
    device = 'cuda'
    compute_type = 'float32'
    _provider = 'CUDAExecutionProvider'
    _quantization = None
    _unavailable_code = 'PARAKEET_GPU_UNAVAILABLE'


class CpuParakeet(_BaseOnnxParakeet):
    device = 'cpu'
    compute_type = 'int8'
    _provider = 'CPUExecutionProvider'
    _quantization = 'int8'
    _unavailable_code = 'PARAKEET_CPU_UNAVAILABLE'

    def __init__(self, model_dir: str, vad_dir: str = '', *, model_id: str = 'parakeet-tdt-0.6b-v3',
                 start_copy_dir: str = '', start_copy_key: str = ''):
        super().__init__(model_dir, vad_dir, model_id=model_id)
        self._start_copy_dir = start_copy_dir
        self._start_copy_key = start_copy_key
        # 'none', 'used', 'other-computer' (the key differs) or 'failed'. All but 'used' loaded the pinned files.
        self.start_copy = 'none'
        self.load_seconds = None

    def load_model(self):
        started = time.perf_counter()
        super().load_model()
        self.load_seconds = time.perf_counter() - started

    def _open_start_copy(self, ort, open_model, *, exact: bool, intra_threads: int):
        """Open the optimized copy (`parakeet_start_copy.py`), or return None for the pinned files."""
        if not self._start_copy_dir:
            return None
        from .parakeet_start_copy import machine_key, options_for_copy
        try:
            build = _build_exact_int8_options if exact else _build_session_options
            options = build(ort, intra_threads=intra_threads)
            if machine_key(ort, options) != self._start_copy_key:
                self.start_copy = 'other-computer'
                return None
            model = open_model(path=self._start_copy_dir, asr_config={
                'sess_options': options_for_copy(ort, options), 'providers': [self._provider]})
        except Exception as error:  # the pinned files are always there
            _LOGGER.warning('The copy for a faster start was not used: %s', type(error).__name__)
            self.start_copy = 'failed'
            return None
        self.start_copy = 'used'
        return model
