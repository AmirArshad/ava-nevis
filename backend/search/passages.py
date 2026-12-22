"""Snippet parts and searchable passages built from transcripts and captions."""

from __future__ import annotations

import math
import re
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .index_common import SNIPPET_END, SNIPPET_START, _clean_inline

TARGET_MIN_PASSAGE_MS = 15_000
MAX_PASSAGE_DURATION_MS = 25_000
HARD_MAX_PASSAGE_DURATION_MS = 30_000
TARGET_MIN_PASSAGE_CHARS = 260
MAX_PASSAGE_CHARS = 500
HARD_MAX_PASSAGE_CHARS = 600

UNTIMED_CHUNK_CHARS = 450

_HEADING_2_6_RE = re.compile(r"^#{2,6}\s+")
_HEADING_1_RE = re.compile(r"^#\s+")
_HEADING_ANY_RE = re.compile(r"^#{1,6}\s+")
_LIST_BULLET_RE = re.compile(r"^[-*]\s+")
_SPEAKER_NUM_RE = re.compile(r"speaker\s+(\d+)", re.IGNORECASE)
_SPEAKER_UNDERSCORE_RE = re.compile(r"speaker_(\d{2})", re.IGNORECASE)

_SUMMARY_META_LINE_RE_CACHE: Optional[re.Pattern[str]] = None
_SUMMARY_PIPELINE_CACHE = None


def _get_summary_pipeline():
    global _SUMMARY_PIPELINE_CACHE
    if _SUMMARY_PIPELINE_CACHE is None:
        from summaries import summary_pipeline
        _SUMMARY_PIPELINE_CACHE = summary_pipeline
    return _SUMMARY_PIPELINE_CACHE


def _get_summary_meta_line_re() -> re.Pattern[str]:
    global _SUMMARY_META_LINE_RE_CACHE
    if _SUMMARY_META_LINE_RE_CACHE is not None:
        return _SUMMARY_META_LINE_RE_CACHE
    from summaries import language_labels as summary_language_labels

    keys = {
        "Profile",
        "Model",
        "Generated",
        "Tag",
        "Type",
        "Template",
        "File",
        "Date",
        "Duration",
        "Language",
        "Status",
        "Last error",
    }
    for row in summary_language_labels.LANGUAGE_LABELS.values():
        keys.update(row[8:11])
    keys.update(summary_language_labels.TAG_META_LABELS.values())
    escaped = "|".join(sorted((re.escape(k) for k in keys if k), key=len, reverse=True))
    _SUMMARY_META_LINE_RE_CACHE = re.compile(
        rf"^\*\*(?:{escaped}):?\*\*.*$",
        re.IGNORECASE,
    )
    return _SUMMARY_META_LINE_RE_CACHE


def snippet_text_to_parts(raw_snippet: Any) -> List[Dict[str, Any]]:
    """Convert sentinel-delimited snippet text into safe structured highlight parts."""
    text = str(raw_snippet or "")
    if not text:
        return []

    parts: List[Dict[str, Any]] = []
    cursor = 0
    while cursor < len(text):
        start_idx = text.find(SNIPPET_START, cursor)
        if start_idx == -1:
            tail = text[cursor:].replace(SNIPPET_END, "")
            if tail:
                parts.append({"text": tail, "match": False})
            break

        if start_idx > cursor:
            plain = text[cursor:start_idx].replace(SNIPPET_END, "")
            if plain:
                parts.append({"text": plain, "match": False})

        end_idx = text.find(SNIPPET_END, start_idx + 1)
        if end_idx == -1:
            rem = text[start_idx + 1 :].replace(SNIPPET_START, "")
            if rem:
                parts.append({"text": rem, "match": True})
            break

        highlighted = text[start_idx + 1 : end_idx].replace(SNIPPET_START, "")
        if highlighted:
            parts.append({"text": highlighted, "match": True})
        cursor = end_idx + 1

    merged: List[Dict[str, Any]] = []
    for part in parts:
        if not part["text"]:
            continue
        if merged and merged[-1]["match"] == part["match"]:
            merged[-1]["text"] += part["text"]
        else:
            merged.append(part)
    return merged


