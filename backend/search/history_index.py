"""Disposable SQLite FTS5 full-text index over local AvaNevis meeting history.

``meetings.json``, committed ``.md`` transcripts, ``{stem}.captions.json``
sidecars, and summary sidecars inside ``recordings_dir`` remain the sole source
of truth. This index lives in ``userData/search/history-index.sqlite`` and is
atomically rebuilt whenever missing, stale in schema, or corrupted.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sqlite3
import sys
import tempfile
import time
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
from typing import AbstractSet, Any, Dict, Iterable, List, NamedTuple, Optional, Sequence, Tuple

from .win_files import directory_change_times, is_held_open

INDEX_SCHEMA_VERSION = "3"
INDEX_FINGERPRINT_VERSION = "fp-v3"
TOKENIZER_SPEC = "porter unicode61 remove_diacritics 2"
SNIPPET_START = "\x01"
SNIPPET_END = "\x02"

TARGET_MIN_PASSAGE_MS = 15_000
MAX_PASSAGE_DURATION_MS = 25_000
HARD_MAX_PASSAGE_DURATION_MS = 30_000
TARGET_MIN_PASSAGE_CHARS = 260
MAX_PASSAGE_CHARS = 500
HARD_MAX_PASSAGE_CHARS = 600

UNTIMED_CHUNK_CHARS = 450

_RACY_MTIME_WINDOW_NS = 25_000_000

_TOKEN_SPLIT_RE = re.compile(r'[^\s"*^():\[\]{}<>,.!?;:/\\|`~+=@#$%&-]+')
_CJK_CHAR_RE = re.compile(
    r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]"
)
_ISO_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_HSPACE_RE = re.compile(r"[ \t]+")
_HEADING_2_6_RE = re.compile(r"^#{2,6}\s+")
_HEADING_1_RE = re.compile(r"^#\s+")
_HEADING_ANY_RE = re.compile(r"^#{1,6}\s+")
_LIST_BULLET_RE = re.compile(r"^[-*]\s+")
_SPEAKER_NUM_RE = re.compile(r"speaker\s+(\d+)", re.IGNORECASE)
_SPEAKER_UNDERSCORE_RE = re.compile(r"speaker_(\d{2})", re.IGNORECASE)

_SUMMARY_META_LINE_RE_CACHE: Optional[re.Pattern[str]] = None
_MEETING_NORM_CACHE = None
_SUMMARY_PIPELINE_CACHE = None
_CAPTIONS_MODULE_CACHE = None


def _get_meeting_manager_cls():
    from meeting_manager import MeetingManager
    return MeetingManager


def _get_meeting_norm():
    global _MEETING_NORM_CACHE
    if _MEETING_NORM_CACHE is None:
        from meetings import normalization as meeting_norm
        _MEETING_NORM_CACHE = meeting_norm
    return _MEETING_NORM_CACHE


def _get_speaker_names_helpers():
    from meetings.speaker_names import normalize_speaker_names, speaker_names_hash
    return normalize_speaker_names, speaker_names_hash


def _get_summary_pipeline():
    global _SUMMARY_PIPELINE_CACHE
    if _SUMMARY_PIPELINE_CACHE is None:
        from summaries import summary_pipeline
        _SUMMARY_PIPELINE_CACHE = summary_pipeline
    return _SUMMARY_PIPELINE_CACHE


def _get_captions_module():
    global _CAPTIONS_MODULE_CACHE
    if _CAPTIONS_MODULE_CACHE is None:
        from transcription import captions as transcript_captions
        _CAPTIONS_MODULE_CACHE = transcript_captions
    return _CAPTIONS_MODULE_CACHE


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


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _strip_sentinels(value: Any) -> str:
    cleaned = value if type(value) is str else str(value or "")
    if SNIPPET_START in cleaned:
        cleaned = cleaned.replace(SNIPPET_START, "")
    if SNIPPET_END in cleaned:
        cleaned = cleaned.replace(SNIPPET_END, "")
    if "\t" in cleaned or "  " in cleaned:
        cleaned = _HSPACE_RE.sub(" ", cleaned)
    return cleaned.strip()


def _clean_inline(value: Any) -> str:
    cleaned = value if type(value) is str else str(value or "")
    if SNIPPET_START in cleaned:
        cleaned = cleaned.replace(SNIPPET_START, "")
    if SNIPPET_END in cleaned:
        cleaned = cleaned.replace(SNIPPET_END, "")
    return " ".join(cleaned.split())


def _contains_cjk(text: str) -> bool:
    return bool(_CJK_CHAR_RE.search(str(text or "")))


def _has_searchable_char(token: str) -> bool:
    return any(unicodedata.category(ch)[0] in ("L", "N") for ch in token)


def extract_query_tokens(raw_query: Any) -> List[str]:
    """Extract safe literal search tokens, stripping FTS5 syntax operators."""
    raw = str(raw_query or "").replace("\x00", " ").strip()
    if not raw:
        return []

    tokens: List[str] = []
    seen = set()
    for match in _TOKEN_SPLIT_RE.finditer(raw):
        token = _strip_sentinels(match.group(0)).strip("'_-")
        if not token or not _has_searchable_char(token):
            continue
        key = token.casefold()
        if key in seen:
            continue
        seen.add(key)
        tokens.append(token)
    return tokens


def build_fts5_query(
    raw_query: Any,
    *,
    mode: str = "and",
    prefix_last: bool = False,
) -> Tuple[str, List[str]]:
    """Build an injection-safe FTS5 MATCH string and return (match_expr, tokens)."""
    tokens = extract_query_tokens(raw_query)
    if not tokens:
        return "", []

    quoted: List[str] = []
    last_index = len(tokens) - 1
    for index, token in enumerate(tokens):
        safe = token.replace('"', "")
        if not safe:
            continue
        if (
            prefix_last
            and index == last_index
            and len(safe) >= 2
            and not _contains_cjk(safe)
        ):
            quoted.append(f'"{safe}"*')
        else:
            quoted.append(f'"{safe}"')

    if not quoted:
        return "", []

    joiner = " OR " if mode == "or" else " AND "
    return joiner.join(quoted), tokens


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
    if transcription_status in ("pending", "failed"):
        return True
    stripped = str(text or "").lstrip()
    if (
        stripped.startswith("# Recording Awaiting Transcription")
        and "The recording was saved successfully, but a transcript is not available yet." in stripped
    ):
        return True
    return False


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


def _split_markdown_speaker_prefix(raw_line: str) -> Tuple[str, str]:
    cleaned = _clean_inline(raw_line)
    for pattern in (_BOLD_SPEAKER_RE, _PLAIN_SPEAKER_RE):
        match = pattern.match(cleaned)
        if match:
            speaker = _clean_inline(match.group("speaker"))
            numbered = _SPEAKER_NUM_RE.fullmatch(speaker)
            underscored = _SPEAKER_UNDERSCORE_RE.fullmatch(speaker)
            if numbered:
                speaker = f"Speaker {numbered.group(1).lstrip('0') or '0'}"
            elif underscored:
                speaker = f"SPEAKER_{underscored.group(1)}"
            if speaker.lower() == "unknown":
                speaker = ""
            return speaker, _clean_inline(match.group("text"))
    return "", cleaned


def _build_markdown_passages(transcript_text: str) -> List[Dict[str, Any]]:
    summary_pipeline = _get_summary_pipeline()
    ts_re = summary_pipeline.TRANSCRIPT_TIMESTAMP_RE
    untimed_re = summary_pipeline.UNTIMED_SPEAKER_RE
    parse_ts = summary_pipeline.parse_timestamp

    lines = str(transcript_text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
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
            speaker = _clean_inline(untimed.group("speaker"))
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
            if (
                ts_re.match(next_stripped)
                or untimed_re.match(next_stripped)
                or _HEADING_ANY_RE.match(next_stripped)
                or next_stripped in ("---", "***", "___")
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


import stat as _stat


def _hash_lf_text(text: str) -> str:
    normalized = text.replace("\r\n", "\n").replace("\r", "\n") if "\r" in text else text
    return f"sha256:{hashlib.sha256(normalized.encode('utf-8')).hexdigest()}"


def _read_utf8_and_hash(file_path: Path, label: str) -> Tuple[str, str]:
    try:
        with open(file_path, "rb") as handle:
            raw = handle.read()
    except OSError as exc:
        print(f"Warning: Could not read {label}: {exc}", file=sys.stderr)
        return "", ""
    try:
        text = raw.decode("utf-8")
        if b"\r" not in raw:
            return text, f"sha256:{hashlib.sha256(raw).hexdigest()}"
        normalized = text.replace("\r\n", "\n").replace("\r", "\n")
        return text, f"sha256:{hashlib.sha256(normalized.encode('utf-8')).hexdigest()}"
    except UnicodeDecodeError:
        text = raw.decode("utf-8", errors="replace")
        return text, _hash_lf_text(text)


class HistoryIndexBusyError(sqlite3.OperationalError):
    """Raised when the history index rebuild lock or WAL is busy."""

    sqlite_errorcode = sqlite3.SQLITE_BUSY


def _fsync_file(file_path: Path) -> None:
    with open(file_path, "r+b") as handle:
        os.fsync(handle.fileno())


def _fsync_directory_best_effort(dir_path: Path) -> None:
    if os.name == "nt":
        return
    flags = getattr(os, "O_RDONLY", 0) | getattr(os, "O_DIRECTORY", 0)
    try:
        dir_fd = os.open(str(dir_path), flags)
    except OSError:
        return
    try:
        os.fsync(dir_fd)
    except OSError:
        pass
    finally:
        try:
            os.close(dir_fd)
        except OSError:
            pass


class _FileStat(NamedTuple):
    """The ``os.stat_result`` fields used in index signatures."""

    st_mode: int
    st_mtime_ns: int
    st_ctime_ns: int
    st_size: int
    st_ino: int


def _with_change_time(
    st: os.stat_result, change_time: Optional[int]
) -> os.stat_result | _FileStat:
    """Put the NTFS change time where POSIX keeps it.

    On Windows ``st_ctime`` is the creation time, so an in-place edit that
    restores the modified time and keeps the size leaves ``st`` unchanged.
    """
    if not change_time:
        return st
    return _FileStat(st.st_mode, st.st_mtime_ns, change_time, st.st_size, st.st_ino)


def _format_stat_sig(
    file_path: Optional[Path],
    st: Optional[os.stat_result | _FileStat],
    *,
    base_dir: Optional[Path] = None,
) -> str:
    if file_path is None or st is None:
        return ""
    if base_dir is not None:
        try:
            rel = os.path.relpath(str(file_path), str(base_dir))
            path_key = os.path.normcase(rel.replace("\\", "/"))
        except ValueError:
            path_key = os.path.normcase(str(file_path).replace("\\", "/"))
    else:
        path_key = os.path.normcase(str(file_path).replace("\\", "/"))
    return f"{path_key}|{st.st_mtime_ns}|{st.st_ctime_ns}|{st.st_size}|{st.st_ino}"


def _is_racy_mtime(mtime_ns: int, now_ns: int) -> bool:
    return abs(now_ns - mtime_ns) < _RACY_MTIME_WINDOW_NS


def _is_authoritative_index_filename(name_lower: str) -> bool:
    if name_lower.endswith(".md"):
        return True
    if name_lower.endswith(".json") and name_lower != "meetings.json":
        return True
    return False


def _compute_sync_fingerprint(
    recordings_dir: Path,
    extra_dirs: Sequence[str] = (),
) -> Tuple[str, bool]:
    """Return (fingerprint, is_racy) using lightweight stat-only scans (zero file opens/reads).

    Covers ``meetings.json`` plus every authoritative ``.md`` and ``.json``
    (e.g. ``.captions.json``) file in ``recordings_dir`` and ``extra_dirs`` so
    in-place edits to transcripts, summaries, or caption sidecars never miss
    re-indexing while keeping warm no-op sync in the low tens of milliseconds
    at N=1,000 recordings.
    """
    now_ns = time.time_ns()
    racy = False

    meetings_file = recordings_dir / "meetings.json"
    root_change_times = directory_change_times(recordings_dir)
    try:
        mj_st = _with_change_time(
            os.lstat(meetings_file),
            root_change_times.get(os.path.normcase("meetings.json")),
        )
        if _stat.S_ISLNK(mj_st.st_mode):
            return "", True
        mj_part = f"1:{mj_st.st_mtime_ns}:{mj_st.st_ctime_ns}:{mj_st.st_size}:{mj_st.st_ino}"
        if _is_racy_mtime(mj_st.st_mtime_ns, now_ns):
            racy = True
    except OSError:
        mj_part = "0"

    file_records: List[Tuple[str, str, int, int, int, int]] = []
    scan_targets: List[Tuple[str, Path]] = [("", recordings_dir)]
    seen_extra: set[str] = set()
    for rel_dir in extra_dirs:
        if not rel_dir or rel_dir in seen_extra:
            continue
        seen_extra.add(rel_dir)
        scan_targets.append((rel_dir, recordings_dir / rel_dir))

    for rel_prefix, scan_path in scan_targets:
        change_times = directory_change_times(scan_path) if rel_prefix else root_change_times
        try:
            with os.scandir(scan_path) as iterator:
                for entry in iterator:
                    name_lower = entry.name.lower()
                    if not _is_authoritative_index_filename(name_lower):
                        continue
                    rel_key = f"{rel_prefix}/{name_lower}" if rel_prefix else name_lower
                    try:
                        st = _with_change_time(
                            entry.stat(follow_symlinks=False),
                            change_times.get(os.path.normcase(entry.name)),
                        )
                    except OSError:
                        racy = True
                        continue
                    if _stat.S_ISLNK(st.st_mode):
                        file_records.append((rel_key, "L", 0, 0, 0, 0))
                    elif _stat.S_ISREG(st.st_mode):
                        file_records.append(
                            (rel_key, "F", st.st_mtime_ns, st.st_ctime_ns, st.st_size, st.st_ino)
                        )
                        if _is_racy_mtime(st.st_mtime_ns, now_ns):
                            racy = True
        except OSError:
            if rel_prefix:
                file_records.append((f"{rel_prefix}/__missing__", "M", 0, 0, 0, 0))

    file_records.sort(key=lambda item: item[0])
    hasher = hashlib.blake2b(digest_size=16)
    for rel_key, kind, mtime_ns, ctime_ns, size, ino in file_records:
        hasher.update(
            f"{rel_key}\0{kind}\0{mtime_ns}\0{ctime_ns}\0{size}\0{ino}\n".encode(
                "utf-8", "surrogatepass"
            )
        )
    files_part = f"{len(file_records)}:{hasher.hexdigest()}"

    extra_part = "|".join(sorted(seen_extra))
    fp = f"{INDEX_FINGERPRINT_VERSION}|{mj_part}|{files_part}|{extra_part}"
    return fp, racy


class _RecordingsScanContext:
    """Single-pass directory entry index for fast, symlink-safe file resolution during sync."""

    def __init__(self, recordings_dir: Path) -> None:
        self.recordings_dir = recordings_dir
        self.resolved_dir_str = os.path.realpath(str(recordings_dir))
        self.resolved_dir_path = Path(self.resolved_dir_str)
        self.resolved_dir_norm = os.path.normcase(self.resolved_dir_str)
        self.raw_dir_norm = os.path.normcase(os.path.normpath(str(recordings_dir)))
        self.entries: Dict[str, os.DirEntry[str]] = {}
        self.stat_cache: Dict[str, Optional[os.stat_result | _FileStat]] = {}
        self.extra_dirs: set[str] = set()
        self.change_times: Dict[str, Dict[str, int]] = {}
        try:
            with os.scandir(self.resolved_dir_str) as iterator:
                for entry in iterator:
                    self.entries[os.path.normcase(entry.name)] = entry
        except OSError:
            pass

    def _change_time(self, dir_path: str, name: str) -> Optional[int]:
        # Listed once per directory, always before the caller reads the file, so
        # an edit during the sync leaves an older time here and is re-read later.
        dir_key = os.path.normcase(dir_path)
        if dir_key not in self.change_times:
            self.change_times[dir_key] = directory_change_times(dir_path)
        return self.change_times[dir_key].get(os.path.normcase(name))

    def _entry_stat(
        self, key: str, entry: os.DirEntry[str]
    ) -> Optional[os.stat_result | _FileStat]:
        if key in self.stat_cache:
            return self.stat_cache[key]
        try:
            st = _with_change_time(
                entry.stat(follow_symlinks=False),
                self._change_time(self.resolved_dir_str, entry.name),
            )
        except OSError:
            st = None
        self.stat_cache[key] = st
        return st

    def resolve_file(
        self,
        manager: Any,
        raw_path: Any,
        *,
        allowed_suffixes: Tuple[str, ...],
        label: str,
    ) -> Tuple[Optional[Path], Optional[os.stat_result | _FileStat]]:
        if not raw_path:
            return None, None
        raw_str = str(raw_path)
        norm_path = os.path.normpath(raw_str)
        parent_str, name = os.path.split(norm_path)
        parent_norm = os.path.normcase(parent_str)

        if name and (parent_norm == self.resolved_dir_norm or parent_norm == self.raw_dir_norm):
            suffix = os.path.splitext(name)[1].lower()
            if suffix not in allowed_suffixes:
                print(
                    f"Warning: Ignoring {label} path with unsupported extension: {raw_str}",
                    file=sys.stderr,
                )
                return None, None
            key = os.path.normcase(name)
            entry = self.entries.get(key)
            if entry is None:
                return None, None
            if entry.is_symlink():
                print(f"Warning: Ignoring symlink {label}: {raw_str}", file=sys.stderr)
                return None, None
            st = self._entry_stat(key, entry)
            if st is None or not _stat.S_ISREG(st.st_mode):
                return None, None
            return self.resolved_dir_path / entry.name, st

        safe_path = manager._resolve_accessible_recordings_file(
            Path(raw_str),
            allowed_suffixes=allowed_suffixes,
            must_exist=True,
            label=label,
        )
        if safe_path is None:
            return None, None
        try:
            st = _with_change_time(
                safe_path.stat(), self._change_time(str(safe_path.parent), safe_path.name)
            )
        except OSError:
            return None, None
        try:
            rel_parent = safe_path.parent.relative_to(self.resolved_dir_path)
            rel_parent_str = str(rel_parent)
            if rel_parent_str and rel_parent_str != ".":
                self.extra_dirs.add(rel_parent_str)
        except ValueError:
            pass
        return safe_path, st


def _captions_candidate_paths(meeting: Dict[str, Any]) -> List[str]:
    candidates: List[str] = []
    explicit_path = meeting.get("captionsPath")
    if explicit_path:
        candidates.append(str(explicit_path))
    audio_path = meeting.get("audioPath")
    if audio_path:
        audio_str = str(audio_path)
        root_part, _ext = os.path.splitext(audio_str)
        candidates.append(f"{root_part}.captions.json")
    return candidates


def _resolve_meeting_captions(
    manager: Any,
    meeting: Dict[str, Any],
    transcript_hash: str,
    scan_ctx: Optional[_RecordingsScanContext] = None,
    *,
    now_ns: Optional[int] = None,
    base_dir: Optional[Path] = None,
) -> Tuple[str, Optional[List[Dict[str, Any]]], str, bool, bool]:
    candidates = _captions_candidate_paths(meeting)
    if not candidates:
        return "", None, "", False, False

    check_now_ns = time.time_ns() if now_ns is None else now_ns
    transcript_captions = None
    seen = set()
    sig_parts: List[str] = []
    matched_hash = ""
    matched_cues: Optional[List[Dict[str, Any]]] = None
    had_read_error = False
    has_racy_stat = False

    for candidate in candidates:
        if scan_ctx is not None:
            safe_path, st = scan_ctx.resolve_file(
                manager,
                candidate,
                allowed_suffixes=(".json",),
                label="captions",
            )
        else:
            safe_path = manager._resolve_accessible_recordings_file(
                Path(candidate),
                allowed_suffixes=(".json",),
                must_exist=True,
                label="captions",
            )
            try:
                st = safe_path.stat() if safe_path is not None else None
            except OSError:
                st = None
        if safe_path is None:
            continue
        key = str(safe_path)
        if key in seen:
            continue
        seen.add(key)
        if st is not None and _is_racy_mtime(st.st_mtime_ns, check_now_ns):
            has_racy_stat = True
        sig_parts.append(_format_stat_sig(safe_path, st, base_dir=base_dir))
        if matched_cues is not None:
            # Continue collecting stat signatures for remaining candidates so
            # captions_sig matches _stat_meeting_files_fast unconditionally.
            continue
        try:
            raw_text, raw_hash = _read_utf8_and_hash(safe_path, "captions")
            if not raw_hash:
                had_read_error = True
                continue
            if not raw_text:
                continue
            payload = json.loads(raw_text)
        except (OSError, UnicodeError, json.JSONDecodeError):
            continue
        if transcript_captions is None:
            transcript_captions = _get_captions_module()
        valid, _reason = transcript_captions.validate_captions_payload(
            payload,
            expected_transcript_hash=transcript_hash,
            require_non_empty=True,
        )
        if valid:
            matched_hash = raw_hash
            matched_cues = list(payload["cues"])

    captions_sig = "" if (had_read_error or has_racy_stat) else ";".join(sig_parts)
    return matched_hash, matched_cues, captions_sig, had_read_error, has_racy_stat


def _resolve_meeting_summary_text(
    manager: Any,
    meeting: Dict[str, Any],
    transcript_hash: str,
    scan_ctx: Optional[_RecordingsScanContext] = None,
    *,
    now_ns: Optional[int] = None,
    base_dir: Optional[Path] = None,
) -> Tuple[str, str, str, bool, bool]:
    summary_meta = (meeting.get("ai") or {}).get("summary")
    if not isinstance(summary_meta, dict):
        return "", "", "", False, False
    status = summary_meta.get("status")
    if status not in (None, "completed"):
        return "", "", "", False, False

    expected_hash = str(summary_meta.get("sourceTranscriptHash") or "").strip()
    if expected_hash:
        if expected_hash != transcript_hash:
            return "", "", "", False, False
    else:
        if status != "completed":
            return "", "", "", False, False
        transcription_result = meeting.get("transcriptionResult")
        has_attempt_id = isinstance(transcription_result, dict) and bool(transcription_result.get("attemptId"))
        has_attempt_path = ".transcript-" in os.path.basename(str(meeting.get("transcriptPath") or ""))
        if has_attempt_id or has_attempt_path:
            return "", "", "", False, False

    summary_path = summary_meta.get("markdownPath")
    if not summary_path:
        return "", "", "", False, False
    if scan_ctx is not None:
        safe_path, st = scan_ctx.resolve_file(
            manager,
            summary_path,
            allowed_suffixes=(".md",),
            label="summary",
        )
    else:
        safe_path = manager._resolve_accessible_recordings_file(
            Path(str(summary_path)),
            allowed_suffixes=(".md",),
            must_exist=True,
            label="summary",
        )
        try:
            st = safe_path.stat() if safe_path is not None else None
        except OSError:
            st = None
    if safe_path is None:
        return "", "", "", False, False
    check_now_ns = time.time_ns() if now_ns is None else now_ns
    has_racy_stat = st is not None and _is_racy_mtime(st.st_mtime_ns, check_now_ns)
    text, text_hash = _read_utf8_and_hash(safe_path, "summary")
    if not text_hash:
        return "", "", "", True, has_racy_stat
    sig = "" if has_racy_stat else _format_stat_sig(safe_path, st, base_dir=base_dir)
    if not text.strip():
        return "", "", sig, False, has_racy_stat
    return text_hash, text, sig, False, has_racy_stat


def _connect_sqlite(db_path: Path, *, fast_build: bool = False) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=5.0)
    try:
        conn.row_factory = sqlite3.Row
        if fast_build:
            conn.execute("PRAGMA journal_mode = OFF;")
            conn.execute("PRAGMA synchronous = OFF;")
            conn.execute("PRAGMA temp_store = MEMORY;")
            conn.execute("PRAGMA cache_size = -64000;")
            conn.execute("PRAGMA locking_mode = EXCLUSIVE;")
            conn.execute("PRAGMA foreign_keys = OFF;")
        else:
            conn.execute("PRAGMA journal_mode = WAL;")
            conn.execute("PRAGMA synchronous = NORMAL;")
            conn.execute("PRAGMA busy_timeout = 5000;")
            conn.execute("PRAGMA foreign_keys = ON;")
            conn.execute("PRAGMA temp_store = MEMORY;")
            conn.execute("PRAGMA cache_size = -16000;")
        return conn
    except BaseException:
        conn.close()
        raise


def _create_indexes_and_triggers(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE INDEX IF NOT EXISTS idx_passages_meeting_seq
            ON passages(meeting_id, seq_index);

        CREATE INDEX IF NOT EXISTS idx_indexed_meetings_date
            ON indexed_meetings(date_iso DESC);

        CREATE TRIGGER IF NOT EXISTS passages_ai AFTER INSERT ON passages BEGIN
            INSERT INTO passages_fts(rowid, title, speaker, text)
            VALUES (new.passage_id, new.title, new.speaker, new.text);
        END;

        CREATE TRIGGER IF NOT EXISTS passages_ad AFTER DELETE ON passages BEGIN
            INSERT INTO passages_fts(passages_fts, rowid, title, speaker, text)
            VALUES ('delete', old.passage_id, old.title, old.speaker, old.text);
        END;

        CREATE TRIGGER IF NOT EXISTS passages_au AFTER UPDATE ON passages BEGIN
            INSERT INTO passages_fts(passages_fts, rowid, title, speaker, text)
            VALUES ('delete', old.passage_id, old.title, old.speaker, old.text);
            INSERT INTO passages_fts(rowid, title, speaker, text)
            VALUES (new.passage_id, new.title, new.speaker, new.text);
        END;
        """
    )


