"""Local-only Parakeet MLX adapter; no hub resolver or long-file merge path."""
from __future__ import annotations

import json
from pathlib import Path

from .parakeet_segments import (InvalidParakeetOutput, loud_parts, read_silent_speech_again,
                                token_scores, token_words)


def _clear_mlx_cache(mx) -> None:
    """Release MLX's Metal buffer cache between windows to bound peak unified memory."""
    clear = getattr(mx, 'clear_cache', None)
    if callable(clear):
        try:
            clear()
        except Exception:
            pass
        return
    metal = getattr(mx, 'metal', None)
    metal_clear = getattr(metal, 'clear_cache', None) if metal is not None else None
    if callable(metal_clear):
        try:
            metal_clear()
        except Exception:
            pass


_CACHE_CLEAR_INTERVAL = 4
# Mean confidence of the tokens (parakeet-mlx: 1 is no doubt, 0 is every token as likely) from which a second
# reading of left out speech is used.
_SURE_CONFIDENCE = .94


class MetalParakeet:
    device = 'metal'
    compute_type = 'bfloat16'

    def __init__(self, model_dir: str):
        self.model_dir = Path(model_dir)
        self.model = None
        self.mx = None
        self._dtype = None
        self.compute_type = 'bfloat16'
        self._decoding_config = None
        self._window_count = 0

    def clear_cache(self) -> None:
        if self.mx is not None:
            _clear_mlx_cache(self.mx)

    def load_model(self):
        config_path = self.model_dir / 'config.json'
        weights_path = self.model_dir / 'model.safetensors'
        if not config_path.is_file() or not weights_path.is_file():
            raise FileNotFoundError('PARAKEET_ARTIFACT_INVALID')
        import mlx.core as mx
        from mlx.utils import tree_flatten, tree_unflatten
        from parakeet_mlx.utils import from_config
        if not mx.metal.is_available():
            raise RuntimeError('PARAKEET_GPU_UNAVAILABLE')
        mx.set_default_device(mx.gpu)
        probe = mx.ones((2, 2), dtype=mx.float32).sum()
        mx.eval(probe)
        if float(probe) != 4.0:
            raise RuntimeError('PARAKEET_GPU_UNAVAILABLE')
        with config_path.open(encoding='utf-8') as source:
            config = json.load(source)
        model = from_config(config)
        model.load_weights(str(weights_path))
        # Qualified on Apple Silicon (0.00% WER regression on baseline fixture,
        # ~68-70% lower peak Python RSS, ~46% lower Metal peak memory, ~13-22% faster).
        # Report actual execution precision truthfully (M11).
        bf16_dtype = getattr(mx, 'bfloat16', None)
        if bf16_dtype is not None:
            target_dtype = bf16_dtype
            self.compute_type = 'bfloat16'
        else:
            target_dtype = mx.float32
            self.compute_type = 'float32'
        model.update(tree_unflatten([(key, value.astype(target_dtype))
                                     for key, value in tree_flatten(model.parameters())]))
        mx.eval(*[value for _, value in tree_flatten(model.parameters())])
        _clear_mlx_cache(mx)
        self.mx = mx
        self.model = model
        self._dtype = target_dtype
        self._window_count = 0
        try:
            from parakeet_mlx.parakeet import DecodingConfig, Greedy
            self._decoding_config = DecodingConfig(decoding=Greedy())
        except Exception:
            self._decoding_config = None

    def transcribe_window(self, pcm: bytes, *, input_start: float, input_end: float):
        if self.model is None:
            raise RuntimeError('Parakeet model is not loaded.')
        import numpy as np
        if len(pcm) % 2:
            raise InvalidParakeetOutput('Invalid PCM length.')
        audio = np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768.0
        words, _ = self._read(audio, input_start, input_end)
        # There is no voice detection here: sound clearly above the quiet level stands for speech.
        loud = [(input_start + start, input_start + end) for start, end in loud_parts(audio)]

        def read(*piece):
            heard, confidence = self._read(*piece)
            return heard if confidence >= _SURE_CONFIDENCE else []
        return read_silent_speech_again(read, audio, words, loud, input_start)

    def _read(self, samples, input_start: float, input_end: float) -> tuple[list[dict], float]:
        """Return the words of the audio and the mean confidence of its tokens."""
        if len(samples) < self.model.preprocessor_config.hop_length:
            return [], 0.0
        from parakeet_mlx.audio import get_logmel
        decoding_config = self._decoding_config
        if decoding_config is None:
            from parakeet_mlx.parakeet import DecodingConfig, Greedy
            decoding_config = DecodingConfig(decoding=Greedy())
            self._decoding_config = decoding_config
        mx = self.mx
        audio = None
        mel = None
        failed = False
        try:
            # Keep log-mel FFT/filterbank preprocessing in float32, then cast to
            # the model's inference dtype (bfloat16 on Apple Silicon Metal).
            audio = mx.array(samples)
            mel = get_logmel(audio, self.model.preprocessor_config)
            if self._dtype is not None and self._dtype != mx.float32:
                mel = mel.astype(self._dtype)
            result = self.model.generate(mel, decoding_config=decoding_config)[0]
            tokens = getattr(result, 'tokens', None)
            if tokens is None:
                raise InvalidParakeetOutput('Aligned tokens are missing.')
            raw_tokens = [{'text': token.text, 'start': token.start,
                           'duration': token.duration} for token in tokens]
            scores = token_scores([getattr(token, 'confidence', None) for token in tokens], len(tokens), 0.0, 1.0)
        except Exception:
            failed = True
            raise
        finally:
            audio = None
            mel = None
            self._window_count += 1
            if failed or (self._window_count % _CACHE_CLEAR_INTERVAL == 0):
                _clear_mlx_cache(mx)
        confidence = sum(scores) / len(scores) if scores else 0.0
        return token_words(raw_tokens, input_start=input_start, input_end=input_end), confidence
