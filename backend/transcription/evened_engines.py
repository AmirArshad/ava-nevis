"""Which engines hear quiet speech raised (`evened_sound.py`). One line switches an engine.

An engine is on when public clips showed a big gain on quiet speech, at most a small loss on normal speech and not clearly
more words in sound without speech. Qwen3-ASR is on by the owner's decision and was not measured. An engine that
is not in the table is off.
"""

EVENED_OUT = {
    "parakeet-cpu": True,
    "parakeet-cuda": True,
    "parakeet-mlx": True,
    "qwen3-asr-0.6b": True,
    "qwen3-asr-1.7b": True,
    "tinyasr": True,
}
