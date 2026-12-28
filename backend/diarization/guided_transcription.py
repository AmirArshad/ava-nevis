"""Speaker-guided transcription support for Parakeet v3.

Speakrs runs before transcription in this module's diarization-only stage; the
Parakeet child then uses the speaker turns to choose short padded windows
(``build_diarization_guided_windows``) and assigns its timed words back to the
unpadded turns (``assign_words_to_speaker_turns``).
"""

from __future__ import annotations

import argparse
from bisect import bisect_left, bisect_right, insort
from itertools import accumulate
import json
import math
import re
import sys
import tempfile
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Set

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
from .speaker_segments import _to_float
from common.sensitive_text import redact_sensitive_text


DEFAULT_TURN_PADDING_SECONDS = 0.35
DEFAULT_MAX_WINDOW_SECONDS = 18.0
DEFAULT_MERGE_GAP_SECONDS = 0.6
DEFAULT_MIN_TURN_SECONDS = 0.5

# How far apart two windows may time the same spoken word.
SAME_WORD_SECONDS = 0.5
# Two words that start this close together are one sound: one step of the speech engine.
SAME_SOUND_SECONDS = 0.081
# How much of an estimated word is sound. The rest of its time can be silence.
ESTIMATED_WORD_SECONDS = 0.3

_NON_WORD_RE = re.compile(r"[^\w]+")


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
            # Speaker identification can place a turn past the end of the audio: nothing to hear there.
            if padded_end <= padded_start:
                continue
            windows.append({
                **piece,
                "audioStart": padded_start,
                "audioEnd": padded_end,
            })

    return windows


def _word_key(text: str) -> str:
    # Whitespace is a subset of [^\w], so it needs no separate clean-up first.
    return _NON_WORD_RE.sub("", text.casefold())


def _turns_near(turns: List[Dict[str, Any]]) -> Callable[[float, float], List[Dict[str, Any]]]:
    """Return a lookup for the sorted ``turns`` no further than the padding from a time span."""
    starts = [turn["start"] for turn in turns]
    latest_ends = list(accumulate((turn["end"] for turn in turns), max))
    reach = DEFAULT_TURN_PADDING_SECONDS + 1e-6

    def lookup(start: float, end: float) -> List[Dict[str, Any]]:
        first = bisect_left(latest_ends, start - reach)
        last = bisect_right(starts, end + reach)
        return [turn for turn in turns[first:last] if turn["end"] >= start - reach]

    return lookup


