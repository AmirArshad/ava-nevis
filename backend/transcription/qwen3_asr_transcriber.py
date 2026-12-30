"""Offline Qwen3-ASR transcriber adapter backed by the CrispASR GGML CLI.

Zero ``onnxruntime`` imports anywhere in this module or its dependencies so
non-AVX2 Windows CPUs (e.g., Intel Ivy Bridge i5-3470) never hit 0xC000001D.
"""

from __future__ import annotations

import json
import math
import os
import re
import subprocess
import unicodedata
import wave
from functools import partial
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple, Union

from common.word_key import CURRENCY, DECIMAL_POINT, NUMBER_START, SIGN

from .base_transcriber import BaseTranscriber
from .captions import (
    build_caption_cues,
    build_captions_payload,
    hash_transcript_text,
    write_captions_sidecar_atomic,
    write_text_atomic,
)
from .formatting import build_transcript_markdown, read_recorded_at
from .evened_engines import EVENED_OUT
from .qwen3_asr_chunking import (
    AudioChunk,
    AudioChunkPlan,
    DEFAULT_MAX_CHUNK_SEC,
    DEFAULT_OVERLAP_SEC,
    HARD_MAX_CHUNK_SEC,
    Qwen3AsrChunkingError,
    SAMPLE_RATE,
    cleanup_jailed_temp_dir,
    create_jailed_temp_dir,
    decode_heard_chunk,
    iter_audio_chunks,
    plan_audio_chunks,
    run_program,
)


DEFAULT_MODEL_ID = "qwen3-asr-0.6b"
DEFAULT_CHUNK_TIMEOUT_SEC = 300.0
DEFAULT_VALIDATE_TIMEOUT_SEC = 15.0
DEFAULT_VALIDATE_INFERENCE_TIMEOUT_SEC = 60.0
MAX_CONTEXT_CHARS = 1000

_MODEL_BACKEND_MAP = {
    "qwen3-asr-0.6b": "qwen3",
    "qwen3-0.6b": "qwen3",
    "0.6b": "qwen3",
    "qwen3": "qwen3",
    "qwen3-asr-1.7b": "qwen3-1.7b",
    "qwen3-1.7b": "qwen3-1.7b",
    "1.7b": "qwen3-1.7b",
}

_MODEL_LABELS = {
    "qwen3-asr-0.6b": "Qwen3-ASR 0.6B",
    "qwen3-asr-1.7b": "Qwen3-ASR 1.7B",
}

_LANGUAGE_NAMES = {
    "fa": "Persian",
    "en": "English",
    "ar": "Arabic",
    "fr": "French",
    "de": "German",
    "es": "Spanish",
    "it": "Italian",
    "pt": "Portuguese",
    "ru": "Russian",
    "tr": "Turkish",
    "zh": "Chinese",
    "ja": "Japanese",
    "ko": "Korean",
    "hi": "Hindi",
    "nl": "Dutch",
    "pl": "Polish",
    "sv": "Swedish",
    "cs": "Czech",
    "da": "Danish",
    "el": "Greek",
    "fi": "Finnish",
    "fil": "Filipino",
    "hu": "Hungarian",
    "id": "Indonesian",
    "mk": "Macedonian",
    "ms": "Malay",
    "ro": "Romanian",
    "th": "Thai",
    "vi": "Vietnamese",
    "yue": "Cantonese",
}
_LANGUAGE_ALIASES = {name.lower(): code for code, name in _LANGUAGE_NAMES.items()}
_LANGUAGE_ALIASES.update({"farsi": "fa", "mandarin": "zh"})

_TIMESTAMP_RE = re.compile(
    r"^\s*(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?\s*$"
)
_WHITESPACE_RE = re.compile(r"\s+")
_STDERR_DETECTED_LANG_RE = re.compile(
    r"crispasr\[qwen3\]:\s*detected\s+['\"]([a-zA-Z_-]+)['\"]",
    re.IGNORECASE,
)
# Preserve Persian ZWNJ (\u200c) and ZWJ (\u200d) while stripping control characters.
_PRESERVED_FORMAT_CHARS = frozenset({"\u200c", "\u200d"})


class Qwen3AsrError(RuntimeError):
    """Base error for Qwen3-ASR transcription operations."""


class Qwen3AsrValidationError(Qwen3AsrError):
    """Raised when runtime binary or GGUF model validation fails."""


class Qwen3AsrProcessError(Qwen3AsrError):
    """Raised when CrispASR exits non-zero or times out."""

    def __init__(self, message: str, *, exit_code: Optional[int] = None, stderr: str = "") -> None:
        super().__init__(message)
        self.exit_code = exit_code
        self.stderr = stderr


class Qwen3AsrGpuError(Qwen3AsrError):
    """Raised when CrispASR did not use the graphics card it was asked to use."""

    def __init__(self) -> None:
        # Main reads the code at the start of the text.
        super().__init__(
            "QWEN3_ASR_GPU_UNAVAILABLE: Qwen3-ASR could not use the graphics card (GPU), so nothing was transcribed.")


class Qwen3AsrCancelledError(Qwen3AsrError):
    """Raised when transcription is cancelled mid-flight."""


# CrispASR v0.8.61 ends with code 0 also when it could not start the graphics card and used the processor, and
# when a calculation failed and text is missing. Only its own lines on stderr say so. They are printed with
# `-np` too. The names of the devices are those of ggml: MTL0, CUDA0. Check these texts when the pin changes.
_GPU_IN_USE_RE = {
    "metal": re.compile(r"^crispasr_init_gpu_backend: using preferred GPU backend: MTL\d+\b", re.MULTILINE),
    "cuda": re.compile(r"^crispasr_init_gpu_backend: using preferred GPU backend: CUDA\d+\b", re.MULTILINE),
}
_GPU_FALLBACK_RE = re.compile(
    r"^(?:crispasr_init_gpu_backend: .*falling back to (?:auto|CPU)\b|qwen3_asr: layer offload:)", re.MULTILINE)