def _build_window_snippet_parts(
    text: str,
    tokens: Sequence[str],
    *,
    max_chars: int = 180,
) -> List[Dict[str, Any]]:
    cleaned = _clean_inline(text)
    if not cleaned:
        return []

    valid_tokens = [tok for tok in tokens if tok]
    if not valid_tokens:
        excerpt = cleaned[:max_chars] + ("…" if len(cleaned) > max_chars else "")
        return [{"text": excerpt, "match": False}]

    pattern = re.compile(
        "|".join(re.escape(tok) for tok in sorted(valid_tokens, key=len, reverse=True)),
        re.IGNORECASE,
    )
    first_match = pattern.search(cleaned)
    if not first_match:
        excerpt = cleaned[:max_chars] + ("…" if len(cleaned) > max_chars else "")
        return [{"text": excerpt, "match": False}]

    if len(cleaned) <= max_chars:
        window = cleaned
        prefix_ellipsis = ""
        suffix_ellipsis = ""
    else:
        half = max_chars // 2
        center = (first_match.start() + first_match.end()) // 2
        start = max(0, center - half)
        end = min(len(cleaned), start + max_chars)
        if end - start < max_chars:
            start = max(0, end - max_chars)
        window = cleaned[start:end]
        prefix_ellipsis = "…" if start > 0 else ""
        suffix_ellipsis = "…" if end < len(cleaned) else ""

    parts: List[Dict[str, Any]] = []
    if prefix_ellipsis:
        parts.append({"text": prefix_ellipsis, "match": False})

    pos = 0
    for match in pattern.finditer(window):
        if match.start() > pos:
            parts.append({"text": window[pos : match.start()], "match": False})
        parts.append({"text": match.group(0), "match": True})
        pos = match.end()
    if pos < len(window):
        parts.append({"text": window[pos:], "match": False})
    if suffix_ellipsis:
        parts.append({"text": suffix_ellipsis, "match": False})

    merged: List[Dict[str, Any]] = []
    for part in parts:
        if not part["text"]:
            continue
        if merged and merged[-1]["match"] == part["match"]:
            merged[-1]["text"] += part["text"]
        else:
            merged.append(part)
    return merged


def _parts_to_excerpt(parts: Sequence[Dict[str, Any]]) -> str:
    return "".join(str(part.get("text") or "") for part in parts).strip()


def _parse_duration_seconds(meeting: Dict[str, Any]) -> float:
    raw_seconds = meeting.get("durationSeconds")
    if raw_seconds is not None:
        try:
            value = float(raw_seconds)
            if math.isfinite(value) and value >= 0:
                return value
        except (TypeError, ValueError):
            pass

    raw_str = str(meeting.get("duration") or "").strip()
    if ":" in raw_str:
        try:
            parts = [int(p) for p in raw_str.split(":")]
            if len(parts) == 2:
                return float(parts[0] * 60 + parts[1])
            if len(parts) == 3:
                return float(parts[0] * 3600 + parts[1] * 60 + parts[2])
        except ValueError:
            pass
    return 0.0


def _is_placeholder_transcript(text: str, transcription_status: str) -> bool:
    """True for the file that stands in for a transcript, never for a finished transcript.

    A recording keeps its finished transcript while a new attempt is pending and after it failed.
    """
    stripped = str(text or "").lstrip()
    return stripped.startswith("# Recording Awaiting Transcription") and (
        transcription_status in ("pending", "failed")
        or "The recording was saved successfully, but a transcript is not available yet." in stripped
    )