def _nearest_turn(start: float, end: float, turns: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    # On a tie the later turn wins: the word starts it.
    return min(
        turns,
        key=lambda turn: (max(turn["start"] - end, start - turn["end"], 0.0), -turn["start"], turn["speaker"]),
        default=None,
    )


def _brief_speaker(start: float, end: float, brief_turns: List[Dict[str, Any]], known: Set[str]) -> Optional[str]:
    """Return who spoke in the turn too short to transcribe that holds this word, when that is clear."""
    speakers = {
        turn["speaker"] for turn in brief_turns
        if turn["start"] < end and turn["end"] > start or turn["start"] <= start < turn["end"]
    }
    # A speaker without a longer turn is more often noise than one more person.
    return next(iter(speakers)) if len(speakers) == 1 and speakers <= known else None


def _window_owns(window: Optional[Dict[str, Any]], turn: Dict[str, Any], start: float) -> bool:
    if window is None:
        return True
    position = min(max(start, turn["start"]), turn["end"])
    return window["speaker"] == turn["speaker"] and window["start"] <= position <= window["end"]


class _KeptWords:
    """The words of the result so far, to find the one that another window heard too."""

    def __init__(self, words: List[Dict[str, Any]], heard: Dict[int, Dict[str, List[float]]]) -> None:
        self.words = words
        self._heard = heard
        self._by_key: Dict[str, List[Dict[str, Any]]] = {}
        self._by_start: List[Dict[str, Any]] = []
        for word in words:
            self._index(word)

    def _index(self, word: Dict[str, Any]) -> None:
        self._by_key.setdefault(_word_key(word["text"]), []).append(word)
        insort(self._by_start, word, key=lambda item: item["_start"])

    def add(self, word: Dict[str, Any]) -> None:
        self.words.append(word)
        self._index(word)

    def match_same_word(self, word: Dict[str, Any]) -> bool:
        """Say whether another window heard this word. Each kept word stands for one word of a window."""
        window = word.get("_window")
        matches = [
            other for other in self._by_key.get(_word_key(word["text"]), [])
            if other.get("_window") is not window
            and abs(other["_start"] - word["_start"]) <= SAME_WORD_SECONDS
            and id(window) not in other.get("_matched", ())
        ]
        if not matches:
            return False
        nearest = min(matches, key=lambda other: abs(other["_start"] - word["_start"]))
        nearest.setdefault("_matched", set()).add(id(window))
        return True

    def _window_heard(self, window: Optional[Dict[str, Any]], word: Dict[str, Any]) -> bool:
        starts = self._heard.get(id(window), {}).get(_word_key(word["text"]), ())
        return any(abs(start - word["_start"]) <= SAME_WORD_SECONDS for start in starts)

    def covers_sound(self, word: Dict[str, Any]) -> bool:
        """Say whether another window heard this sound as another word.

        When one of the two windows heard both words, they are not one sound.
        shortcut: a word that starts where one window ends and the next begins can
        look like a piece of the word before it, and a short word said twice there can
        count as heard twice (match_same_word); compare the audio when it matters.
        """
        window = word.get("_window")
        start, end = _sound(word)
        # An earlier word cannot reach the sound: no spoken word is this long.
        first = bisect_left(self._by_start, start - 2.0, key=lambda item: item["_start"])
        for other in self._by_start[first:]:
            other_start, other_end = _sound(other)
            if other_start > max(end, start + SAME_SOUND_SECONDS):
                break
            same_sound = abs(other_start - start) <= SAME_SOUND_SECONDS or other_start < end and start < other_end
            if (
                same_sound
                and other.get("_window") is not window
                and not self._window_heard(window, other)
                and not self._window_heard(other.get("_window"), word)
            ):
                return True
        return False


def _sound(word: Dict[str, Any]) -> tuple[float, float]:
    end = word["_end"]
    return word["_start"], min(end, word["_start"] + ESTIMATED_WORD_SECONDS) if word.get("estimated") else end


def _add_edge_words(
    assigned: List[Dict[str, Any]],
    edge_words: List[Dict[str, Any]],
    neighbour_words: List[Dict[str, Any]],
    turns: List[Dict[str, Any]],
    brief_turns: List[Dict[str, Any]],
    heard: Dict[int, Dict[str, List[float]]],
) -> None:
    """Add the words that overlap no turn, and those that only a neighbour window heard.

    Speech recognition and speaker identification time the same sound a little
    differently, so the first word of a turn can end before the turn starts, and
    a word can have no length at all. The padding makes the neighbour window hear
    such a word too. The window of the word's own turn comes first; a word of
    another window is added only when it is no second hearing of the same sound.
    """
    kept = _KeptWords(assigned, heard)
    near_turns = _turns_near(turns)
    near_brief_turns = _turns_near(brief_turns)
    known_speakers = {turn["speaker"] for turn in turns}
    unowned = list(neighbour_words)
    for word in edge_words:
        start = word["_start"]
        # An estimated end is only where the next word starts, so it says nothing about the turn.
        end = start if word.get("estimated") else word["_end"]
        window = word.get("_window")
        turn = _nearest_turn(start, end, near_turns(start, end)) or window
        if turn is None:
            continue
        speaker = _brief_speaker(start, end, near_brief_turns(start, end), known_speakers) or turn["speaker"]
        candidate = {**word, "speaker": speaker}
        if not _window_owns(window, turn, start):
            unowned.append(candidate)
        elif not kept.match_same_word(candidate):
            kept.add(candidate)
    for word in sorted(unowned, key=lambda item: item["_start"]):
        if not kept.match_same_word(word) and not kept.covers_sound(word):
            kept.add(word)


def assign_words_to_speaker_turns(
    words: Iterable[Dict[str, Any]],
    speaker_segments: Iterable[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Give each word to a speaker turn and resolve overlapping labels deterministically.

    ``_window`` on a word names the window that heard it; like every key that
    starts with an underscore it is not part of the result.
    """
    all_turns = normalize_speaker_turns(speaker_segments, min_turn_seconds=0.0)
    turns = normalize_speaker_turns(all_turns)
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
    edge_words: List[Dict[str, Any]] = []
    neighbour_words: List[Dict[str, Any]] = []
    # Where each window heard each word.
    heard: Dict[int, Dict[str, List[float]]] = {}
    # Time-bucketed index (2-second bins) per normalized word key so duplicate
    # overlap resolution stays O(1) amortized on repeated words ("the", "and")
    # while preserving exact smallest-insertion-index semantics (L3).
    bin_scale = 0.5  # 1 / 2.0s
    max_span_bins = 64
    bins_by_key: Dict[str, Dict[int, List[int]]] = {}
    long_by_key: Dict[str, List[int]] = {}

    def _word_bin_range(w_start: float, w_end: float) -> Optional[tuple[int, int]]:
        b0 = math.floor(w_start * bin_scale)
        b1 = math.floor(w_end * bin_scale)
        if b1 - b0 > max_span_bins:
            return None
        return b0, b1

    def _index_word(w_key: str, idx: int, w_start: float, w_end: float, *, sorted_insert: bool = False) -> None:
        br = _word_bin_range(w_start, w_end)
        if br is None:
            bucket = long_by_key.setdefault(w_key, [])
            if sorted_insert:
                insort(bucket, idx)
            else:
                bucket.append(idx)
            return
        key_bins = bins_by_key.setdefault(w_key, {})
        for b in range(br[0], br[1] + 1):
            bucket = key_bins.setdefault(b, [])
            if sorted_insert:
                insort(bucket, idx)
            else:
                bucket.append(idx)

    def _unindex_word(w_key: str, idx: int, w_start: float, w_end: float) -> None:
        br = _word_bin_range(w_start, w_end)
        if br is None:
            bucket = long_by_key.get(w_key)
            if bucket is not None:
                try:
                    bucket.remove(idx)
                except ValueError:
                    pass
            return
        key_bins = bins_by_key.get(w_key)
        if key_bins is None:
            return
        for b in range(br[0], br[1] + 1):
            bucket = key_bins.get(b)
            if bucket is not None:
                try:
                    bucket.remove(idx)
                except ValueError:
                    pass

    for word in words:
        if not isinstance(word, dict):
            continue
        text = word.get("text")
        if not isinstance(text, str):
            continue
        start = _to_float(word.get("start"), math.nan)
        end = _to_float(word.get("end"), math.nan)
        if not math.isfinite(start) or not math.isfinite(end) or end < start:
            continue
        window = word.get("_window")
        if window is not None:
            heard.setdefault(id(window), {}).setdefault(_word_key(text), []).append(start)

        # Turns are sorted by start; only turns with turn["start"] < end can overlap.
        hi = bisect_left(turn_starts, end)
        best_rank: Optional[tuple] = None
        best_turn: Dict[str, Any] = {}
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
                    best_turn = turn

        if best_rank is None:
            edge_words.append({**word, "_start": start, "_end": end})
            continue

        candidate = {
            **word,
            "speaker": best_turn["speaker"],
            "_rank": best_rank,
            "_start": start,
            "_end": end,
        }
        if not _window_owns(window, best_turn, start):
            neighbour_words.append(candidate)
            continue
        key = _word_key(text)
        duplicate_index: Optional[int] = None
        if key:
            key_bins = bins_by_key.get(key)
            if key_bins is not None:
                br = _word_bin_range(start, end)
                if br is not None:
                    for b in range(br[0], br[1] + 1):
                        bucket = key_bins.get(b)
                        if not bucket:
                            continue
                        for idx in bucket:
                            if duplicate_index is not None and idx >= duplicate_index:
                                break
                            existing = assigned[idx]
                            ex_start = existing["_start"]
                            ex_end = existing["_end"]
                            if (end if end < ex_end else ex_end) > (start if start > ex_start else ex_start):
                                duplicate_index = idx
                                break
                else:
                    # Extremely long candidate word (>128s): check all bins for this key.
                    for bucket in key_bins.values():
                        for idx in bucket:
                            if duplicate_index is not None and idx >= duplicate_index:
                                break
                            existing = assigned[idx]
                            ex_start = existing["_start"]
                            ex_end = existing["_end"]
                            if (end if end < ex_end else ex_end) > (start if start > ex_start else ex_start):
                                duplicate_index = idx
                                break
            long_bucket = long_by_key.get(key)
            if long_bucket:
                for idx in long_bucket:
                    if duplicate_index is not None and idx >= duplicate_index:
                        break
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
                _index_word(key, new_index, start, end)
        elif best_rank < assigned[duplicate_index]["_rank"]:
            prev = assigned[duplicate_index]
            assigned[duplicate_index] = candidate
            if key and (prev["_start"] != start or prev["_end"] != end):
                _unindex_word(key, duplicate_index, prev["_start"], prev["_end"])
                _index_word(key, duplicate_index, start, end, sorted_insert=True)

    brief_turns = [turn for turn in all_turns if turn["end"] - turn["start"] < DEFAULT_MIN_TURN_SECONDS]
    _add_edge_words(assigned, edge_words, neighbour_words, turns, brief_turns, heard)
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
        # Too short to transcribe on their own, but they tell who said a word beside a longer turn.
        "briefSpeakerSegments": [
            turn for turn in normalize_speaker_turns(speaker_segments, min_turn_seconds=0.0)
            if turn["end"] - turn["start"] < DEFAULT_MIN_TURN_SECONDS
        ],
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
    from common.app_watch import end_with_app
    end_with_app()
    main()
