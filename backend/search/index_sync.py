"""Fingerprints, file snapshots and incremental sync for the History search index."""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, NamedTuple, Optional, Sequence, Tuple

from common.text_language import detect_text_language

from .index_common import (
    ERASED_AS_OF_KEY,
    INDEX_SCHEMA_VERSION,
    _clean_inline,
    _get_meeting_norm,
    _strip_sentinels,
)
from .passages import (
    _build_markdown_passages,
    _chunk_plain_paragraphs,
    _get_summary_pipeline,
    _group_caption_cues,
    _is_placeholder_transcript,
    _parse_duration_seconds,
)
from .win_files import directory_change_times

INDEX_FINGERPRINT_VERSION = "fp-v3"

_LANGUAGE_CODE_RE = re.compile(r"([a-z]{2,3})(?:[-_][a-z0-9]+)*")

_RACY_MTIME_WINDOW_NS = 25_000_000

# Erasing this many takes a second or two at most.
_FEW_PASSAGES = 2000

_CAPTIONS_MODULE_CACHE = None


def _get_meeting_manager_cls():
    from meeting_manager import MeetingManager
    return MeetingManager


def _get_speaker_names_helpers():
    from meetings.speaker_names import normalize_speaker_names, speaker_names_hash
    return normalize_speaker_names, speaker_names_hash


def _get_captions_module():
    global _CAPTIONS_MODULE_CACHE
    if _CAPTIONS_MODULE_CACHE is None:
        from transcription import captions as transcript_captions
        _CAPTIONS_MODULE_CACHE = transcript_captions
    return _CAPTIONS_MODULE_CACHE


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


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

        # Older versions could summarize the header of a recording in which nobody spoke.
        if snapshot["summary_text"] and _get_summary_pipeline().spoken_markdown(snapshot["transcript_text"]).strip():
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


def _find_spoken_language(snapshot: Dict[str, Any], passages: Sequence[Dict[str, Any]]) -> str:
    """The language of the transcript's words, else the one saved with the recording, else ''."""
    spoken = "\n".join(passage["text"] for passage in passages if passage["kind"] == "transcript")
    saved = _LANGUAGE_CODE_RE.fullmatch(snapshot["language"].casefold())
    saved_code = saved.group(1) if saved else ""
    return detect_text_language(spoken, hint=saved_code) or saved_code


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
        "unreadMeetings": 0,
        "totalMeetings": int(total_meetings_raw),
        "totalPassages": int(total_passages_raw),
        "lastSyncedAt": meta.get("last_synced_at") or _utc_now_iso(),
    }


def _read_known_extra_dirs(conn: sqlite3.Connection) -> List[str]:
    """The folders below the recordings folder that the last sync found files in."""
    known_extra_dirs: List[str] = []
    extra_row = conn.execute(
        "SELECT value FROM index_meta WHERE key = 'sync_extra_dirs'"
    ).fetchone()
    if extra_row and extra_row["value"]:
        known_extra_dirs = [d for d in str(extra_row["value"]).split("\n") if d]
    return known_extra_dirs


def _read_existing_index_rows(
    conn: sqlite3.Connection,
) -> Tuple[Dict[str, Dict[str, Any]], Dict[str, Tuple[str, str, str]]]:
    """What the index holds per recording: the stored hashes, and the stored file signatures."""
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
    return existing_rows, existing_file_stats


def _collect_changed_snapshots(
    manager: Any,
    meetings: Sequence[Dict[str, Any]],
    existing_rows: Dict[str, Dict[str, Any]],
    existing_file_stats: Dict[str, Tuple[str, str, str]],
    scan_ctx: _RecordingsScanContext,
    now_ns: int,
) -> Tuple[List[Dict[str, Any]], set[str]]:
    """Read every recording whose record or files changed. Also returns the ids that still exist."""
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
    return snapshots, live_ids


def _resolve_stable_fingerprint(
    recordings_dir: Path,
    snapshots: Sequence[Dict[str, Any]],
    known_extra_dirs: Sequence[str],
    extra_dirs_sorted: Sequence[str],
    pre_fp: Optional[str],
    pre_racy: bool,
) -> str:
    """Fingerprint again after the reads. Empty unless nothing moved and every file was trusted."""
    any_read_error = any(bool(snap.get("had_read_error")) for snap in snapshots)
    any_racy_stat = any(bool(snap.get("has_racy_stat")) for snap in snapshots)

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
    return stable_fp


