"""Speaker-guided transcription support for Parakeet v3.

Speakrs runs before transcription in this module's diarization-only stage; the
Parakeet child then uses the speaker turns to choose short padded windows
(``build_diarization_guided_windows``) and assigns its timed words back to the
unpadded turns (``assign_words_to_speaker_turns``).
"""

from __future__ import annotations

import argparse
from bisect import bisect_left
import json
import math
import re
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

from .diarization_pipeline import (
    DEFAULT_ENGINE,
    DEFAULT_MODEL_REF,
    emit_progress,
    get_audio_duration_seconds,
    normalize_engine,
    prepare_diarization_audio,
    resolve_diarization_model_ref,
    run_diarization,
)
from common.sensitive_text import redact_sensitive_text


DEFAULT_TURN_PADDING_SECONDS = 0.35
DEFAULT_MAX_WINDOW_SECONDS = 18.0
DEFAULT_MERGE_GAP_SECONDS = 0.6
DEFAULT_MIN_TURN_SECONDS = 0.5

_WHITESPACE_RE = re.compile(r"\s+")
_NON_WORD_RE = re.compile(r"[^\w]+")


def _to_float(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def normalize_whitespace(text: Any) -> str:
    return _WHITESPACE_RE.sub(" ", str(text or "")).strip()


def normalize_speaker_turns(
    speaker_segments: Iterable[Dict[str, Any]],
    *,
    min_turn_seconds: float = DEFAULT_MIN_TURN_SECONDS,
) -> List[Dict[str, Any]]:
    turns: List[Dict[str, Any]] = []
    for segment in speaker_segments:
        if not isinstance(segment, dict):
            continue
        speaker = str(segment.get("speaker", "") or "").strip()
        start = max(0.0, _to_float(segment.get("start")))
        end = max(0.0, _to_float(segment.get("end")))
        if not speaker or end - start < min_turn_seconds:
            continue
        turns.append({"start": start, "end": end, "speaker": speaker})

    return sorted(turns, key=lambda item: (item["start"], item["end"], item["speaker"]))


def _split_long_turn(turn: Dict[str, Any], *, max_window_seconds: float) -> List[Dict[str, Any]]:
    if max_window_seconds <= 0 or turn["end"] - turn["start"] <= max_window_seconds:
        return [turn]

    pieces: List[Dict[str, Any]] = []
    cursor = turn["start"]
    while cursor < turn["end"]:
        end = min(turn["end"], cursor + max_window_seconds)
        pieces.append({**turn, "start": cursor, "end": end})
        cursor = end
    return pieces


def build_diarization_guided_windows(
    speaker_segments: Iterable[Dict[str, Any]],
    *,
    audio_duration: float = 0.0,
    padding_seconds: float = DEFAULT_TURN_PADDING_SECONDS,
    max_window_seconds: float = DEFAULT_MAX_WINDOW_SECONDS,
    merge_gap_seconds: float = DEFAULT_MERGE_GAP_SECONDS,
    min_turn_seconds: float = DEFAULT_MIN_TURN_SECONDS,
) -> List[Dict[str, Any]]:
    """Build padded transcription windows that never intentionally cross speakers."""
    turns = normalize_speaker_turns(speaker_segments, min_turn_seconds=min_turn_seconds)
    if not turns:
        return []

    merged: List[Dict[str, Any]] = []
    for turn in turns:
        previous = merged[-1] if merged else None
        gap = turn["start"] - previous["end"] if previous else None
        combined_duration = turn["end"] - previous["start"] if previous else 0.0
        if (
            previous
            and previous["speaker"] == turn["speaker"]
            and gap is not None
            and gap <= merge_gap_seconds
            and combined_duration <= max_window_seconds
        ):
            previous["end"] = max(previous["end"], turn["end"])
            continue

        merged.append(dict(turn))

    windows: List[Dict[str, Any]] = []
    duration_limit = audio_duration if audio_duration > 0 else 0.0
    for turn in merged:
        for piece in _split_long_turn(turn, max_window_seconds=max_window_seconds):
            padded_start = max(0.0, piece["start"] - padding_seconds)
            padded_end = piece["end"] + padding_seconds
            if duration_limit > 0:
                padded_end = min(duration_limit, padded_end)
            if padded_end <= padded_start:
                padded_start = piece["start"]
                padded_end = piece["end"]
            if padded_end <= padded_start:
                continue
            windows.append({
                **piece,
                "audioStart": padded_start,
                "audioEnd": padded_end,
            })

    return windows


def temporal_overlap(first: Dict[str, Any], second: Dict[str, Any]) -> float:
    start = max(_to_float(first.get("start")), _to_float(second.get("start")))
    end = min(_to_float(first.get("end")), _to_float(second.get("end")))
    return max(0.0, end - start)


def assign_words_to_speaker_turns(
    words: Iterable[Dict[str, Any]],
    speaker_segments: Iterable[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Keep words inside turns and resolve overlapping labels deterministically."""
    turns = normalize_speaker_turns(speaker_segments)
    if not turns:
        return []

    turn_starts = [turn["start"] for turn in turns]
    prefix_max_end: List[float] = []
    running_max = -math.inf
    for turn in turns:
        end_val = turn["end"]
        if end_val > running_max:
            running_max = end_val
        prefix_max_end.append(running_max)

    assigned: List[Dict[str, Any]] = []
    # Map normalized word key -> list of indices in ``assigned`` in insertion order
    # so duplicate resolution checks only matching words (O(1) avg instead of O(W^2)).
    indices_by_key: Dict[str, List[int]] = {}

    for word in words:
        if not isinstance(word, dict):
            continue
        text = word.get("text")
        if not isinstance(text, str):
            continue
        start = _to_float(word.get("start"), math.nan)
        end = _to_float(word.get("end"), math.nan)
        if not math.isfinite(start) or not math.isfinite(end) or end <= start:
            continue

        # Turns are sorted by start; only turns with turn["start"] < end can overlap.
        hi = bisect_left(turn_starts, end)
        best_rank: Optional[tuple] = None
        best_speaker = ""
        for idx in range(hi - 1, -1, -1):
            if prefix_max_end[idx] <= start:
                break
            turn = turns[idx]
            turn_end = turn["end"]
            if turn_end <= start:
                continue
            turn_start = turn["start"]
            overlap = (end if end < turn_end else turn_end) - (start if start > turn_start else turn_start)
            if overlap > 0.0:
                candidate_rank = (-overlap, turn_start, turn["speaker"])
                if best_rank is None or candidate_rank < best_rank:
                    best_rank = candidate_rank
                    best_speaker = turn["speaker"]

        if best_rank is None:
            continue

        candidate = {
            **word,
            "speaker": best_speaker,
            "_rank": best_rank,
            "_start": start,
            "_end": end,
        }
        # Whitespace is a subset of [^\w], so removing [^\w]+ directly matches
        # normalize_whitespace(...).casefold() followed by [^\w]+ removal.
        key = _NON_WORD_RE.sub("", text.casefold())
        duplicate_index: Optional[int] = None
        if key:
            bucket = indices_by_key.get(key)
            if bucket is not None:
                for idx in bucket:
                    existing = assigned[idx]
                    ex_start = existing["_start"]
                    ex_end = existing["_end"]
                    if (end if end < ex_end else ex_end) > (start if start > ex_start else ex_start):
                        duplicate_index = idx
                        break

        if duplicate_index is None:
            new_index = len(assigned)
            assigned.append(candidate)
            if key:
                indices_by_key.setdefault(key, []).append(new_index)
        elif best_rank < assigned[duplicate_index]["_rank"]:
            assigned[duplicate_index] = candidate

    assigned.sort(key=lambda item: (item["start"], item["end"], item["speaker"]))
    return [
        {key: value for key, value in item.items() if not key.startswith("_")}
        for item in assigned
    ]


def diarize_for_guided_transcription(
    *,
    audio_path: str,
    model_ref: str = DEFAULT_MODEL_REF,
    ffmpeg_path: str = "ffmpeg",
    required_device: Optional[str] = None,
    engine: Optional[str] = None,
    prepared_audio_dir: Optional[str] = None,
) -> Dict[str, Any]:
    """Run the Speakrs speaker stage alone for a separately isolated ASR child (e.g., Parakeet)."""
    source_audio = Path(audio_path)
    if not source_audio.exists():
        raise FileNotFoundError(f"Audio file not found: {source_audio}")

    resolved_engine = normalize_engine(engine)
    effective_model_ref = resolve_diarization_model_ref(resolved_engine, model_ref)
    reusable_prepared_audio: Optional[Path] = None
    if prepared_audio_dir:
        emit_progress("preparing-audio", "Preparing audio for speaker-guided transcription.", percent=8)
        prepared_audio = prepare_diarization_audio(str(source_audio), prepared_audio_dir, ffmpeg_path=ffmpeg_path)
        reusable_prepared_audio = prepared_audio
        audio_duration = get_audio_duration_seconds(prepared_audio)
        speaker_segments, annotation_source, device = run_diarization(
            prepared_audio,
            engine=resolved_engine,
            model_ref=effective_model_ref,
            required_device=required_device,
        )
    else:
        with tempfile.TemporaryDirectory(prefix="avanevis-guided-diarization-") as work_dir_name:
            emit_progress("preparing-audio", "Preparing audio for speaker-guided transcription.", percent=8)
            prepared_audio = prepare_diarization_audio(str(source_audio), work_dir_name, ffmpeg_path=ffmpeg_path)
            audio_duration = get_audio_duration_seconds(prepared_audio)
            speaker_segments, annotation_source, device = run_diarization(
                prepared_audio,
                engine=resolved_engine,
                model_ref=effective_model_ref,
                required_device=required_device,
            )

    normalized_segments = normalize_speaker_turns(speaker_segments)
    usable_windows = build_diarization_guided_windows(
        normalized_segments,
        audio_duration=audio_duration,
    )
    emit_progress("completed", "Speaker identification completed.", percent=100)
    result: Dict[str, Any] = {
        "audioPath": str(source_audio),
        "duration": audio_duration,
        "speakerSegments": normalized_segments,
        "annotationSource": annotation_source,
        "device": device,
        "modelRef": effective_model_ref,
        "diarizationEngine": resolved_engine,
        "speakerCount": len({item["speaker"] for item in normalized_segments}),
        "hasUsableWindows": bool(usable_windows),
    }
    if reusable_prepared_audio is not None:
        result["preparedAudioPath"] = str(reusable_prepared_audio)
    return result


def main() -> None:
    from common.process_priority import lower_process_priority
    lower_process_priority()

    parser = argparse.ArgumentParser(description="Run the Speakrs stage for Parakeet speaker-guided transcription")
    parser.add_argument("--audio", required=True, help="Source audio file path")
    parser.add_argument("--model-ref", default=DEFAULT_MODEL_REF, help="Speakrs model reference")
    parser.add_argument("--require-device", default=None, help="Require accelerated device: cuda, mps, or coreml")
    parser.add_argument(
        "--engine",
        choices=["speakrs"],
        default=DEFAULT_ENGINE,
        help="Diarization engine (default: speakrs)",
    )
    parser.add_argument("--ffmpeg", default="ffmpeg", help="ffmpeg executable path")
    parser.add_argument(
        "--prepared-audio-dir",
        default=None,
        help="Optional caller-owned directory to retain prepared 16 kHz mono WAV for guided ASR reuse",
    )
    parser.add_argument(
        "--diarization-only",
        action="store_true",
        required=True,
        help="Run only Speakrs diarization and output JSON speaker turns (the only supported mode)",
    )
    args = parser.parse_args()

    try:
        result = diarize_for_guided_transcription(
            audio_path=args.audio,
            model_ref=args.model_ref,
            ffmpeg_path=args.ffmpeg,
            required_device=args.require_device,
            engine=args.engine,
            prepared_audio_dir=args.prepared_audio_dir,
        )
        print(json.dumps(result, ensure_ascii=True))
    except Exception as exc:
        emit_progress("error", "Speaker-guided transcription failed.")
        print(f"ERROR: {redact_sensitive_text(exc)}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