def _create_schema(conn: sqlite3.Connection, *, defer_fts_triggers: bool = False) -> None:
    conn.executescript(
        f"""
        CREATE TABLE IF NOT EXISTS index_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS indexed_meetings (
            meeting_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            date_iso TEXT NOT NULL,
            duration_sec REAL NOT NULL,
            language TEXT NOT NULL,
            tag TEXT NOT NULL DEFAULT '',
            speaker_names_hash TEXT NOT NULL DEFAULT '',
            transcript_hash TEXT NOT NULL,
            summary_hash TEXT NOT NULL,
            captions_hash TEXT NOT NULL,
            title_hash TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS meeting_file_stats (
            meeting_id TEXT PRIMARY KEY,
            transcript_sig TEXT NOT NULL,
            captions_sig TEXT NOT NULL,
            summary_sig TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS passages (
            passage_id INTEGER PRIMARY KEY AUTOINCREMENT,
            meeting_id TEXT NOT NULL REFERENCES indexed_meetings(meeting_id) ON DELETE CASCADE,
            kind TEXT NOT NULL,
            seq_index INTEGER NOT NULL,
            start_ms INTEGER,
            end_ms INTEGER,
            title TEXT NOT NULL,
            speaker TEXT NOT NULL,
            text TEXT NOT NULL,
            source_transcript_hash TEXT NOT NULL
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS passages_fts USING fts5(
            title,
            speaker,
            text,
            content='passages',
            content_rowid='passage_id',
            tokenize='{TOKENIZER_SPEC}'
        );
        """
    )
    if not defer_fts_triggers:
        _create_indexes_and_triggers(conn)
    conn.execute(
        "INSERT OR REPLACE INTO index_meta(key, value) VALUES ('schema_version', ?)",
        (INDEX_SCHEMA_VERSION,),
    )