def _write_fresh_index(
    conn: sqlite3.Connection,
    snapshots: Sequence[Dict[str, Any]],
    *,
    now_iso: str,
    stable_fp: str,
    extra_dirs_sorted: Sequence[str],
) -> Tuple[int, int, int]:
    """Fill an empty index in one transaction. Returns the written, total and passage counts."""
    added_or_updated = 0
    meeting_rows = []
    file_stat_rows = []
    passage_rows = []
    for snap in snapshots:
        mid = snap["meeting_id"]
        passages = _build_passages_for_snapshot(snap)
        meeting_rows.append(
            (
                mid,
                snap["title"],
                snap["date_iso"],
                snap["duration_sec"],
                snap["language"],
                _find_spoken_language(snap, passages),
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
        for p in passages:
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
                    meeting_id, title, date_iso, duration_sec, language, spoken_language,
                    tag, speaker_names_hash,
                    transcript_hash, summary_hash, captions_hash, title_hash, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                (ERASED_AS_OF_KEY, now_iso),
                ("last_synced_at", now_iso),
                ("sync_fingerprint", stable_fp),
                ("sync_extra_dirs", "\n".join(extra_dirs_sorted)),
                ("total_meetings", str(total_meetings)),
                ("total_passages", str(total_passages)),
            ],
        )
    return added_or_updated, total_meetings, total_passages


def _write_incremental_index(
    conn: sqlite3.Connection,
    snapshots: Sequence[Dict[str, Any]],
    removed_ids: Sequence[str],
    existing_rows: Dict[str, Dict[str, Any]],
    *,
    now_iso: str,
    stable_fp: str,
    extra_dirs_sorted: Sequence[str],
) -> Tuple[int, int, int]:
    """Bring the index up to date in one transaction. Returns the written, total and passage counts."""
    added_or_updated = 0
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
                    meeting_id, title, date_iso, duration_sec, language, spoken_language,
                    tag, speaker_names_hash,
                    transcript_hash, summary_hash, captions_hash, title_hash, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    mid,
                    snap["title"],
                    snap["date_iso"],
                    snap["duration_sec"],
                    snap["language"],
                    _find_spoken_language(snap, passages),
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
        # Only an index that had the mark keeps it: this sync does not erase what an older version left.
        conn.execute(
            """
            UPDATE index_meta SET value = ?
            WHERE key = ? AND value = (SELECT value FROM index_meta WHERE key = 'last_synced_at')
            """,
            (now_iso, ERASED_AS_OF_KEY),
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
    return added_or_updated, total_meetings, total_passages


def _is_slower_than_a_build(conn: sqlite3.Connection, removed_ids: Sequence[str]) -> bool:
    """Whether to build the index again rather than erase these. One erased passage costs as much as some 25 built ones."""
    count = "SELECT COUNT(*) FROM passages"
    removed = sum(conn.execute(f"{count} WHERE meeting_id = ?", (mid,)).fetchone()[0] for mid in removed_ids)
    return removed > _FEW_PASSAGES and removed * 20 > conn.execute(count).fetchone()[0]


def _sync_connection(
    conn: sqlite3.Connection,
    recordings_dir: Path,
    *,
    fresh_build: bool = False,
    may_ask_for_a_build: bool = False,
) -> Optional[Dict[str, Any]]:
    """Bring the index up to date. None, with nothing written, when a new build is the faster way."""
    if not fresh_build:
        fast_stats = _try_noop_sync_fast_path(conn, recordings_dir)
        if fast_stats is not None:
            return fast_stats

    known_extra_dirs: List[str] = []
    if not fresh_build:
        known_extra_dirs = _read_known_extra_dirs(conn)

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
        existing_rows, existing_file_stats = _read_existing_index_rows(conn)

    snapshots, live_ids = _collect_changed_snapshots(
        manager, meetings, existing_rows, existing_file_stats, scan_ctx, now_ns
    )

    removed_ids = [mid for mid in existing_rows if mid not in live_ids]
    if may_ask_for_a_build and _is_slower_than_a_build(conn, removed_ids):
        return None
    now_iso = _utc_now_iso()

    extra_dirs_sorted = sorted(scan_ctx.extra_dirs)
    stable_fp = _resolve_stable_fingerprint(
        recordings_dir, snapshots, known_extra_dirs, extra_dirs_sorted, pre_fp, pre_racy
    )

    if fresh_build:
        added_or_updated, total_meetings, total_passages = _write_fresh_index(
            conn, snapshots, now_iso=now_iso, stable_fp=stable_fp, extra_dirs_sorted=extra_dirs_sorted
        )
    else:
        added_or_updated, total_meetings, total_passages = _write_incremental_index(
            conn, snapshots, removed_ids, existing_rows,
            now_iso=now_iso, stable_fp=stable_fp, extra_dirs_sorted=extra_dirs_sorted,
        )

    return {
        "schemaVersion": INDEX_SCHEMA_VERSION,
        "syncedMeetings": added_or_updated,
        "removedMeetings": len(removed_ids),
        # Recordings with a file that could not be read this time: the next sync has to try them again.
        "unreadMeetings": sum(bool(snap.get("had_read_error")) for snap in snapshots),
        "totalMeetings": int(total_meetings),
        "totalPassages": int(total_passages),
        "lastSyncedAt": now_iso,
    }