_FAILED_INSIDE_RE = re.compile(
    r"^(?:crispasr\[qwen3\]: (?:(?:encoder|tokenize|embed|kv_init|prefill) failed\b|could not resolve <\|audio_pad\|> id)"
    r"|qwen3_asr: (?:failed to alloc (?:conv|encoder|embed|llm_kv) graph\b|failed to allocate kv buffer\b"
    r"|(?:conv|encoder|embed|llm_kv) graph compute failed\b|kv overflow\b))",
    re.MULTILINE,
)
# Settings of CrispASR that move a part of the model to the processor, or to another card.
_DEVICE_ENV_KEYS = ("CRISPASR_N_GPU_LAYERS", "CRISPASR_KV_ON_CPU", "CRISPASR_ARG_DEVICE")


def crispasr_env() -> Dict[str, str]:
    """The environment of this process without the settings that change where CrispASR calculates."""
    return {key: value for key, value in os.environ.items() if key.upper() not in _DEVICE_ENV_KEYS}


def assert_gpu_used(gpu_backend: str, stderr_text: str) -> None:
    """Refuse a run that was asked for a graphics card and does not prove that it had it."""
    in_use = _GPU_IN_USE_RE.get(gpu_backend)
    if in_use and (not in_use.search(stderr_text) or _GPU_FALLBACK_RE.search(stderr_text)):
        raise Qwen3AsrGpuError()