def _raise_if_busy(error: sqlite3.DatabaseError) -> None:
    if isinstance(error, HistoryIndexBusyError):
        raise error
    if getattr(error, "sqlite_errorcode", 0) & 0xff in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
        raise HistoryIndexBusyError(str(error)) from error


def _raise_if_held_open(error: Exception, *paths: Path) -> None:
    """Report ``error`` as busy only when a handle on one of ``paths`` explains it."""
    if any(is_held_open(path) for path in paths):
        raise HistoryIndexBusyError("another program has the index file open") from error


def _schema_is_valid(conn: sqlite3.Connection) -> bool:
    try:
        tables = {
            row["name"]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type IN ('table', 'view')"
            ).fetchall()
        }
        if not {"index_meta", "indexed_meetings", "passages", "passages_fts"}.issubset(tables):
            return False
        row = conn.execute(
            "SELECT value FROM index_meta WHERE key = 'schema_version'"
        ).fetchone()
        if not row or row["value"] != INDEX_SCHEMA_VERSION:
            return False
        cols = {
            str(info["name"])
            for info in conn.execute("PRAGMA table_info(indexed_meetings)").fetchall()
        }
        if not {"tag", "speaker_names_hash"}.issubset(cols):
            return False
        conn.execute("SELECT rowid FROM passages_fts LIMIT 1").fetchone()
        return True
    except sqlite3.DatabaseError as error:
        _raise_if_busy(error)
        return False


def _remove_sqlite_sidecars(db_path: Path) -> None:
    for suffix in ("-wal", "-shm", "-journal"):
        sidecar = Path(f"{db_path}{suffix}")
        try:
            sidecar.unlink(missing_ok=True)
        except OSError:
            pass