def _group_caption_cues(cues: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Group caption-scale cues into ~15-25s / ~300-500 char search passages."""
    passages: List[Dict[str, Any]] = []
    bucket_texts: List[str] = []
    bucket_start_ms: Optional[int] = None
    bucket_end_ms: Optional[int] = None
    bucket_speaker: str = ""
    bucket_chars = 0

    def flush() -> None:
        nonlocal bucket_texts, bucket_start_ms, bucket_end_ms, bucket_speaker, bucket_chars
        if not bucket_texts or bucket_start_ms is None or bucket_end_ms is None:
            bucket_texts = []
            bucket_start_ms = None
            bucket_end_ms = None
            bucket_speaker = ""
            bucket_chars = 0
            return
        joined = " ".join(bucket_texts).strip()
        if joined:
            passages.append(
                {
                    "kind": "transcript",
                    "start_ms": bucket_start_ms,
                    "end_ms": max(bucket_start_ms + 100, bucket_end_ms),
                    "speaker": bucket_speaker,
                    "text": joined,
                }
            )
        bucket_texts = []
        bucket_start_ms = None
        bucket_end_ms = None
        bucket_speaker = ""
        bucket_chars = 0

    for cue in cues:
        if not isinstance(cue, dict):
            continue
        text = _clean_inline(cue.get("text"))
        if not text:
            continue
        try:
            start_ms = max(0, int(cue["startMs"]))
            end_ms = max(start_ms + 1, int(cue["endMs"]))
        except (KeyError, TypeError, ValueError):
            continue
        speaker = _clean_inline(cue.get("speaker"))

        if bucket_texts and bucket_start_ms is not None and bucket_end_ms is not None:
            current_duration = bucket_end_ms - bucket_start_ms
            prospective_duration = max(bucket_end_ms, end_ms) - bucket_start_ms
            prospective_chars = bucket_chars + 1 + len(text)

            speaker_changed = speaker != bucket_speaker
            soft_dur_reached = (
                prospective_duration > MAX_PASSAGE_DURATION_MS
                and (current_duration >= TARGET_MIN_PASSAGE_MS or bucket_chars >= TARGET_MIN_PASSAGE_CHARS)
            )
            soft_chars_reached = (
                prospective_chars > MAX_PASSAGE_CHARS and bucket_chars >= TARGET_MIN_PASSAGE_CHARS
            )
            hard_limit_reached = (
                prospective_duration > HARD_MAX_PASSAGE_DURATION_MS
                or prospective_chars > HARD_MAX_PASSAGE_CHARS
            )

            if speaker_changed or soft_dur_reached or soft_chars_reached or hard_limit_reached:
                flush()

        if bucket_start_ms is None:
            bucket_start_ms = start_ms
            bucket_end_ms = end_ms
            bucket_speaker = speaker
            bucket_texts = [text]
            bucket_chars = len(text)
        else:
            bucket_end_ms = max(bucket_end_ms or end_ms, end_ms)
            bucket_texts.append(text)
            bucket_chars += 1 + len(text)

    flush()
    return passages


def _chunk_plain_paragraphs(
    text: str,
    *,
    kind: str,
    max_chars: int = UNTIMED_CHUNK_CHARS,
) -> List[Dict[str, Any]]:
    """Split untimed Markdown/text into bounded passages while skipping header boilerplate."""
    lines = str(text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    paragraphs: List[Tuple[str, str]] = []
    current_lines: List[str] = []
    current_speaker = ""
    in_header_preamble = True
    before_first_section = True

    def flush_para(*, reset_speaker: bool = False) -> None:
        nonlocal current_speaker
        if current_lines:
            joined = _clean_inline(" ".join(current_lines))
            if joined:
                paragraphs.append((current_speaker, joined))
            current_lines.clear()
        if reset_speaker:
            current_speaker = ""

    summary_meta_line_re = _get_summary_meta_line_re()

    for raw_line in lines:
        stripped = raw_line.strip()
        if not stripped:
            flush_para()
            continue
        if _HEADING_2_6_RE.match(stripped):
            before_first_section = False
        if in_header_preamble and _HEADING_1_RE.match(stripped):
            continue
        if (in_header_preamble or (kind == "summary" and before_first_section)) and summary_meta_line_re.match(stripped):
            continue
        if stripped in ("---", "***", "___"):
            flush_para(reset_speaker=True)
            continue
        if stripped.startswith("## ") and stripped[3:].strip().lower() == "transcript":
            in_header_preamble = False
            flush_para(reset_speaker=True)
            continue
        in_header_preamble = False
        if stripped.startswith("#"):
            flush_para(reset_speaker=True)
            heading_text = _clean_inline(_HEADING_ANY_RE.sub("", stripped))
            if heading_text:
                current_lines.append(heading_text)
            continue

        line_body = _LIST_BULLET_RE.sub("", stripped)
        if kind == "transcript":
            detected_speaker, speaker_text = _split_markdown_speaker_prefix(line_body)
            if detected_speaker:
                if current_lines and current_speaker != detected_speaker:
                    flush_para()
                current_speaker = detected_speaker
                if speaker_text:
                    current_lines.append(speaker_text)
                continue

        cleaned_line = _clean_inline(line_body)
        if cleaned_line:
            current_lines.append(cleaned_line)
    flush_para(reset_speaker=True)

    chunks: List[Dict[str, Any]] = []
    buf: List[str] = []
    buf_len = 0
    buf_speaker = ""

    def flush_chunk() -> None:
        nonlocal buf, buf_len, buf_speaker
        if buf:
            chunks.append(
                {
                    "kind": kind,
                    "start_ms": None,
                    "end_ms": None,
                    "speaker": buf_speaker,
                    "text": " ".join(buf).strip(),
                }
            )
            buf = []
            buf_len = 0
            buf_speaker = ""

    for speaker, para in paragraphs:
        if buf and speaker != buf_speaker:
            flush_chunk()

        if len(para) > max_chars:
            flush_chunk()
            for idx in range(0, len(para), max_chars):
                piece = para[idx : idx + max_chars].strip()
                if piece:
                    chunks.append(
                        {
                            "kind": kind,
                            "start_ms": None,
                            "end_ms": None,
                            "speaker": speaker,
                            "text": piece,
                        }
                    )
            continue

        if buf and buf_len + 1 + len(para) > max_chars:
            flush_chunk()
        if not buf:
            buf_speaker = speaker
        buf.append(para)
        buf_len += (1 if buf_len else 0) + len(para)

    flush_chunk()
    return chunks


_BOLD_SPEAKER_RE = re.compile(r"^\*\*(?P<speaker>[^*\n]{1,64}):\*\*\s*(?P<text>.*)$")
_PLAIN_SPEAKER_RE = re.compile(r"^(?P<speaker>Speaker\s+\d+|SPEAKER_\d{2}|Unknown):\s*(?P<text>.*)$", re.IGNORECASE)


def _speaker_label(raw_label: Any) -> str:
    """The label as speaker names are stored under it: ``Speaker 1`` or ``SPEAKER_00``. Unknown is no speaker."""
    speaker = _clean_inline(raw_label)
    numbered = _SPEAKER_NUM_RE.fullmatch(speaker)
    if numbered:
        return f"Speaker {numbered.group(1).lstrip('0') or '0'}"
    underscored = _SPEAKER_UNDERSCORE_RE.fullmatch(speaker)
    if underscored:
        return f"SPEAKER_{underscored.group(1)}"
    return "" if speaker.lower() == "unknown" else speaker


def _split_markdown_speaker_prefix(raw_line: str) -> Tuple[str, str]:
    cleaned = _clean_inline(raw_line)
    for pattern in (_BOLD_SPEAKER_RE, _PLAIN_SPEAKER_RE):
        match = pattern.match(cleaned)
        if match:
            return _speaker_label(match.group("speaker")), _clean_inline(match.group("text"))
    return "", cleaned


def _build_markdown_passages(transcript_text: str) -> List[Dict[str, Any]]:
    summary_pipeline = _get_summary_pipeline()
    ts_re = summary_pipeline.TRANSCRIPT_TIMESTAMP_RE
    untimed_re = summary_pipeline.UNTIMED_SPEAKER_RE
    parse_ts = summary_pipeline.parse_timestamp

    lines = summary_pipeline.spoken_markdown(transcript_text).split("\n")
    passages: List[Dict[str, Any]] = []
    index = 0
    plain_lines: List[str] = []

    def flush_plain() -> None:
        if not plain_lines:
            return
        for passage in _chunk_plain_paragraphs("\n".join(plain_lines), kind="transcript"):
            passages.append({**passage, "speaker": passage["speaker"] or None})
        plain_lines.clear()

    while index < len(lines):
        stripped = lines[index].strip()
        ts_match = ts_re.match(stripped)
        if not ts_match:
            untimed = untimed_re.match(stripped)
            if not untimed:
                plain_lines.append(lines[index])
                index += 1
                continue
            flush_plain()
            speaker = _speaker_label(untimed.group("speaker"))
            initial_text = _clean_inline(untimed.group("text"))
            text_parts = [initial_text] if initial_text else []
            cursor = index + 1
            while cursor < len(lines):
                body = lines[cursor].strip()
                if (not body or body.startswith("#") or body in ("---", "***", "___")
                        or ts_re.match(body)
                        or untimed_re.match(body)):
                    break
                text_parts.append(_clean_inline(body))
                cursor += 1
            joined = _clean_inline(" ".join(text_parts))
            if joined:
                passages.append({"kind": "transcript", "start_ms": None, "end_ms": None,
                                 "speaker": speaker, "text": joined})
            index = cursor
            continue

        flush_plain()
        start_sec = max(0.0, float(parse_ts(ts_match.group("start"))))
        end_sec = max(start_sec, float(parse_ts(ts_match.group("end"))))
        start_ms = int(round(start_sec * 1000.0))
        end_ms = max(start_ms + 100, int(round(end_sec * 1000.0)))

        speaker = ""
        text_parts: List[str] = []
        tail = _clean_inline(ts_match.group("tail"))
        if tail:
            inline_speaker, inline_text = _split_markdown_speaker_prefix(tail)
            if inline_speaker:
                speaker = inline_speaker
            if inline_text:
                text_parts.append(inline_text)

        cursor = index + 1
        while cursor < len(lines):
            next_stripped = lines[cursor].strip()
            if ts_re.match(next_stripped) or untimed_re.match(next_stripped):
                break
            # The app writes the spoken text directly below its time, so there it is no heading or rule.
            if (cursor > index + 1 or text_parts) and (
                _HEADING_ANY_RE.match(next_stripped) or next_stripped in ("---", "***", "___")
            ):
                break
            if next_stripped:
                if not speaker and not text_parts:
                    body_speaker, body_text = _split_markdown_speaker_prefix(next_stripped)
                    if body_speaker:
                        speaker = body_speaker
                    if body_text:
                        text_parts.append(body_text)
                else:
                    cleaned_part = _clean_inline(next_stripped)
                    if cleaned_part:
                        text_parts.append(cleaned_part)
            cursor += 1

        joined = _clean_inline(" ".join(text_parts))
        if joined:
            passages.append(
                {
                    "kind": "transcript",
                    "start_ms": start_ms,
                    "end_ms": end_ms,
                    "speaker": speaker,
                    "text": joined,
                }
            )
        index = cursor

    flush_plain()
    return passages