def default_cpu_threads(cpu_count: Optional[int] = None) -> int:
    """Return a bounded sensible thread count for GGML CPU execution."""
    detected = cpu_count if cpu_count is not None else (os.cpu_count() or 4)
    cores = max(1, int(detected))
    if cores <= 4:
        return cores
    return min(8, max(4, cores // 2))


def normalize_model_id(model_id: Optional[str]) -> str:
    raw = str(model_id or DEFAULT_MODEL_ID).strip().lower()
    if raw in ("qwen3-asr-1.7b", "qwen3-1.7b", "1.7b"):
        return "qwen3-asr-1.7b"
    if raw in ("qwen3-asr-0.6b", "qwen3-0.6b", "0.6b", "qwen3", ""):
        return "qwen3-asr-0.6b"
    raise Qwen3AsrValidationError(f"Unsupported Qwen3-ASR model ID: {model_id!r}")


def resolve_crispasr_backend(model_id: Optional[str]) -> str:
    canonical = normalize_model_id(model_id)
    return _MODEL_BACKEND_MAP[canonical]


def normalize_device(device: Optional[str]) -> Tuple[str, str]:
    """Return ``(gpu_backend_flag, metadata_device)`` for a requested device."""
    raw = str(device or "cpu").strip().lower()
    if raw == "cpu":
        return "cpu", "cpu"
    if raw == "cuda":
        return "cuda", "cuda"
    if raw in ("metal", "mps"):
        return "metal", "mps" if raw == "mps" else "metal"
    raise Qwen3AsrValidationError(f"Unsupported Qwen3-ASR device: {device!r}")


def normalize_language_code(language: Optional[str]) -> Optional[str]:
    """Normalize a language hint or detected language to lowercase ISO code or ``None``."""
    raw = str(language or "").strip().lower()
    if not raw or raw in ("auto", "unknown", "none", "und"):
        return None
    # Strip locale/region suffix like fa-IR or en_US -> fa / en.
    primary = re.split(r"[-_]", raw, maxsplit=1)[0]
    return primary if primary in _LANGUAGE_NAMES else _LANGUAGE_ALIASES.get(primary)


def _language_label(code: Optional[str]) -> str:
    if not code:
        return "Auto-detected"
    if code == "fa":
        return "Persian (Farsi)"
    return _LANGUAGE_NAMES.get(code, code.upper())


def sanitize_context_terms(raw: Any, max_chars: int = MAX_CONTEXT_CHARS) -> str:
    """Strip control chars, collapse whitespace, and bound length for CLI ``--context``."""
    if raw is None:
        return ""
    text = str(raw)
    if not text:
        return ""

    cleaned_chars: List[str] = []
    for ch in text:
        if ch in _PRESERVED_FORMAT_CHARS:
            cleaned_chars.append(ch)
            continue
        codepoint = ord(ch)
        if codepoint < 0x20 or (0x7F <= codepoint <= 0x9F):
            # Replace line breaks and tabs with space so tokens don't glue together.
            if ch in ("\n", "\r", "\t"):
                cleaned_chars.append(" ")
            continue
        cat = unicodedata.category(ch)
        if cat in ("Cc", "Cf", "Cs", "Co"):
            continue
        cleaned_chars.append(ch)

    collapsed = _WHITESPACE_RE.sub(" ", "".join(cleaned_chars)).strip()
    limit = max(0, int(max_chars))
    if limit == 0 or not collapsed:
        return ""
    if len(collapsed) <= limit:
        return collapsed

    truncated = collapsed[:limit]
    # Avoid cutting mid-word when a whitespace boundary exists in the latter half.
    last_space = truncated.rfind(" ")
    if last_space >= limit // 2:
        truncated = truncated[:last_space]
    return truncated.strip()


def build_crispasr_command(
    *,
    runtime_bin: str,
    model_path: str,
    model_id: str,
    wav_chunk_path: str,
    output_prefix: str,
    language: str = "auto",
    context_terms: str = "",
    device: str = "cpu",
    threads: Optional[int] = None,
) -> List[str]:
    """Build the verified ``crispasr`` CLI argument vector."""
    backend = resolve_crispasr_backend(model_id)
    gpu_backend, _ = normalize_device(device)
    lang_code = normalize_language_code(language) or "auto"
    sanitized_context = sanitize_context_terms(context_terms)
    thread_count = max(1, int(threads)) if threads is not None else default_cpu_threads()

    cmd: List[str] = [
        str(runtime_bin),
        "--backend",
        backend,
        "-m",
        str(model_path),
        "-f",
        str(wav_chunk_path),
        "-l",
        lang_code,
        "--gpu-backend",
        gpu_backend,
    ]
    if gpu_backend == "cpu":
        cmd.append("-ng")
    cmd.extend(["-t", str(thread_count)])
    if sanitized_context:
        # CrispASR rejects `--context=<val>` as an unknown argument; prepend a
        # leading space when the value starts with '-' so it can never be parsed
        # as a CLI flag while preserving terms such as "-5 dB".
        safe_context = f" {sanitized_context}" if sanitized_context.startswith("-") else sanitized_context
        cmd.extend(["--context", safe_context])
    cmd.extend(["-oj", "-of", str(output_prefix)])
    if lang_code == "auto":
        # Keep Qwen's native detection diagnostic. Disable external language
        # identification on the CLI's token-limit retry.
        cmd.extend(["--lid-backend", "off"])
    else:
        cmd.append("-np")
    return cmd


def _parse_timestamp_str(value: Any) -> Optional[float]:
    if value is None:
        return None
    if isinstance(value, (int, float)) and math.isfinite(value):
        return max(0.0, float(value))
    text = str(value).strip()
    match = _TIMESTAMP_RE.match(text)
    if not match:
        return None
    hours = int(match.group(1) or 0)
    minutes = int(match.group(2))
    seconds = int(match.group(3))
    frac_str = match.group(4) or "0"
    millis = int(frac_str.ljust(3, "0")[:3])
    return hours * 3600.0 + minutes * 60.0 + seconds + millis / 1000.0


def _to_finite_nonneg_float(value: Any) -> Optional[float]:
    if value is None:
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num):
        return None
    return max(0.0, num)


def _clean_segment_text(value: Any) -> str:
    return _WHITESPACE_RE.sub(" ", str(value or "")).strip()


def _extract_language_from_payload(payload: Dict[str, Any]) -> Optional[str]:
    # v0.8.61 crispasr.language echoes -l, even when the model never detected it.
    candidates = [
        (payload.get("result") or {}).get("language") if isinstance(payload.get("result"), dict) else None,
        payload.get("detected_language"),
        payload.get("detectedLanguage"),
        payload.get("language"),
    ]
    for candidate in candidates:
        code = normalize_language_code(candidate)
        if code:
            return code
    return None


def _extract_language_from_stderr(stderr_text: str) -> Optional[str]:
    if not stderr_text:
        return None
    match = _STDERR_DETECTED_LANG_RE.search(stderr_text)
    if not match:
        return None
    return normalize_language_code(match.group(1))


def parse_crispasr_output(
    json_path: Optional[Union[str, Path]],
    *,
    stdout_text: str = "",
    stderr_text: str = "",
    chunk_duration_sec: float = 0.0,
) -> Tuple[List[Dict[str, Any]], Optional[str]]:
    """Parse CrispASR JSON output (with stdout fallback) into chunk-local segments + language."""
    segments: List[Dict[str, Any]] = []
    detected_language: Optional[str] = None
    payload: Optional[Dict[str, Any]] = None

    if json_path is not None:
        path = Path(json_path)
        if path.is_file():
            raw_json = path.read_text(encoding="utf-8", errors="replace").strip()
            if raw_json:
                try:
                    parsed = json.loads(raw_json)
                    if isinstance(parsed, dict):
                        payload = parsed
                except json.JSONDecodeError as exc:
                    raise Qwen3AsrProcessError(f"CrispASR wrote malformed JSON: {exc}") from exc

    if payload is not None:
        detected_language = _extract_language_from_payload(payload)

        raw_transcription = payload.get("transcription")
        if isinstance(raw_transcription, list) and raw_transcription:
            for item in raw_transcription:
                if not isinstance(item, dict):
                    continue
                text = _clean_segment_text(item.get("text"))
                if not text:
                    continue
                start_sec: Optional[float] = None
                end_sec: Optional[float] = None
                offsets = item.get("offsets")
                if isinstance(offsets, dict):
                    start_ms = _to_finite_nonneg_float(offsets.get("from"))
                    end_ms = _to_finite_nonneg_float(offsets.get("to"))
                    if start_ms is not None:
                        start_sec = start_ms / 1000.0
                    if end_ms is not None:
                        end_sec = end_ms / 1000.0
                timestamps = item.get("timestamps")
                if (start_sec is None or end_sec is None) and isinstance(timestamps, dict):
                    if start_sec is None:
                        start_sec = _parse_timestamp_str(timestamps.get("from"))
                    if end_sec is None:
                        end_sec = _parse_timestamp_str(timestamps.get("to"))
                if start_sec is None:
                    start_sec = 0.0
                if end_sec is None or end_sec < start_sec:
                    end_sec = max(start_sec, chunk_duration_sec)
                segments.append({"start": round(start_sec, 3), "end": round(end_sec, 3), "text": text})

        raw_segments = payload.get("segments")
        if not segments and isinstance(raw_segments, list) and raw_segments:
            for item in raw_segments:
                if not isinstance(item, dict):
                    continue
                text = _clean_segment_text(item.get("text"))
                if not text:
                    continue
                start_sec = _to_finite_nonneg_float(item.get("start"))
                end_sec = _to_finite_nonneg_float(item.get("end"))
                if start_sec is None:
                    start_ms = _to_finite_nonneg_float(
                        item.get("startMs") if item.get("startMs") is not None else item.get("start_ms")
                    )
                    if start_ms is not None:
                        start_sec = start_ms / 1000.0
                if end_sec is None:
                    end_ms = _to_finite_nonneg_float(
                        item.get("endMs") if item.get("endMs") is not None else item.get("end_ms")
                    )
                    if end_ms is not None:
                        end_sec = end_ms / 1000.0
                if start_sec is None:
                    start_sec = 0.0
                if end_sec is None or end_sec < start_sec:
                    end_sec = max(start_sec, chunk_duration_sec)
                segments.append({"start": round(start_sec, 3), "end": round(end_sec, 3), "text": text})

        if not segments:
            top_text = _clean_segment_text(payload.get("text"))
            if top_text:
                segments.append({
                    "start": 0.0,
                    "end": round(max(0.0, chunk_duration_sec), 3),
                    "text": top_text,
                })

    if not segments:
        fallback_text = _clean_segment_text(stdout_text)
        if fallback_text:
            segments.append({
                "start": 0.0,
                "end": round(max(0.0, chunk_duration_sec), 3),
                "text": fallback_text,
            })

    if not detected_language and stderr_text:
        detected_language = _extract_language_from_stderr(stderr_text)

    return segments, detected_language


def offset_chunk_segments(
    chunk_segments: Sequence[Dict[str, Any]],
    *,
    chunk_start_sec: float,
    chunk_duration_sec: float,
    total_duration_sec: Optional[float] = None,
) -> List[Dict[str, Any]]:
    """Shift chunk-local segment timestamps by ``chunk_start_sec`` and bound them cleanly."""
    shifted: List[Dict[str, Any]] = []
    max_local = max(0.0, float(chunk_duration_sec))
    for seg in chunk_segments:
        text = _clean_segment_text(seg.get("text"))
        if not text:
            continue
        local_start = _to_finite_nonneg_float(seg.get("start")) or 0.0
        local_end = _to_finite_nonneg_float(seg.get("end"))
        if local_end is None:
            local_end = max_local
        if max_local > 0:
            local_start = min(local_start, max_local)
            local_end = min(local_end, max_local)
        if local_end < local_start:
            local_end = local_start
        abs_start = chunk_start_sec + local_start
        abs_end = chunk_start_sec + local_end
        if total_duration_sec is not None and math.isfinite(total_duration_sec) and total_duration_sec >= 0:
            abs_start = min(abs_start, total_duration_sec)
            abs_end = min(abs_end, total_duration_sec)
        if abs_end < abs_start:
            abs_end = abs_start
        shifted.append({
            "start": round(abs_start, 3),
            "end": round(abs_end, 3),
            "text": text,
        })
    return shifted


# The sign and the point of a number are no punctuation: "-5" and ".5" are not "5".
_AROUND_WORD_RE = re.compile(rf"^(?:(?!{NUMBER_START})[^\w\u0600-\u06FF])+|[^\w\u0600-\u06FF]+$")


def _normalize_word_token(word: str) -> str:
    return _AROUND_WORD_RE.sub("", word.lower())


# Chinese, Japanese and Thai, which are written without spaces.
_NO_SPACE_SCRIPT_RE = re.compile(
    "[\u0e00-\u0e7f\u3005-\u3007\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\U00020000-\U0003ffff]+")
_MAX_SHARED_WORDS = 6
# A single shared character is left: too many different words begin with it. Half a second holds fewer than 12.
_MIN_SHARED_CHARS = 2
_MAX_SHARED_CHARS = 12


# In scripts without spaces a sign can stand right behind a letter: only after a digit or a Latin letter is it a hyphen.
_NUMBER_START_RE = re.compile(rf"(?:(?<![\dA-Za-z]){SIGN}{CURRENCY}?)?"
                              rf"(?:(?<![\dA-Za-z.,\u066b\uff0e]){DECIMAL_POINT}(?=\d))?")
# A number is one unit, so that -15 or 1.5 never shares its digits with 15.
_CHAR_UNIT_RE = re.compile(rf"{_NUMBER_START_RE.pattern}\d+(?:[^\w\s]\d+)*|\S")


def _spoken_words(text: str) -> List[Tuple[int, str]]:
    """The words that are spoken, each with the number of words up to its end. A dash alone is none."""
    words = enumerate(map(_normalize_word_token, text.split()), start=1)
    return [(end, word) for end, word in words if word]


def _spoken_chars(text: str) -> List[Tuple[int, str]]:
    """The characters that are spoken, and whole numbers, each with the place of its end in the text."""
    return [(found.end(), found[0].lower()) for found in _CHAR_UNIT_RE.finditer(text)
            if len(found[0]) > 1 or unicodedata.category(found[0])[0] in "LMN"]


def _units(text: str, *, by_chars: bool) -> List[str]:
    return [unit for _, unit in (_spoken_chars if by_chars else _spoken_words)(text)]


def _find_shared_words(before: str, after: str) -> Optional[List[str]]:
    """Return the words that end one text and begin the next."""
    left, right = (_units(text, by_chars=False) for text in (before, after))
    for count in range(min(len(left), len(right), _MAX_SHARED_WORDS), 0, -1):
        if left[-count:] == right[:count]:
            return right[:count]
    return None


def _find_shared_chars(before: str, after: str) -> Optional[List[str]]:
    """The same for scripts without spaces, by characters."""
    left, right = (_units(text, by_chars=True) for text in (before, after))
    for count in range(min(len(left), len(right), _MAX_SHARED_CHARS), 0, -1):
        shared = right[:count]
        spoken = re.sub(r"(?<=\d)[^\w\s](?=\d)", "", "".join(unit[_NUMBER_START_RE.match(unit).end():] for unit in shared))
        # A mark belongs to the letter before it, so the text is not divided there.
        splits_letter = any(unicodedata.category(unit[0]) == "Mn" for unit in (shared[0], *right[count:count + 1]))
        if (left[-count:] == shared and not splits_letter and len(spoken) >= _MIN_SHARED_CHARS
                and _NO_SPACE_SCRIPT_RE.fullmatch(spoken)):
            return shared
    return None


def _find_shared(before: str, after: str) -> Tuple[Optional[List[str]], bool]:
    """Return the words or characters that both texts have at the border, and whether they are characters."""
    words = _find_shared_words(before, after)
    if words is not None and not _NO_SPACE_SCRIPT_RE.search("".join(words)):
        return words, False
    if words is not None:
        # A space says little in these scripts: the model hears the same words without it the next time.
        shared_end = _spoken_words(after)[len(words) - 1][0]
        left, right = (_units(text, by_chars=True) for text in (before, " ".join(after.split()[:shared_end])))
        if left[-len(right):] == right:
            return right, True
    return _find_shared_chars(before, after), True


def _count_repeats(units: Sequence[str], shared: List[str]) -> int:
    """How often ``shared`` stands in a row at the start of ``units``."""
    size = len(shared)
    count = 0
    while list(units[count * size:(count + 1) * size]) == shared:
        count += 1
    return count


def _count_heard_twice(before: str, after: str, shared: List[str], *, by_chars: bool, heard: Optional[str]) -> int:
    """How many of the shared words or characters of ``after`` are a second hearing of the end of ``before``.

    Without ``heard``, what the model hears across the border, all of them are.
    """
    if heard is None:
        return len(shared)

    # "yes yes" is one word said twice, so its copies count one by one.
    size = next(size for size in range(1, len(shared) + 1) if shared[:size] * (len(shared) // size) == shared)
    unit = shared[:size]
    in_texts = _count_repeats(_units(before, by_chars=by_chars)[::-1], unit[::-1])
    in_texts += _count_repeats(_units(after, by_chars=by_chars), unit)
    units = _units(heard, by_chars=by_chars)
    # Heard in other words, the shared audio stays the likely reason. When nothing is heard, the text stays.
    in_audio = max((_count_repeats(units[at:], unit) for at in range(len(units))), default=in_texts)
    return size * min(len(shared) // size, max(0, in_texts - max(1, in_audio)))


def _without_first(text: str, count: int, *, by_chars: bool, before: str) -> str:
    """Leave out the first words, or characters with the punctuation behind them.

    The sign or the decimal point of a number is no punctuation. A dash alone goes with its word when ``before``
    ends with it too.
    """
    if not by_chars:
        words = text.split()
        end = _spoken_words(text)[count - 1][0]
        if words[end:end + 1] == before.split()[-1:] and not _normalize_word_token(words[end]):
            end += 1
        return " ".join(words[end:])
    rest = text[_spoken_chars(text)[count - 1][0]:]
    while rest and (rest[0].isspace() or unicodedata.category(rest[0]) in ("Po", "Pd", "Pe", "Pf")):
        if _NUMBER_START_RE.match(rest).end():
            break
        rest = rest[1:]
    return rest


def deduplicate_overlap_segments(
    existing: List[Dict[str, Any]],
    incoming: Sequence[Dict[str, Any]],
    *,
    overlap_window_sec: float = 1.5,
    hear_border: Optional[Callable[[], str]] = None,
) -> List[Dict[str, Any]]:
    """Trim or drop small duplicated boundary overlap between consecutive chunks.

    ``hear_border`` transcribes the seconds around the border. It is asked only when both sides have the same words
    there, because the texts alone do not tell a word in the shared audio from one that was said twice.
    """
    if not incoming:
        return existing

    merged = list(existing)
    for idx, seg in enumerate(incoming):
        current = dict(seg)
        if idx == 0 and merged:
            prev = merged[-1]
            # Only check boundary overlap when timestamps are close or overlapping.
            if current["start"] <= prev["end"] + overlap_window_sec:
                shared, by_chars = _find_shared(prev["text"], current["text"])
                twice = shared and _count_heard_twice(prev["text"], current["text"], shared, by_chars=by_chars,
                                                      heard=hear_border and hear_border())
                if twice:
                    current["text"] = _without_first(current["text"], twice, by_chars=by_chars, before=prev["text"])
                    if not current["text"]:
                        continue
                    current["start"] = round(max(current["start"], prev["end"]), 3)
                    if current["end"] < current["start"]:
                        current["end"] = current["start"]

        if merged and current["start"] < merged[-1]["start"]:
            current["start"] = merged[-1]["start"]
            if current["end"] < current["start"]:
                current["end"] = current["start"]

        merged.append(current)

    return merged


def aggregate_detected_language(
    chunk_languages: Sequence[Tuple[Optional[str], float]],
) -> Optional[str]:
    """Return duration-weighted majority language across chunks (ties broken by first seen)."""
    weights: Dict[str, float] = {}
    first_seen_order: List[str] = []
    for raw_lang, duration in chunk_languages:
        code = normalize_language_code(raw_lang)
        if not code:
            continue
        weight = float(duration) if (math.isfinite(duration) and duration > 0) else 1.0
        if code not in weights:
            weights[code] = 0.0
            first_seen_order.append(code)
        weights[code] += weight

    if not weights:
        return None
    best_code = first_seen_order[0]
    best_weight = weights[best_code]
    for code in first_seen_order[1:]:
        if weights[code] > best_weight:
            best_code = code
            best_weight = weights[code]
    return best_code


def _write_silent_wav(path: Path, *, duration_sec: float = 1.0, sample_rate: int = SAMPLE_RATE) -> Path:
    """Write a silent 16 kHz mono 16-bit PCM WAV file using stdlib ``wave``."""
    nframes = max(1, int(round(duration_sec * sample_rate)))
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(b"\x00\x00" * nframes)
    return path


# 10 ms at 16 kHz. CrispASR fails on less, and no word fits in it.
_MIN_CHUNK_FRAMES = 160
# On each side of a border that is heard again: enough for the words around it, and quick.
_BORDER_CONTEXT_SEC = 3.0


class Qwen3AsrTranscriber(BaseTranscriber):
    """BaseTranscriber implementation driving the prebuilt ``crispasr`` GGML CLI.

    One instance does one job: once cancelled it stays cancelled.
    """

    def __init__(
        self,
        *,
        runtime_bin: str,
        model_path: str,
        model_id: str = DEFAULT_MODEL_ID,
        device: str = "cpu",
        language: str = "auto",
        context_terms: str = "",
        ffmpeg_path: Optional[str] = None,
        temp_root: Optional[Union[str, Path]] = None,
        threads: Optional[int] = None,
        max_chunk_sec: float = DEFAULT_MAX_CHUNK_SEC,
        overlap_sec: float = DEFAULT_OVERLAP_SEC,
        chunk_timeout_sec: float = DEFAULT_CHUNK_TIMEOUT_SEC,
    ) -> None:
        self.runtime_bin = str(runtime_bin or "").strip()
        self.model_path = str(model_path or "").strip()
        self.model_id = normalize_model_id(model_id)
        self.gpu_backend, self.device = normalize_device(device)
        self.requested_language = normalize_language_code(language) or "auto"
        self.context_terms = sanitize_context_terms(context_terms)
        self.ffmpeg_path = ffmpeg_path
        self.temp_root = Path(temp_root) if temp_root else None
        self.threads = max(1, int(threads)) if threads is not None else default_cpu_threads()
        self.max_chunk_sec = min(max(1.0, float(max_chunk_sec)), HARD_MAX_CHUNK_SEC)
        self.overlap_sec = max(0.0, float(overlap_sec))
        self.chunk_timeout_sec = max(1.0, float(chunk_timeout_sec))

        self._loaded = False
        self._runtime_version: Optional[str] = None
        self._cancelled = False

    def _check_cancelled(self) -> None:
        if self._cancelled:
            raise Qwen3AsrCancelledError("Transcription cancelled.")

    def load_model(self) -> None:
        """Verify runtime binary and GGUF model file are ready for execution."""
        if not self.runtime_bin or not Path(self.runtime_bin).is_file():
            raise Qwen3AsrValidationError(f"CrispASR runtime binary not found: {self.runtime_bin}")
        model_file = Path(self.model_path)
        if not self.model_path or not model_file.is_file():
            raise Qwen3AsrValidationError(f"Qwen3-ASR GGUF model file not found: {self.model_path}")
        try:
            with model_file.open("rb") as fh:
                header = fh.read(4)
            if not header:
                raise Qwen3AsrValidationError(f"Qwen3-ASR GGUF model file is empty: {self.model_path}")
        except OSError as exc:
            raise Qwen3AsrValidationError(f"Qwen3-ASR GGUF model file is unreadable: {exc}") from exc
        self._loaded = True

    def unload_model(self) -> None:
        """Cancel a job that still runs and mark unloaded."""
        self.cancel()
        self._loaded = False

    def cancel(self) -> None:
        """Ask the job to stop.

        A signal handler calls this in the middle of the job's own thread, so it
        takes no lock and waits for nothing. The job sees the flag, stops its
        child program and removes its temp folder itself.
        """
        self._cancelled = True

    def validate_runtime(
        self,
        *,
        timeout_sec: float = DEFAULT_VALIDATE_TIMEOUT_SEC,
        inference_timeout_sec: float = DEFAULT_VALIDATE_INFERENCE_TIMEOUT_SEC,
    ) -> Dict[str, Any]:
        """Run ``crispasr --version`` and a 1.0 s silent WAV smoke inference inside a jailed temp dir."""
        self.load_model()
        try:
            proc = run_program(
                [self.runtime_bin, "--version"], timeout=timeout_sec, cancel_check=self._check_cancelled)
        except subprocess.TimeoutExpired as exc:
            raise Qwen3AsrValidationError("CrispASR --version check timed out.") from exc
        except OSError as exc:
            raise Qwen3AsrValidationError(f"Failed to execute CrispASR binary: {exc}") from exc

        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "").strip()
            raise Qwen3AsrValidationError(
                f"CrispASR --version exited with code {proc.returncode}: {detail}"
            )

        version_line = (proc.stdout or proc.stderr or "").strip().splitlines()
        self._runtime_version = version_line[0].strip() if version_line else ""

        job_dir, resolved_root = create_jailed_temp_dir(
            temp_root=self.temp_root,
            prefix="avanevis-qwen3-validate-",
        )
        try:
            silence_wav = _write_silent_wav(job_dir / "smoke_silence.wav", duration_sec=1.0)
            output_prefix = job_dir / "smoke_result"
            smoke_cmd = build_crispasr_command(
                runtime_bin=self.runtime_bin,
                model_path=self.model_path,
                model_id=self.model_id,
                wav_chunk_path=str(silence_wav),
                output_prefix=str(output_prefix),
                language="en",
                context_terms="",
                device=self.device,
                threads=self.threads,
            )
            try:
                smoke_proc = run_program(
                    smoke_cmd, timeout=inference_timeout_sec, cancel_check=self._check_cancelled, env=crispasr_env())
            except subprocess.TimeoutExpired as exc:
                raise Qwen3AsrValidationError(
                    f"CrispASR smoke inference timed out after {inference_timeout_sec:.0f}s."
                ) from exc
            except OSError as exc:
                raise Qwen3AsrValidationError(f"Failed to execute CrispASR smoke inference: {exc}") from exc

            if smoke_proc.returncode != 0:
                detail = (smoke_proc.stderr or smoke_proc.stdout or "").strip()
                snippet = detail[-500:] if len(detail) > 500 else detail
                raise Qwen3AsrValidationError(
                    f"CrispASR smoke inference exited with code {smoke_proc.returncode}: {snippet}"
                )
            assert_gpu_used(self.gpu_backend, smoke_proc.stderr or "")
            if _FAILED_INSIDE_RE.search(smoke_proc.stderr or ""):
                raise Qwen3AsrValidationError("CrispASR smoke inference failed inside the program.")
        finally:
            cleanup_jailed_temp_dir(job_dir, temp_root=resolved_root)

        return {
            "ok": True,
            "engine": "qwen3-asr",
            "modelId": self.model_id,
            "device": self.device,
            "gpuBackend": self.gpu_backend,
            "runtimeVersion": self._runtime_version,
            "runtimeBin": self.runtime_bin,
            "modelPath": self.model_path,
            "smokeInference": True,
        }

    def get_model_info(self) -> Dict[str, Any]:
        return {
            "engine": "qwen3-asr",
            "modelId": self.model_id,
            "backend": resolve_crispasr_backend(self.model_id),
            "device": self.device,
            "gpuBackend": self.gpu_backend,
            "computeType": "gguf",
            "threads": self.threads,
            "loaded": self._loaded,
            "runtimeVersion": self._runtime_version,
        }

    def _run_chunk(
        self,
        chunk: AudioChunk,
        *,
        output_prefix: Path,
        language: str,
        context_terms: str,
    ) -> Tuple[List[Dict[str, Any]], Optional[str]]:
        with wave.open(str(chunk.path), "rb") as wav:
            if wav.getnframes() < _MIN_CHUNK_FRAMES:
                return [], None
        cmd = build_crispasr_command(
            runtime_bin=self.runtime_bin,
            model_path=self.model_path,
            model_id=self.model_id,
            wav_chunk_path=chunk.path,
            output_prefix=str(output_prefix),
            language=language,
            context_terms=context_terms,
            device=self.device,
            threads=self.threads,
        )

        try:
            proc = run_program(
                cmd, timeout=self.chunk_timeout_sec, cancel_check=self._check_cancelled, env=crispasr_env())
        except subprocess.TimeoutExpired as exc:
            raise Qwen3AsrProcessError(
                f"CrispASR timed out on chunk {chunk.index + 1} after {self.chunk_timeout_sec:.0f}s."
            ) from exc
        except OSError as exc:
            raise Qwen3AsrProcessError("Failed to launch CrispASR.") from exc

        if proc.returncode != 0:
            raise Qwen3AsrProcessError(
                f"CrispASR failed on chunk {chunk.index + 1} (exit {proc.returncode}).",
                exit_code=proc.returncode,
            )
        assert_gpu_used(self.gpu_backend, proc.stderr or "")
        if _FAILED_INSIDE_RE.search(proc.stderr or ""):
            # Without this its missing text would look like silence.
            raise Qwen3AsrProcessError(
                f"CrispASR failed on chunk {chunk.index + 1} (exit 0).", exit_code=proc.returncode)

        json_path = Path(f"{output_prefix}.json")
        return parse_crispasr_output(
            json_path,
            stdout_text=proc.stdout or "",
            stderr_text=proc.stderr or "",
            chunk_duration_sec=chunk.duration_sec,
        )

    def _hear_border(
        self, plan: AudioChunkPlan, chunk: AudioChunk, border_sec: float, *, language: str, context_terms: str,
    ) -> str:
        """Transcribe the seconds around the border before ``chunk`` in one piece.

        Both chunks have their text already, so a failure here does not end the job: ``""`` keeps all of it.
        """
        start = max(0.0, border_sec - _BORDER_CONTEXT_SEC)
        end = min(plan.duration_sec, border_sec + _BORDER_CONTEXT_SEC)
        wav_path = plan.temp_dir / "border.wav"
        output_prefix = plan.temp_dir / "border"
        try:
            decode_heard_chunk(plan.source_path, wav_path, ffmpeg_path=plan.ffmpeg_path, raise_quiet=plan.raise_quiet,
                               start_sec=start, duration_sec=end - start, cancel_check=self._check_cancelled)
            segments, _ = self._run_chunk(
                AudioChunk(chunk.index, str(wav_path), start, end, end - start),
                output_prefix=output_prefix, language=language, context_terms=context_terms)
        except (Qwen3AsrChunkingError, Qwen3AsrProcessError):
            return ""
        finally:
            for path in (wav_path, Path(f"{output_prefix}.json")):
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    pass
        return " ".join(segment["text"] for segment in segments)

    def _write_captions_sidecar(
        self,
        *,
        captions_output_path: str,
        markdown: str,
        caption_cues: List[Dict[str, Any]],
        caption_precision: str,
    ) -> None:
        transcript_hash = hash_transcript_text(markdown)
        payload = build_captions_payload(
            source_transcript_hash=transcript_hash,
            engine="qwen3-asr",
            cues=caption_cues,
            timing_precision=caption_precision,
        )
        write_captions_sidecar_atomic(captions_output_path, payload)

    def transcribe_file(
        self,
        audio_path: str,
        output_path: Optional[str] = None,
        save_markdown: bool = True,
        *,
        captions_output_path: Optional[str] = None,
        language: Optional[str] = None,
        context_terms: Optional[str] = None,
        progress_callback: Optional[Callable[[int, int, int], None]] = None,
        recorded_at: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Transcribe ``audio_path`` into standard AvaNevis segments, Markdown, and captions."""
        if not self._loaded:
            self.load_model()

        effective_lang_hint = (
            normalize_language_code(language) or "auto"
            if language is not None
            else self.requested_language
        )
        effective_context = (
            sanitize_context_terms(context_terms)
            if context_terms is not None
            else self.context_terms
        )

        plan: Optional[AudioChunkPlan] = None
        all_segments: List[Dict[str, Any]] = []
        chunk_languages: List[Tuple[Optional[str], float]] = []

        try:
            self._check_cancelled()
            plan = plan_audio_chunks(
                audio_path,
                ffmpeg_path=self.ffmpeg_path,
                temp_root=self.temp_root,
                max_chunk_sec=self.max_chunk_sec,
                overlap_sec=self.overlap_sec,
                cancel_check=self._check_cancelled,
            )
            plan.raise_quiet = EVENED_OUT.get(self.model_id, False)
            total_chunks = len(plan.windows)
            duration = plan.duration_sec

            if progress_callback is not None:
                progress_callback(0, total_chunks, 0 if total_chunks > 0 else 100)

            previous_chunk_end = None
            for chunk in iter_audio_chunks(plan, cancel_check=self._check_cancelled):
                self._check_cancelled()
                output_prefix = plan.temp_dir / f"result_{chunk.index:04d}"
                json_output = Path(f"{output_prefix}.json")
                try:
                    local_segments, chunk_lang = self._run_chunk(
                        chunk,
                        output_prefix=output_prefix,
                        language=effective_lang_hint,
                        context_terms=effective_context,
                    )
                finally:
                    try:
                        json_output.unlink(missing_ok=True)
                    except OSError:
                        pass
                    try:
                        Path(chunk.path).unlink(missing_ok=True)
                    except OSError:
                        pass
                if chunk_lang:
                    chunk_languages.append((chunk_lang, chunk.duration_sec))
                shifted = offset_chunk_segments(
                    local_segments,
                    chunk_start_sec=chunk.start_sec,
                    chunk_duration_sec=chunk.duration_sec,
                    total_duration_sec=duration,
                )
                if previous_chunk_end is not None and chunk.start_sec < previous_chunk_end:
                    all_segments = deduplicate_overlap_segments(
                        all_segments, shifted, hear_border=partial(
                            self._hear_border, plan, chunk, (chunk.start_sec + previous_chunk_end) / 2,
                            language=effective_lang_hint, context_terms=effective_context))
                else:
                    all_segments.extend(shifted)
                previous_chunk_end = chunk.end_sec
                done = chunk.index + 1
                if progress_callback is not None:
                    percent = int(round((done / total_chunks) * 100)) if total_chunks > 0 else 100
                    progress_callback(done, total_chunks, min(100, max(0, percent)))
        finally:
            if plan is not None:
                plan.cleanup()

        detected_language = aggregate_detected_language(chunk_languages)
        if detected_language:
            final_language = detected_language
            language_source = "qwen3-asr-detected"
        elif effective_lang_hint != "auto":
            final_language = effective_lang_hint
            language_source = "qwen3-asr-requested"
        else:
            final_language = "auto"
            language_source = "qwen3-asr-auto"

        caption_cues, caption_precision = build_caption_cues(all_segments, audio_duration=duration)
        full_text = " ".join(seg["text"] for seg in all_segments).strip()
        engine_label = _MODEL_LABELS.get(self.model_id, "Qwen3-ASR")

        # The last moment for a cancel. From here on the transcript is written, and it stays.
        self._check_cancelled()
        if save_markdown and output_path:
            markdown = build_transcript_markdown(
                audio_path=audio_path,
                language_label=_language_label(detected_language or (effective_lang_hint if effective_lang_hint != "auto" else None)),
                duration=duration,
                segments=all_segments,
                engine_label=engine_label,
                include_speakers=False,
                dated_at=read_recorded_at(recorded_at),
            )
            if not all_segments:
                markdown += "\nNo speech transcribed.\n"
            write_text_atomic(output_path, markdown)
            if captions_output_path:
                self._write_captions_sidecar(
                    captions_output_path=captions_output_path,
                    markdown=markdown,
                    caption_cues=caption_cues,
                    caption_precision=caption_precision,
                )

        result: Dict[str, Any] = {
            "text": full_text,
            "segments": all_segments,
            "captionCues": caption_cues,
            "captionEngine": "qwen3-asr",
            "captionTimingPrecision": caption_precision,
            "language": final_language,
            "detectedLanguage": detected_language,
            "languageSource": language_source,
            "duration": duration,
            "output_file": output_path if (save_markdown and output_path) else None,
            "device": self.device,
            "computeType": "gguf",
            "engine": "qwen3-asr",
            "modelId": self.model_id,
            "transcriptionEngine": "qwen3-asr",
            "transcriptionModel": self.model_id,
            "transcriptionDevice": self.device,
        }
        if save_markdown and output_path and captions_output_path:
            result["captions_file"] = captions_output_path
        return result