def _extract_meeting_header(meeting: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    meeting_id = str(meeting.get("id") or "").strip()
    if not meeting_id:
        return None
    meeting_norm = _get_meeting_norm()
    normalize_speaker_names, speaker_names_hash = _get_speaker_names_helpers()
    title = _clean_inline(meeting.get("title") or "Untitled recording") or "Untitled recording"
    date_iso = _clean_inline(meeting.get("date") or "")
    duration_sec = _parse_duration_seconds(meeting)
    language = _clean_inline(meeting.get("language") or "")
    tag = meeting_norm.normalize_recording_tag(meeting.get("tag"), strict=False) or ""
    diarization_meta = (meeting.get("ai") or {}).get("diarization")
    speaker_names = diarization_meta.get("speakerNames") if isinstance(diarization_meta, dict) else None
    speaker_names = normalize_speaker_names(speaker_names)
    names_hash = speaker_names_hash(speaker_names)
    status = str(meeting.get("transcriptionStatus") or "completed").strip().lower()
    title_hash = _hash_lf_text(
        f"{title}|{date_iso}|{language}|{status}|{tag}|{names_hash}"
    )
    return {
        "meeting_id": meeting_id,
        "title": title,
        "date_iso": date_iso,
        "duration_sec": duration_sec,
        "language": language,
        "tag": tag,
        "speaker_names": speaker_names,
        "speaker_names_hash": names_hash,
        "status": status,
        "title_hash": title_hash,
    }


def _format_summary_eligibility_sig(meeting: Dict[str, Any]) -> str:
    """Capture metadata fields that determine whether a summary sidecar is eligible for indexing."""
    summary_meta = (meeting.get("ai") or {}).get("summary")
    if isinstance(summary_meta, dict):
        raw_status = summary_meta.get("status")
        status_part = "<none>" if raw_status is None else str(raw_status).strip()
        source_hash = str(summary_meta.get("sourceTranscriptHash") or "").strip()
        md_path = str(summary_meta.get("markdownPath") or "").strip()
    else:
        status_part = "<absent>"
        source_hash = ""
        md_path = ""
    transcription_result = meeting.get("transcriptionResult")
    attempt_id = (
        str(transcription_result.get("attemptId") or "").strip()
        if isinstance(transcription_result, dict)
        else ""
    )
    has_attempt_path = (
        "1" if ".transcript-" in os.path.basename(str(meeting.get("transcriptPath") or "")) else "0"
    )
    return f"{INDEX_FINGERPRINT_VERSION}|elig:{status_part}|{source_hash}|{md_path}|{attempt_id}|{has_attempt_path}"


def _stat_meeting_files_fast(
    manager: Any,
    meeting: Dict[str, Any],
    scan_ctx: _RecordingsScanContext,
    now_ns: int,
) -> Optional[Tuple[str, str, str]]:
    """Compute stat-only file signatures without reading file contents; returns None if racy or inline transcript."""
    if meeting.get("transcript"):
        return None

    base_dir = scan_ctx.resolved_dir_path
    transcript_sig = ""
    raw_transcript_path = meeting.get("transcriptPath")
    if raw_transcript_path:
        t_path, t_st = scan_ctx.resolve_file(
            manager,
            raw_transcript_path,
            allowed_suffixes=(".md",),
            label="transcript",
        )
        if t_st is not None and _is_racy_mtime(t_st.st_mtime_ns, now_ns):
            return None
        transcript_sig = _format_stat_sig(t_path, t_st, base_dir=base_dir)

    cap_parts: List[str] = []
    seen_cap = set()
    for candidate in _captions_candidate_paths(meeting):
        c_path, c_st = scan_ctx.resolve_file(
            manager,
            candidate,
            allowed_suffixes=(".json",),
            label="captions",
        )
        if c_path is None:
            continue
        key = str(c_path)
        if key in seen_cap:
            continue
        seen_cap.add(key)
        if c_st is not None and _is_racy_mtime(c_st.st_mtime_ns, now_ns):
            return None
        cap_parts.append(_format_stat_sig(c_path, c_st, base_dir=base_dir))
    captions_sig = ";".join(cap_parts)

    summary_file_sig = ""
    summary_meta = (meeting.get("ai") or {}).get("summary")
    if isinstance(summary_meta, dict) and summary_meta.get("status") in (None, "completed"):
        summary_path = summary_meta.get("markdownPath")
        if summary_path:
            s_path, s_st = scan_ctx.resolve_file(
                manager,
                summary_path,
                allowed_suffixes=(".md",),
                label="summary",
            )
            if s_st is not None and _is_racy_mtime(s_st.st_mtime_ns, now_ns):
                return None
            summary_file_sig = _format_stat_sig(s_path, s_st, base_dir=base_dir)

    summary_sig = f"{_format_summary_eligibility_sig(meeting)}|{summary_file_sig}"
    return transcript_sig, captions_sig, summary_sig


def _extract_meeting_snapshot(
    manager: Any,
    meeting: Dict[str, Any],
    *,
    scan_ctx: Optional[_RecordingsScanContext] = None,
    header: Optional[Dict[str, Any]] = None,
    now_ns: Optional[int] = None,
) -> Optional[Dict[str, Any]]:
    hdr = header if header is not None else _extract_meeting_header(meeting)
    if hdr is None:
        return None

    check_now_ns = time.time_ns() if now_ns is None else now_ns
    if scan_ctx is not None:
        base_dir: Optional[Path] = scan_ctx.resolved_dir_path
    else:
        raw_rec_dir = getattr(manager, "recordings_dir", None)
        base_dir = Path(os.path.realpath(str(raw_rec_dir))) if raw_rec_dir else None

    status = hdr["status"]
    transcript_text = ""
    transcript_file_hash = ""
    transcript_sig = ""
    had_read_error = False
    has_racy_stat = False
    raw_transcript_path = meeting.get("transcriptPath")
    if raw_transcript_path:
        if scan_ctx is not None:
            safe_transcript_path, t_st = scan_ctx.resolve_file(
                manager,
                raw_transcript_path,
                allowed_suffixes=(".md",),
                label="transcript",
            )
        else:
            safe_transcript_path = manager._resolve_accessible_recordings_file(
                Path(str(raw_transcript_path)),
                allowed_suffixes=(".md",),
                must_exist=True,
                label="transcript",
            )
            try:
                t_st = safe_transcript_path.stat() if safe_transcript_path is not None else None
            except OSError:
                t_st = None
        if safe_transcript_path is not None:
            if t_st is not None and _is_racy_mtime(t_st.st_mtime_ns, check_now_ns):
                has_racy_stat = True
            transcript_text, transcript_file_hash = _read_utf8_and_hash(safe_transcript_path, "transcript")
            if not transcript_file_hash:
                had_read_error = True
                transcript_sig = ""
            elif not has_racy_stat:
                transcript_sig = _format_stat_sig(safe_transcript_path, t_st, base_dir=base_dir)

    if not transcript_text and meeting.get("transcript"):
        transcript_text = str(meeting["transcript"])
        transcript_file_hash = _hash_lf_text(transcript_text)

    transcript_hash = ""
    captions_hash = ""
    summary_hash = ""
    captions_sig = ""
    summary_sig = ""
    caption_cues: Optional[List[Dict[str, Any]]] = None
    summary_text = ""

    if transcript_text.strip() and not _is_placeholder_transcript(transcript_text, status):
        transcript_hash = transcript_file_hash or _hash_lf_text(transcript_text)
        (
            captions_hash,
            caption_cues,
            captions_sig,
            cap_read_err,
            cap_racy,
        ) = _resolve_meeting_captions(
            manager,
            meeting,
            transcript_hash,
            scan_ctx=scan_ctx,
            now_ns=check_now_ns,
            base_dir=base_dir,
        )
        (
            summary_hash,
            summary_text,
            summary_sig,
            sum_read_err,
            sum_racy,
        ) = _resolve_meeting_summary_text(
            manager,
            meeting,
            transcript_hash,
            scan_ctx=scan_ctx,
            now_ns=check_now_ns,
            base_dir=base_dir,
        )
        had_read_error = had_read_error or cap_read_err or sum_read_err
        has_racy_stat = has_racy_stat or cap_racy or sum_racy
        if summary_hash:
            # Reindex existing summaries when passage extraction rules change.
            summary_hash = _hash_lf_text(f"summary-passages-v2|{summary_hash}")

    summary_sig = "" if (had_read_error or has_racy_stat) else f"{_format_summary_eligibility_sig(meeting)}|{summary_sig}"

    return {
        "meeting_id": hdr["meeting_id"],
        "title": hdr["title"],
        "date_iso": hdr["date_iso"],
        "duration_sec": hdr["duration_sec"],
        "language": hdr["language"],
        "tag": hdr["tag"],
        "speaker_names_hash": hdr["speaker_names_hash"],
        "speaker_names": hdr["speaker_names"],
        "transcript_hash": transcript_hash,
        "summary_hash": summary_hash,
        "captions_hash": captions_hash,
        "title_hash": hdr["title_hash"],
        "transcript_text": transcript_text,
        "caption_cues": caption_cues,
        "summary_text": summary_text,
        "transcript_sig": transcript_sig,
        "captions_sig": captions_sig,
        "summary_sig": summary_sig,
        "had_read_error": had_read_error,
        "has_racy_stat": has_racy_stat,
    }


def _build_passages_for_snapshot(snapshot: Dict[str, Any]) -> List[Dict[str, Any]]:
    title = snapshot["title"]
    transcript_hash = snapshot["transcript_hash"]

    passages: List[Dict[str, Any]] = [
        {
            "kind": "title",
            "seq_index": 0,
            "start_ms": None,
            "end_ms": None,
            "title": title,
            "speaker": "",
            "text": "",
            "source_transcript_hash": transcript_hash,
        }
    ]

    seq = 1
    if transcript_hash:
        if snapshot["caption_cues"]:
            transcript_passages = _group_caption_cues(snapshot["caption_cues"])
        else:
            transcript_passages = _build_markdown_passages(snapshot["transcript_text"])

        speaker_names = snapshot["speaker_names"]
        for item in transcript_passages:
            text = _strip_sentinels(item["text"])
            if not text:
                continue
            raw_speaker = item.get("speaker") or ""
            resolved_speaker = speaker_names.get(raw_speaker) or raw_speaker
            passages.append(
                {
                    "kind": "transcript",
                    "seq_index": seq,
                    "start_ms": item["start_ms"],
                    "end_ms": item["end_ms"],
                    "title": title,
                    "speaker": _strip_sentinels(resolved_speaker) if resolved_speaker else "",
                    "text": text,
                    "source_transcript_hash": transcript_hash,
                }
            )
            seq += 1

        if snapshot["summary_text"]:
            for item in _chunk_plain_paragraphs(snapshot["summary_text"], kind="summary"):
                text = _strip_sentinels(item["text"])
                if not text:
                    continue
                passages.append(
                    {
                        "kind": "summary",
                        "seq_index": seq,
                        "start_ms": None,
                        "end_ms": None,
                        "title": title,
                        "speaker": "",
                        "text": text,
                        "source_transcript_hash": transcript_hash,
                    }
                )
                seq += 1

    return passages


def _try_noop_sync_fast_path(
    conn: sqlite3.Connection,
    recordings_dir: Path,
) -> Optional[Dict[str, Any]]:
    """Return cached sync stats in O(1) when recordings_dir & meetings.json are unchanged."""
    meta_rows = conn.execute(
        """
        SELECT key, value FROM index_meta
        WHERE key IN (
            'sync_fingerprint',
            'sync_extra_dirs',
            'total_meetings',
            'total_passages',
            'last_synced_at'
        )
        """
    ).fetchall()
    meta = {row["key"]: row["value"] for row in meta_rows}
    stored_fp = meta.get("sync_fingerprint")
    if not stored_fp:
        return None
    total_meetings_raw = meta.get("total_meetings")
    total_passages_raw = meta.get("total_passages")
    if total_meetings_raw is None or total_passages_raw is None:
        return None

    extra_dirs_raw = meta.get("sync_extra_dirs") or ""
    extra_dirs = [d for d in extra_dirs_raw.split("\n") if d] if extra_dirs_raw else ()
    current_fp, is_racy = _compute_sync_fingerprint(recordings_dir, extra_dirs)
    if is_racy or not current_fp or current_fp != stored_fp:
        return None

    return {
        "schemaVersion": INDEX_SCHEMA_VERSION,
        "syncedMeetings": 0,
        "removedMeetings": 0,
        "totalMeetings": int(total_meetings_raw),
        "totalPassages": int(total_passages_raw),
        "lastSyncedAt": meta.get("last_synced_at") or _utc_now_iso(),
    }


def _sync_connection(
    conn: sqlite3.Connection,
    recordings_dir: Path,
    *,
    fresh_build: bool = False,
) -> Dict[str, Any]:
    if not fresh_build:
        fast_stats = _try_noop_sync_fast_path(conn, recordings_dir)
        if fast_stats is not None:
            return fast_stats

    known_extra_dirs: List[str] = []
    if not fresh_build:
        extra_row = conn.execute(
            "SELECT value FROM index_meta WHERE key = 'sync_extra_dirs'"
        ).fetchone()
        if extra_row and extra_row["value"]:
            known_extra_dirs = [d for d in str(extra_row["value"]).split("\n") if d]

    # Capture pre-snapshot metadata + authoritative file stat identity BEFORE
    # reading list_meetings() so any concurrent mutation/delete during or
    # immediately after list_meetings() is guaranteed to fail pre==post and
    # refuse publishing a reusable sync fingerprint (H3).
    pre_fp, pre_racy = _compute_sync_fingerprint(recordings_dir, known_extra_dirs)
    MeetingManager = _get_meeting_manager_cls()
    manager = MeetingManager(recordings_dir=str(recordings_dir))
    meetings = manager.list_meetings()
    scan_ctx = _RecordingsScanContext(recordings_dir)
    now_ns = time.time_ns()

    if fresh_build:
        existing_rows: Dict[str, Dict[str, Any]] = {}
        existing_file_stats: Dict[str, Tuple[str, str, str]] = {}
    else:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS meeting_file_stats (
                meeting_id TEXT PRIMARY KEY,
                transcript_sig TEXT NOT NULL,
                captions_sig TEXT NOT NULL,
                summary_sig TEXT NOT NULL
            )
            """
        )
        existing_rows = {
            row["meeting_id"]: dict(row)
            for row in conn.execute(
                "SELECT meeting_id, transcript_hash, summary_hash, captions_hash, title_hash, tag, speaker_names_hash FROM indexed_meetings"
            ).fetchall()
        }
        existing_file_stats = {
            row["meeting_id"]: (row["transcript_sig"], row["captions_sig"], row["summary_sig"])
            for row in conn.execute(
                "SELECT meeting_id, transcript_sig, captions_sig, summary_sig FROM meeting_file_stats"
            ).fetchall()
        }

    snapshots: List[Dict[str, Any]] = []
    live_ids = set()
    for meeting in meetings:
        hdr = _extract_meeting_header(meeting)
        if hdr is None:
            continue
        mid = hdr["meeting_id"]
        if mid in live_ids:
            continue
        live_ids.add(mid)

        prev = existing_rows.get(mid)
        prev_sigs = existing_file_stats.get(mid)
        if (
            prev is not None
            and prev_sigs is not None
            and prev["title_hash"] == hdr["title_hash"]
            and prev["tag"] == hdr["tag"]
            and prev["speaker_names_hash"] == hdr["speaker_names_hash"]
        ):
            fast_sigs = _stat_meeting_files_fast(manager, meeting, scan_ctx, now_ns)
            if fast_sigs is not None and fast_sigs == prev_sigs:
                continue

        snap = _extract_meeting_snapshot(
            manager, meeting, scan_ctx=scan_ctx, header=hdr, now_ns=now_ns
        )
        if snap is not None:
            snapshots.append(snap)

    removed_ids = [mid for mid in existing_rows if mid not in live_ids]
    added_or_updated = 0
    now_iso = _utc_now_iso()

    any_read_error = any(bool(snap.get("had_read_error")) for snap in snapshots)
    any_racy_stat = any(bool(snap.get("has_racy_stat")) for snap in snapshots)

    extra_dirs_sorted = sorted(scan_ctx.extra_dirs)
    post_fp, post_racy = _compute_sync_fingerprint(recordings_dir, extra_dirs_sorted)
    extra_dirs_covered = set(extra_dirs_sorted).issubset(set(known_extra_dirs))
    if (
        not pre_racy
        and not post_racy
        and not any_read_error
        and not any_racy_stat
        and bool(pre_fp)
        and bool(post_fp)
        and extra_dirs_covered
        and pre_fp == post_fp
    ):
        stable_fp = post_fp
    else:
        stable_fp = ""

    if fresh_build:
        meeting_rows = []
        file_stat_rows = []
        passage_rows = []
        for snap in snapshots:
            mid = snap["meeting_id"]
            meeting_rows.append(
                (
                    mid,
                    snap["title"],
                    snap["date_iso"],
                    snap["duration_sec"],
                    snap["language"],
                    snap["tag"],
                    snap["speaker_names_hash"],
                    snap["transcript_hash"],
                    snap["summary_hash"],
                    snap["captions_hash"],
                    snap["title_hash"],
                    now_iso,
                )
            )
            if not snap.get("had_read_error") and not snap.get("has_racy_stat"):
                file_stat_rows.append(
                    (mid, snap["transcript_sig"], snap["captions_sig"], snap["summary_sig"])
                )
            for p in _build_passages_for_snapshot(snap):
                passage_rows.append(
                    (
                        mid,
                        p["kind"],
                        p["seq_index"],
                        p["start_ms"],
                        p["end_ms"],
                        p["title"],
                        p["speaker"],
                        p["text"],
                        p["source_transcript_hash"],
                    )
                )
            added_or_updated += 1

        total_meetings = len(meeting_rows)
        total_passages = len(passage_rows)

        with conn:
            if meeting_rows:
                conn.executemany(
                    """
                    INSERT INTO indexed_meetings (
                        meeting_id, title, date_iso, duration_sec, language,
                        tag, speaker_names_hash,
                        transcript_hash, summary_hash, captions_hash, title_hash, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    meeting_rows,
                )
            if file_stat_rows:
                conn.executemany(
                    """
                    INSERT INTO meeting_file_stats (
                        meeting_id, transcript_sig, captions_sig, summary_sig
                    ) VALUES (?, ?, ?, ?)
                    """,
                    file_stat_rows,
                )
            if passage_rows:
                conn.executemany(
                    """
                    INSERT INTO passages (
                        meeting_id, kind, seq_index, start_ms, end_ms,
                        title, speaker, text, source_transcript_hash
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    passage_rows,
                )
            conn.executemany(
                "INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)",
                [
                    ("last_synced_at", now_iso),
                    ("sync_fingerprint", stable_fp),
                    ("sync_extra_dirs", "\n".join(extra_dirs_sorted)),
                    ("total_meetings", str(total_meetings)),
                    ("total_passages", str(total_passages)),
                ],
            )
    else:
        stat_refresh_rows: List[Tuple[str, str, str, str]] = []
        stat_clear_ids: List[Tuple[str]] = []
        with conn:
            for mid in removed_ids:
                conn.execute("DELETE FROM passages WHERE meeting_id = ?", (mid,))
                conn.execute("DELETE FROM indexed_meetings WHERE meeting_id = ?", (mid,))
                conn.execute("DELETE FROM meeting_file_stats WHERE meeting_id = ?", (mid,))

            for snap in snapshots:
                mid = snap["meeting_id"]
                can_cache_stats = not snap.get("had_read_error") and not snap.get("has_racy_stat")
                prev = existing_rows.get(mid)
                if (
                    prev
                    and prev["title_hash"] == snap["title_hash"]
                    and prev["transcript_hash"] == snap["transcript_hash"]
                    and prev["captions_hash"] == snap["captions_hash"]
                    and prev["summary_hash"] == snap["summary_hash"]
                    and prev["tag"] == snap["tag"]
                    and prev["speaker_names_hash"] == snap["speaker_names_hash"]
                ):
                    if can_cache_stats:
                        stat_refresh_rows.append(
                            (mid, snap["transcript_sig"], snap["captions_sig"], snap["summary_sig"])
                        )
                    else:
                        stat_clear_ids.append((mid,))
                    continue

                passages = _build_passages_for_snapshot(snap)
                conn.execute("DELETE FROM passages WHERE meeting_id = ?", (mid,))
                conn.execute(
                    """
                    INSERT OR REPLACE INTO indexed_meetings (
                        meeting_id, title, date_iso, duration_sec, language,
                        tag, speaker_names_hash,
                        transcript_hash, summary_hash, captions_hash, title_hash, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        mid,
                        snap["title"],
                        snap["date_iso"],
                        snap["duration_sec"],
                        snap["language"],
                        snap["tag"],
                        snap["speaker_names_hash"],
                        snap["transcript_hash"],
                        snap["summary_hash"],
                        snap["captions_hash"],
                        snap["title_hash"],
                        now_iso,
                    ),
                )
                if can_cache_stats:
                    conn.execute(
                        """
                        INSERT OR REPLACE INTO meeting_file_stats (
                            meeting_id, transcript_sig, captions_sig, summary_sig
                        ) VALUES (?, ?, ?, ?)
                        """,
                        (mid, snap["transcript_sig"], snap["captions_sig"], snap["summary_sig"]),
                    )
                else:
                    conn.execute("DELETE FROM meeting_file_stats WHERE meeting_id = ?", (mid,))
                conn.executemany(
                    """
                    INSERT INTO passages (
                        meeting_id, kind, seq_index, start_ms, end_ms,
                        title, speaker, text, source_transcript_hash
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    [
                        (
                            mid,
                            p["kind"],
                            p["seq_index"],
                            p["start_ms"],
                            p["end_ms"],
                            p["title"],
                            p["speaker"],
                            p["text"],
                            p["source_transcript_hash"],
                        )
                        for p in passages
                    ],
                )
                added_or_updated += 1

            if stat_refresh_rows:
                conn.executemany(
                    """
                    INSERT OR REPLACE INTO meeting_file_stats (
                        meeting_id, transcript_sig, captions_sig, summary_sig
                    ) VALUES (?, ?, ?, ?)
                    """,
                    stat_refresh_rows,
                )
            if stat_clear_ids:
                conn.executemany(
                    "DELETE FROM meeting_file_stats WHERE meeting_id = ?",
                    stat_clear_ids,
                )

            total_meetings = int(conn.execute("SELECT COUNT(*) FROM indexed_meetings").fetchone()[0])
            total_passages = int(conn.execute("SELECT COUNT(*) FROM passages").fetchone()[0])
            conn.executemany(
                "INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)",
                [
                    ("last_synced_at", now_iso),
                    ("sync_fingerprint", stable_fp),
                    ("sync_extra_dirs", "\n".join(extra_dirs_sorted)),
                    ("total_meetings", str(total_meetings)),
                    ("total_passages", str(total_passages)),
                ],
            )

    return {
        "schemaVersion": INDEX_SCHEMA_VERSION,
        "syncedMeetings": added_or_updated,
        "removedMeetings": len(removed_ids),
        "totalMeetings": int(total_meetings),
        "totalPassages": int(total_passages),
        "lastSyncedAt": now_iso,
    }


_REBUILD_REPLACE_BACKOFF_S = (0.01, 0.02, 0.05, 0.1, 0.2)
_WINDOWS_SHARING_WINERRORS = frozenset({5, 32, 33})


def _is_sharing_error(error: OSError) -> bool:
    return isinstance(error, PermissionError) or (
        getattr(error, "winerror", None) in _WINDOWS_SHARING_WINERRORS
    )


def _replace_sqlite_with_retry(src: Path, dst: Path) -> None:
    """Replace ``dst`` with ``src``, retrying transient Windows NTFS sharing locks.

    Raises ``HistoryIndexBusyError`` if a handle still blocks the swap after the
    last retry. Other failures, such as denied permissions, are raised unchanged.
    """
    for delay in _REBUILD_REPLACE_BACKOFF_S:
        try:
            os.replace(src, dst)
            return
        except OSError as exc:
            if not _is_sharing_error(exc):
                raise
            time.sleep(delay)
    try:
        os.replace(src, dst)
    except OSError as exc:
        if not _is_sharing_error(exc):
            raise
        _raise_if_held_open(exc, dst, src)
        # Nothing holds the files now, so the handle may have just closed.
        os.replace(src, dst)


def rebuild_history_index(recordings_dir: str | Path, index_path: str | Path) -> Dict[str, Any]:
    """Atomically build a fresh SQLite FTS5 index via cross-process lock + temp file + os.replace."""
    from filelock import FileLock, Timeout as FileLockTimeout

    rec_dir = Path(recordings_dir)
    target = Path(index_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    rebuild_lock = FileLock(str(target.parent / f"{target.name}.rebuild.lock"), timeout=30)

    try:
        rebuild_lock.acquire()
    except FileLockTimeout as exc:
        raise HistoryIndexBusyError("History index rebuild lock is busy") from exc

    try:
        fd, tmp_name = tempfile.mkstemp(
            prefix=f".{target.name}.rebuild.",
            suffix=".sqlite.tmp",
            dir=str(target.parent),
        )
        os.close(fd)
        tmp_path = Path(tmp_name)

        try:
            conn = _connect_sqlite(tmp_path, fast_build=True)
            try:
                _create_schema(conn, defer_fts_triggers=True)
                stats = _sync_connection(conn, rec_dir, fresh_build=True)
                with conn:
                    conn.execute("INSERT INTO passages_fts(passages_fts) VALUES('rebuild');")
                _create_indexes_and_triggers(conn)
                conn.execute("PRAGMA foreign_keys = ON;")
                conn.execute("PRAGMA synchronous = NORMAL;")
                conn.execute("PRAGMA journal_mode = DELETE;")
            finally:
                conn.close()

            _remove_sqlite_sidecars(tmp_path)
            _fsync_file(tmp_path)
            if target.exists():
                # Refuse replacement while another connection owns the WAL.  A
                # successful mode switch checkpoints it before any sidecar removal.
                try:
                    existing = sqlite3.connect(str(target), timeout=5.0)
                    try:
                        existing.execute("PRAGMA busy_timeout = 5000")
                        checkpoint = existing.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
                        if checkpoint and checkpoint[0]:
                            raise HistoryIndexBusyError("History index WAL is busy")
                        mode = existing.execute("PRAGMA journal_mode = DELETE").fetchone()
                        if not mode or mode[0].lower() != "delete":
                            raise HistoryIndexBusyError("History index WAL could not be closed")
                    finally:
                        # Closed before the handle check below, which would
                        # otherwise find this connection.
                        existing.close()
                except sqlite3.DatabaseError as error:
                    _raise_if_busy(error)
                    if getattr(error, "sqlite_errorcode", 0) & 0xff not in (sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB):
                        _raise_if_held_open(
                            error, target, *(Path(f"{target}{suffix}") for suffix in ("-wal", "-shm", "-journal"))
                        )
                        raise
                    # Corrupt databases cannot be checkpointed.
            _remove_sqlite_sidecars(target)
            _replace_sqlite_with_retry(tmp_path, target)
            _fsync_directory_best_effort(target.parent)
        finally:
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
            _remove_sqlite_sidecars(tmp_path)
    finally:
        rebuild_lock.release()

    return {
        **stats,
        "indexPath": str(target),
        "rebuilt": True,
    }


def _ensure_synced_connection(
    recordings_dir: Path,
    index_path: Path,
    *,
    perform_sync: bool = True,
) -> Tuple[sqlite3.Connection, Optional[Dict[str, Any]]]:
    if not index_path.exists():
        stats = rebuild_history_index(recordings_dir, index_path)
        conn = _connect_sqlite(index_path)
        return conn, stats

    conn = None
    try:
        conn = _connect_sqlite(index_path)
        if not _schema_is_valid(conn):
            conn.close()
            stats = rebuild_history_index(recordings_dir, index_path)
            return _connect_sqlite(index_path), stats
        if perform_sync:
            stats = _sync_connection(conn, recordings_dir)
            stats["indexPath"] = str(index_path)
            stats["rebuilt"] = False
            return conn, stats
        return conn, None
    except sqlite3.DatabaseError as error:
        if conn is not None:
            conn.close()
        _raise_if_busy(error)
        stats = rebuild_history_index(recordings_dir, index_path)
        return _connect_sqlite(index_path), stats


def sync_history_index(recordings_dir: str | Path, index_path: str | Path) -> Dict[str, Any]:
    """Incrementally sync the SQLite FTS5 index against live meeting history."""
    rec_dir = Path(recordings_dir)
    target = Path(index_path)
    conn, stats = _ensure_synced_connection(rec_dir, target, perform_sync=True)
    conn.close()
    return stats or {"indexPath": str(target), "rebuilt": False}


def _safe_file_size(path: Path) -> int:
    try:
        return int(path.stat().st_size)
    except OSError:
        return 0


def get_history_index_status(recordings_dir: str | Path, index_path: str | Path) -> Dict[str, Any]:
    """Inspect current SQLite FTS5 index counts and metadata without forcing rebuild."""
    target = Path(index_path)
    db_size_bytes = _safe_file_size(target) if target.exists() else 0
    if not target.exists():
        return {
            "indexPath": str(target),
            "exists": False,
            "valid": False,
            "schemaVersion": INDEX_SCHEMA_VERSION,
            "totalMeetings": 0,
            "totalPassages": 0,
            "dbSizeBytes": 0,
            "lastSyncedAt": None,
        }
    try:
        conn = _connect_sqlite(target)
        try:
            valid = _schema_is_valid(conn)
            if not valid:
                return {
                    "indexPath": str(target),
                    "exists": True,
                    "valid": False,
                    "schemaVersion": INDEX_SCHEMA_VERSION,
                    "totalMeetings": 0,
                    "totalPassages": 0,
                    "dbSizeBytes": db_size_bytes,
                    "lastSyncedAt": None,
                }
            total_meetings = conn.execute("SELECT COUNT(*) FROM indexed_meetings").fetchone()[0]
            total_passages = conn.execute("SELECT COUNT(*) FROM passages").fetchone()[0]
            synced_row = conn.execute(
                "SELECT value FROM index_meta WHERE key = 'last_synced_at'"
            ).fetchone()
            return {
                "indexPath": str(target),
                "exists": True,
                "valid": True,
                "schemaVersion": INDEX_SCHEMA_VERSION,
                "totalMeetings": int(total_meetings),
                "totalPassages": int(total_passages),
                "dbSizeBytes": _safe_file_size(target),
                "lastSyncedAt": synced_row["value"] if synced_row else None,
            }
        finally:
            conn.close()
    except sqlite3.DatabaseError:
        return {
            "indexPath": str(target),
            "exists": True,
            "valid": False,
            "schemaVersion": INDEX_SCHEMA_VERSION,
            "totalMeetings": 0,
            "totalPassages": 0,
            "dbSizeBytes": db_size_bytes,
            "lastSyncedAt": None,
        }


def build_scope_sql_filters(
    *,
    meeting_ids: Optional[Sequence[str]] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    tags: Optional[Sequence[str]] = None,
) -> Tuple[List[str], List[Any]]:
    clauses: List[str] = []
    params: List[Any] = []

    if meeting_ids is not None:
        cleaned_ids = [str(mid).strip() for mid in meeting_ids if str(mid or "").strip()]
        if not cleaned_ids:
            clauses.append("1 = 0")
        else:
            placeholders = ", ".join("?" for _ in cleaned_ids)
            clauses.append(f"p.meeting_id IN ({placeholders})")
            params.extend(cleaned_ids)

    if tags is not None:
        if not isinstance(tags, (list, tuple)):
            raise ValueError("Invalid recording tags in scope filter.")
        meeting_norm = _get_meeting_norm()
        cleaned_tags: List[str] = []
        seen_tags = set()
        for raw_tag in tags:
            if not isinstance(raw_tag, str) or not raw_tag.strip():
                raise ValueError("Invalid recording tag in scope filter.")
            normalized_tag = meeting_norm.normalize_recording_tag(raw_tag, strict=True)
            if normalized_tag and normalized_tag not in seen_tags:
                seen_tags.add(normalized_tag)
                cleaned_tags.append(normalized_tag)
        if cleaned_tags:
            placeholders = ", ".join("?" for _ in cleaned_tags)
            clauses.append(f"m.tag IN ({placeholders})")
            params.extend(cleaned_tags)

    clean_from = str(date_from or "").strip()
    if clean_from:
        if _ISO_DAY_RE.fullmatch(clean_from):
            clauses.append("substr(m.date_iso, 1, 10) >= ?")
        else:
            clauses.append("m.date_iso >= ?")
        params.append(clean_from)

    clean_to = str(date_to or "").strip()
    if clean_to:
        if _ISO_DAY_RE.fullmatch(clean_to):
            clauses.append("substr(m.date_iso, 1, 10) <= ?")
        else:
            clauses.append("m.date_iso <= ?")
        params.append(clean_to)

    return clauses, params


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _format_passage_hit(
    row: sqlite3.Row,
    tokens: Sequence[str],
) -> Dict[str, Any]:
    kind = row["kind"]
    title = row["meeting_title"]
    text = row["text"] or ""
    speaker = row["speaker"] or ""
    raw_text_snippet = row["text_snippet"] if "text_snippet" in row.keys() else ""
    raw_speaker_snippet = row["speaker_snippet"] if "speaker_snippet" in row.keys() else ""
    raw_title_snippet = row["title_snippet"] if "title_snippet" in row.keys() else ""

    has_body_match = (
        SNIPPET_START in str(raw_text_snippet or "")
        or SNIPPET_START in str(raw_speaker_snippet or "")
    )
    has_title_match = SNIPPET_START in str(raw_title_snippet or "")

    if kind == "title":
        parts = (
            snippet_text_to_parts(raw_title_snippet)
            if has_title_match
            else _build_window_snippet_parts(title, tokens, max_chars=120)
        )
    elif SNIPPET_START in str(raw_text_snippet or ""):
        parts = snippet_text_to_parts(raw_text_snippet)
    elif has_body_match:
        parts = _build_window_snippet_parts(text or speaker, tokens, max_chars=180)
    else:
        parts = _build_window_snippet_parts(text or title, tokens, max_chars=180)

    if kind != "title" and speaker and SNIPPET_START in str(raw_speaker_snippet or ""):
        parts = [*snippet_text_to_parts(raw_speaker_snippet), {"text": ": ", "match": False}, *parts]

    body_token_match = kind != "title" and any(
        tok.casefold() in text.casefold() or tok.casefold() in speaker.casefold()
        for tok in tokens
        if tok
    )

    start_ms = row["start_ms"]
    end_ms = row["end_ms"]
    return {
        "passageId": int(row["passage_id"]),
        "kind": kind,
        "seqIndex": int(row["seq_index"]),
        "startMs": int(start_ms) if start_ms is not None else None,
        "endMs": int(end_ms) if end_ms is not None else None,
        "startSec": round(start_ms / 1000.0, 3) if start_ms is not None else None,
        "endSec": round(end_ms / 1000.0, 3) if end_ms is not None else None,
        "speaker": speaker,
        "text": text,
        "excerpt": _parts_to_excerpt(parts),
        "snippetParts": parts,
        "rank": float(row["rank_score"]),
        "matchedBody": bool(has_body_match or body_token_match),
        "sourceTranscriptHash": str(row["source_transcript_hash"] or ""),
    }


def _query_passages(
    conn: sqlite3.Connection,
    *,
    raw_query: str,
    meeting_ids: Optional[Sequence[str]],
    date_from: Optional[str],
    date_to: Optional[str],
    tags: Optional[Sequence[str]] = None,
    limit_rows: int,
    max_matches_per_meeting: int = 3,
    qa_stopwords: Optional[AbstractSet[str]] = None,
) -> Tuple[List[sqlite3.Row], List[str]]:
    scope_clauses, scope_params = build_scope_sql_filters(
        meeting_ids=meeting_ids,
        date_from=date_from,
        date_to=date_to,
        tags=tags,
    )
    per_meeting_cap = max(1, int(max_matches_per_meeting))
    # Q&A routes by recording first, using body/speaker matches, summary matches
    # and the density of hits relative to recording length. Ordinary search
    # keeps its passage-first ranking and literal query semantics.
    route_cte = ""
    route_join = ""
    route_order = ""
    body_filter = ""
    if qa_stopwords is not None:
        body_filter = "WHERE body_tier = 0"
        route_cte = """,
            recordings AS (
                SELECT meeting_id,
                       MIN(rank_score) AS best_rank,
                       AVG(rank_score) AS mean_rank,
                       MAX(kind = 'summary') AS summary_match,
                       COUNT(*) * 60.0 / MAX(60.0, COALESCE(MAX(meeting_duration_sec), 0.0)) AS hits_per_minute
                FROM matched
                WHERE body_tier = 0
                GROUP BY meeting_id
            )
        """
        route_join = "JOIN recordings USING (meeting_id)"
        route_order = """best_rank + mean_rank - 0.25 * summary_match
                         - 0.1 * min(hits_per_minute, 10) ASC, meeting_id ASC,"""

    def select_ranked(passage_order: str, result_order: str) -> str:
        return f"""
            ranked AS (
                SELECT *,
                       ROW_NUMBER() OVER (PARTITION BY meeting_id ORDER BY {passage_order}) AS rn
                FROM matched
                {body_filter}
            )
            {route_cte}
            SELECT ranked.*
            FROM ranked
            {route_join}
            WHERE rn <= ?
            ORDER BY {route_order} {result_order}
            LIMIT ?
        """

    match_and, tokens = build_fts5_query(raw_query, mode="and", prefix_last=True)
    if not match_and or not tokens:
        return [], []
    fallback_tokens = [token for token in tokens if token.casefold() not in (qa_stopwords or ())]
    if not fallback_tokens:
        return [], []

    def run_fts(match_expr: str) -> List[sqlite3.Row]:
        where_parts = ["passages_fts MATCH ?", *scope_clauses]
        where_sql = " AND ".join(where_parts)
        materialize = "MATERIALIZED" if qa_stopwords is not None else ""
        sql = f"""
            WITH matched AS {materialize} (
                SELECT
                    p.passage_id,
                    p.meeting_id,
                    p.kind,
                    p.seq_index,
                    p.start_ms,
                    p.end_ms,
                    p.speaker,
                    p.text,
                    p.source_transcript_hash,
                    m.title AS meeting_title,
                    m.date_iso AS meeting_date,
                    m.language AS meeting_language,
                    m.duration_sec AS meeting_duration_sec,
                    m.tag AS meeting_tag,
                    bm25(passages_fts, 4.0, 1.5, 1.0) AS rank_score,
                    snippet(passages_fts, 0, '{SNIPPET_START}', '{SNIPPET_END}', '…', 20) AS title_snippet,
                    snippet(passages_fts, 1, '{SNIPPET_START}', '{SNIPPET_END}', '…', 20) AS speaker_snippet,
                    snippet(passages_fts, 2, '{SNIPPET_START}', '{SNIPPET_END}', '…', 20) AS text_snippet,
                    (CASE
                        WHEN instr(snippet(passages_fts, 2, '{SNIPPET_START}', '{SNIPPET_END}', '…', 20), '{SNIPPET_START}') > 0
                          OR instr(snippet(passages_fts, 1, '{SNIPPET_START}', '{SNIPPET_END}', '…', 20), '{SNIPPET_START}') > 0
                        THEN 0
                        WHEN p.kind = 'title' THEN 1
                        ELSE 2
                    END) AS body_tier,
                    (CASE WHEN p.kind = 'transcript' THEN 0 WHEN p.kind = 'summary' THEN 1 ELSE 2 END) AS kind_tier
                FROM passages_fts
                JOIN passages p ON p.passage_id = passages_fts.rowid
                JOIN indexed_meetings m ON m.meeting_id = p.meeting_id
                WHERE {where_sql}
            ),
            {select_ranked(
                "body_tier, kind_tier, rank_score, seq_index",
                "body_tier, kind_tier, rank_score, meeting_date DESC, seq_index",
            )}
        """
        return conn.execute(sql, [match_expr, *scope_params, per_meeting_cap, limit_rows]).fetchall()

    rows = run_fts(match_and)
    if not rows and len(tokens) > 1:
        match_or, _ = build_fts5_query(" ".join(fallback_tokens), mode="or", prefix_last=True)
        if match_or:
            rows = run_fts(match_or)
            if rows:
                return rows, fallback_tokens

    # CJK queries without word boundaries fall back to parameterized LIKE matching
    # because SQLite's unicode61 tokenizer treats unspaced CJK runs as one token.
    if not rows and any(_contains_cjk(tok) for tok in tokens):
        like_clauses: List[str] = []
        like_params: List[Any] = []
        body_check_clauses: List[str] = []
        body_check_params: List[Any] = []
        for tok in tokens:
            pattern = f"%{_escape_like(tok)}%"
            like_clauses.append(
                "(p.text LIKE ? ESCAPE '\\' OR p.title LIKE ? ESCAPE '\\' OR p.speaker LIKE ? ESCAPE '\\')"
            )
            like_params.extend([pattern, pattern, pattern])
            body_check_clauses.append("(p.text LIKE ? ESCAPE '\\' OR p.speaker LIKE ? ESCAPE '\\')")
            body_check_params.extend([pattern, pattern])
        where_parts = [*like_clauses, *scope_clauses]
        where_sql = " AND ".join(where_parts)
        body_check_sql = " OR ".join(body_check_clauses)
        materialize = "MATERIALIZED" if qa_stopwords is not None else ""
        sql = f"""
            WITH matched AS {materialize} (
                SELECT
                    p.passage_id,
                    p.meeting_id,
                    p.kind,
                    p.seq_index,
                    p.start_ms,
                    p.end_ms,
                    p.speaker,
                    p.text,
                    p.source_transcript_hash,
                    m.title AS meeting_title,
                    m.date_iso AS meeting_date,
                    m.language AS meeting_language,
                    m.duration_sec AS meeting_duration_sec,
                    m.tag AS meeting_tag,
                    (CASE WHEN p.kind = 'transcript' THEN -2.0 WHEN p.kind = 'summary' THEN -1.5 ELSE -1.0 END) AS rank_score,
                    '' AS title_snippet,
                    '' AS speaker_snippet,
                    '' AS text_snippet,
                    (CASE
                        WHEN ({body_check_sql}) THEN 0
                        WHEN p.kind = 'title' THEN 1
                        ELSE 2
                    END) AS body_tier,
                    (CASE WHEN p.kind = 'transcript' THEN 0 WHEN p.kind = 'summary' THEN 1 ELSE 2 END) AS kind_tier
                FROM passages p
                JOIN indexed_meetings m ON m.meeting_id = p.meeting_id
                WHERE {where_sql}
            ),
            {select_ranked(
                "body_tier, kind_tier, seq_index",
                "body_tier, kind_tier, meeting_date DESC, seq_index",
            )}
        """
        rows = conn.execute(
            sql,
            [*body_check_params, *like_params, *scope_params, per_meeting_cap, limit_rows],
        ).fetchall()

    return rows, tokens


def search_history_index(
    recordings_dir: str | Path,
    index_path: str | Path,
    *,
    query: str,
    limit: int = 50,
    max_matches_per_meeting: int = 3,
    meeting_id: Optional[str] = None,
    meeting_ids: Optional[Sequence[str]] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    tags: Optional[Sequence[str]] = None,
    sync: bool = True,
    conn: Optional[sqlite3.Connection] = None,
    qa_stopwords: Optional[AbstractSet[str]] = None,
) -> Dict[str, Any]:
    """Search meeting titles, transcripts, speakers, and summaries via SQLite FTS5."""
    rec_dir = Path(recordings_dir)
    target = Path(index_path)
    raw_query = str(query or "").strip()

    scoped_ids: Optional[List[str]] = None
    if meeting_id is not None:
        scoped_ids = [str(meeting_id).strip()]
    elif meeting_ids is not None:
        scoped_ids = [str(mid).strip() for mid in meeting_ids]

    build_scope_sql_filters(meeting_ids=scoped_ids, date_from=date_from, date_to=date_to, tags=tags)
    tokens = extract_query_tokens(raw_query)
    if not tokens:
        total = 0
        if conn is not None:
            total = int(conn.execute("SELECT COUNT(*) FROM indexed_meetings").fetchone()[0])
        elif sync:
            stats = sync_history_index(rec_dir, target)
            total = int(stats.get("totalMeetings") or 0)
        elif target.exists():
            status = get_history_index_status(rec_dir, target)
            if status.get("valid"):
                total = int(status.get("totalMeetings") or 0)
        return {
            "query": raw_query,
            "totalMeetings": total,
            "matchedMeetingCount": 0,
            "meetings": [],
        }

    def run_search(active_conn: sqlite3.Connection) -> Dict[str, Any]:
        total_meetings = active_conn.execute("SELECT COUNT(*) FROM indexed_meetings").fetchone()[0]
        capped_matches = max(1, int(max_matches_per_meeting))
        row_limit = max(1, int(limit)) * capped_matches
        rows, matched_tokens = _query_passages(
            active_conn,
            raw_query=raw_query,
            meeting_ids=scoped_ids,
            date_from=date_from,
            date_to=date_to,
            tags=tags,
            limit_rows=row_limit,
            max_matches_per_meeting=capped_matches,
            qa_stopwords=qa_stopwords,
        )

        grouped: Dict[str, Dict[str, Any]] = {}
        order: List[str] = []
        for row in rows:
            mid = row["meeting_id"]
            hit = _format_passage_hit(row, matched_tokens)
            entry = grouped.get(mid)
            if entry is None:
                entry = {
                    "meetingId": mid,
                    "title": row["meeting_title"],
                    "date": row["meeting_date"],
                    "language": row["meeting_language"],
                    "durationSeconds": float(row["meeting_duration_sec"] or 0.0),
                    "tag": str(row["meeting_tag"] or ""),
                    "score": hit["rank"],
                    "bestPassage": hit,
                    "matches": [hit],
                }
                grouped[mid] = entry
                order.append(mid)
                continue

            if len(entry["matches"]) < max(1, int(max_matches_per_meeting)):
                if hit["matchedBody"]:
                    entry["matches"].append(hit)
                    if not entry["bestPassage"]["matchedBody"]:
                        entry["bestPassage"] = hit
                elif hit["kind"] == "title" and not any(m["kind"] == "title" for m in entry["matches"]) and not entry["bestPassage"]["matchedBody"]:
                    entry["matches"].append(hit)

        meetings_out = [grouped[mid] for mid in order[: max(1, int(limit))]]
        return {
            "query": raw_query,
            "totalMeetings": int(total_meetings),
            "matchedMeetingCount": len(meetings_out),
            "meetings": meetings_out,
        }

    if conn is not None:
        return run_search(conn)

    owned_conn, _stats = _ensure_synced_connection(rec_dir, target, perform_sync=sync)
    try:
        try:
            return run_search(owned_conn)
        except sqlite3.DatabaseError as error:
            _raise_if_busy(error)
            owned_conn.close()
            rebuild_history_index(rec_dir, target)
            owned_conn = _connect_sqlite(target)
            return run_search(owned_conn)
    finally:
        try:
            owned_conn.close()
        except Exception:
            pass


def list_indexed_meeting_headers(
    conn: sqlite3.Connection,
    *,
    meeting_ids: Optional[Sequence[str]] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    tags: Optional[Sequence[str]] = None,
) -> List[Dict[str, Any]]:
    """Return lightweight metadata headers and distinct speakers for scoped indexed meetings."""
    if meeting_ids is not None:
        cleaned_ids = [str(mid).strip() for mid in meeting_ids if str(mid or "").strip()]
        if not cleaned_ids:
            return []
    clauses, params = build_scope_sql_filters(
        meeting_ids=meeting_ids,
        date_from=date_from,
        date_to=date_to,
        tags=tags,
    )
    m_clauses = [clause.replace("p.meeting_id", "m.meeting_id") for clause in clauses]
    where_sql = f"WHERE {' AND '.join(m_clauses)}" if m_clauses else ""

    rows = conn.execute(
        f"""
        SELECT
            m.meeting_id,
            m.title,
            m.date_iso,
            m.duration_sec,
            m.language,
            m.tag,
            m.transcript_hash,
            (CASE WHEN m.summary_hash != '' THEN 1 ELSE 0 END) AS has_summary
        FROM indexed_meetings m
        {where_sql}
        ORDER BY m.date_iso DESC, m.meeting_id DESC
        """,
        params,
    ).fetchall()
    if not rows:
        return []

    speaker_clauses = [*m_clauses, "p.speaker != ''"]
    speaker_where_sql = f"WHERE {' AND '.join(speaker_clauses)}"
    speaker_rows = conn.execute(
        f"""
        SELECT DISTINCT p.meeting_id, p.speaker
        FROM passages p
        JOIN indexed_meetings m ON m.meeting_id = p.meeting_id
        {speaker_where_sql}
        """,
        params,
    ).fetchall()
    speakers_by_meeting: Dict[str, List[str]] = {}
    for srow in speaker_rows:
        mid = str(srow["meeting_id"])
        spk = str(srow["speaker"] or "").strip()
        if spk:
            speakers_by_meeting.setdefault(mid, []).append(spk)

    return [
        {
            "meetingId": str(row["meeting_id"]),
            "title": str(row["title"] or "Untitled recording"),
            "date": str(row["date_iso"] or ""),
            "durationSeconds": float(row["duration_sec"] or 0.0),
            "language": str(row["language"] or ""),
            "tag": str(row["tag"] or ""),
            "transcriptHash": str(row["transcript_hash"] or ""),
            "hasSummary": bool(row["has_summary"]),
            "speakers": speakers_by_meeting.get(str(row["meeting_id"]), []),
        }
        for row in rows
    ]


def _row_to_passage_record(row: sqlite3.Row) -> Dict[str, Any]:
    start_ms = row["start_ms"]
    end_ms = row["end_ms"]
    text = str(row["text"] or "").strip()
    return {
        "passageId": int(row["passage_id"]),
        "meetingId": str(row["meeting_id"]),
        "meetingTitle": str(row["meeting_title"] or "Untitled recording"),
        "meetingDate": str(row["meeting_date"] or ""),
        "tag": str(row["meeting_tag"] or ""),
        "kind": str(row["kind"] or "transcript"),
        "seqIndex": int(row["seq_index"]),
        "startMs": int(start_ms) if start_ms is not None else None,
        "endMs": int(end_ms) if end_ms is not None else None,
        "startSec": round(start_ms / 1000.0, 3) if start_ms is not None else None,
        "endSec": round(end_ms / 1000.0, 3) if end_ms is not None else None,
        "speaker": str(row["speaker"] or ""),
        "text": text,
        "excerpt": text if len(text) <= 220 else f"{text[:219]}…",
        "sourceTranscriptHash": str(row["source_transcript_hash"] or ""),
    }


def estimate_meeting_transcripts(
    conn: sqlite3.Connection, meeting_ids: Sequence[str]
) -> Dict[str, Tuple[int, int]]:
    """Return (passage count, UTF-8 text bytes) before loading full transcripts."""
    if not meeting_ids:
        return {}
    placeholders = ", ".join("?" for _ in meeting_ids)
    rows = conn.execute(
        f"""
        SELECT meeting_id, COUNT(*) AS passage_count,
               COALESCE(SUM(length(CAST(text AS BLOB))), 0) AS text_bytes
        FROM passages
        WHERE kind = 'transcript' AND meeting_id IN ({placeholders})
        GROUP BY meeting_id
        """,
        list(meeting_ids),
    )
    return {row["meeting_id"]: (row["passage_count"], row["text_bytes"]) for row in rows}


def fetch_meeting_passages(
    conn: sqlite3.Connection,
    meeting_ids: Sequence[str],
    *,
    kinds: Optional[Sequence[str]] = None,
) -> List[Dict[str, Any]]:
    """Fetch passages for specific meeting IDs in deterministic chronological order."""
    clean_ids = [str(mid).strip() for mid in meeting_ids if str(mid or "").strip()]
    if not clean_ids:
        return []
    id_placeholders = ", ".join("?" for _ in clean_ids)
    clauses = [f"p.meeting_id IN ({id_placeholders})"]
    params: List[Any] = list(clean_ids)
    if kinds:
        clean_kinds = [str(k).strip() for k in kinds if str(k or "").strip()]
        if clean_kinds:
            kind_placeholders = ", ".join("?" for _ in clean_kinds)
            clauses.append(f"p.kind IN ({kind_placeholders})")
            params.extend(clean_kinds)
    where_sql = " AND ".join(clauses)
    rows = conn.execute(
        f"""
        SELECT
            p.passage_id,
            p.meeting_id,
            p.kind,
            p.seq_index,
            p.start_ms,
            p.end_ms,
            p.speaker,
            p.text,
            p.source_transcript_hash,
            m.title AS meeting_title,
            m.date_iso AS meeting_date,
            m.tag AS meeting_tag
        FROM passages p
        JOIN indexed_meetings m ON m.meeting_id = p.meeting_id
        WHERE {where_sql}
        ORDER BY p.meeting_id ASC, p.seq_index ASC
        """,
        params,
    ).fetchall()
    return [_row_to_passage_record(row) for row in rows]


def fetch_neighbor_passages(
    conn: sqlite3.Connection,
    meeting_id: str,
    seq_indices: Sequence[int],
) -> List[Dict[str, Any]]:
    """Fetch adjacent transcript passages for k+-1 context expansion."""
    clean_id = str(meeting_id or "").strip()
    clean_seqs = sorted({int(idx) for idx in seq_indices if int(idx) >= 1})
    if not clean_id or not clean_seqs:
        return []
    placeholders = ", ".join("?" for _ in clean_seqs)
    rows = conn.execute(
        f"""
        SELECT
            p.passage_id,
            p.meeting_id,
            p.kind,
            p.seq_index,
            p.start_ms,
            p.end_ms,
            p.speaker,
            p.text,
            p.source_transcript_hash,
            m.title AS meeting_title,
            m.date_iso AS meeting_date,
            m.tag AS meeting_tag
        FROM passages p
        JOIN indexed_meetings m ON m.meeting_id = p.meeting_id
        WHERE p.meeting_id = ?
          AND p.kind = 'transcript'
          AND p.seq_index IN ({placeholders})
        ORDER BY p.seq_index ASC
        """,
        [clean_id, *clean_seqs],
    ).fetchall()
    return [_row_to_passage_record(row) for row in rows]
