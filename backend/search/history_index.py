"""Disposable SQLite FTS5 full-text index over local AvaNevis meeting history.

``meetings.json``, committed ``.md`` transcripts, ``{stem}.captions.json``
sidecars, and summary sidecars inside ``recordings_dir`` remain the sole source
of truth. This index lives in ``userData/search/history-index.sqlite`` and is
atomically rebuilt whenever missing, stale in schema, or corrupted.
"""

from __future__ import annotations

import os
import re
import shutil
import sqlite3
import sys
import tempfile
import time
from pathlib import Path
from typing import AbstractSet, Any, Dict, Iterable, List, Optional, Sequence, Tuple

from .index_common import ERASED_AS_OF_KEY, INDEX_SCHEMA_VERSION
from .index_query import (  # noqa: F401 - some names are only imported from here by callers
    _format_passage_hit,
    _query_passages,
    build_fts5_query,
    build_scope_sql_filters,
    extract_query_tokens,
    list_indexed_meeting_headers,
)
from .index_sync import _sync_connection
from .passages import (  # noqa: F401 - only imported from here by callers
    _is_placeholder_transcript,
    _parse_duration_seconds,
    snippet_text_to_parts,
)
from .win_files import is_held_open

TOKENIZER_SPEC = "porter unicode61 remove_diacritics 2"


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


def _connect_sqlite(db_path: Path, *, fast_build: bool = False) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=5.0)
    try:
        conn.row_factory = sqlite3.Row
        # Text of a deleted recording is overwritten. Not every build of SQLite does that by itself. A build of
        # the index needs it too: when it splits a page, a copy of the text stays behind in the old one.
        conn.execute("PRAGMA secure_delete = ON;")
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
            spoken_language TEXT NOT NULL,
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
    # The word lists forget a deleted word too. The index keeps this setting, so v0.5.4 follows it as well.
    # SQLite before 3.42 cannot do it; every package since v0.5.4 brings 3.55.
    conn.execute("INSERT INTO passages_fts(passages_fts, rank) VALUES('secure-delete', 1)")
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


def _holds_no_deleted_text(conn: sqlite3.Connection) -> bool:
    """False for an index that an older version made or wrote to since: deleted words can still be in the file."""
    meta = dict(conn.execute(
        "SELECT key, value FROM index_meta WHERE key IN (?, 'last_synced_at')", (ERASED_AS_OF_KEY,)
    ).fetchall())
    return ERASED_AS_OF_KEY in meta and meta[ERASED_AS_OF_KEY] == meta.get("last_synced_at")


def _remove_sqlite_sidecars(db_path: Path) -> None:
    for suffix in ("-wal", "-shm", "-journal"):
        sidecar = Path(f"{db_path}{suffix}")
        try:
            sidecar.unlink(missing_ok=True)
        except OSError:
            pass


def _find_stopped_builds(target: Path) -> List[Path]:
    try:
        names = os.listdir(target.parent)
    except OSError:
        return []
    pattern = re.compile(rf"\.{re.escape(target.name)}\.rebuild\..+\.sqlite\.tmp(?:-wal|-shm|-journal)?")
    return [path for name in names if pattern.fullmatch(name) and (path := target.parent / name).is_file()]


def _remove_stopped_builds(target: Path) -> None:
    """Remove the temporary files of builds that were stopped. The caller holds the rebuild lock."""
    for path in _find_stopped_builds(target):
        try:
            path.unlink()
        except OSError:
            pass


def _remove_stopped_builds_if_idle(target: Path) -> None:
    """They hold whole transcripts, also of recordings that were deleted since."""
    if not _find_stopped_builds(target):
        return
    from filelock import FileLock, Timeout as FileLockTimeout

    try:
        with FileLock(str(target.parent / f"{target.name}.rebuild.lock"), timeout=0):
            _remove_stopped_builds(target)
    except (FileLockTimeout, OSError):
        pass  # A build runs, or the folder cannot be written. The next sync looks again.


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
        _remove_stopped_builds(target)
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


def _rebuild_to_erase(recordings_dir: Path, index_path: Path) -> Optional[Dict[str, Any]]:
    """Build an index that works again, so that no deleted text stays in its file. None when that fails.

    The old index still answers, so a failure is no reason to stop a search. The next sync tries again.
    """
    try:
        # A recording may be running: do not fill the disk for this.
        if shutil.disk_usage(index_path.parent).free < 2 * _safe_file_size(index_path):
            raise OSError("not enough free disk space")
        return rebuild_history_index(recordings_dir, index_path)
    except (OSError, sqlite3.DatabaseError) as error:
        print(f"Warning: The history index was not built again to erase deleted text: {error}", file=sys.stderr)
        return None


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
            _remove_stopped_builds_if_idle(index_path)
            stats = None
            if _holds_no_deleted_text(conn):
                stats = _sync_connection(conn, recordings_dir, may_ask_for_a_build=True)
            if stats is None:
                conn.close()
                rebuilt = _rebuild_to_erase(recordings_dir, index_path)
                conn = _connect_sqlite(index_path)
                if rebuilt is not None:
                    return conn, rebuilt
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
    include_text: bool = True,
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
        stats: Optional[Dict[str, Any]] = None
        if conn is not None:
            total = int(conn.execute("SELECT COUNT(*) FROM indexed_meetings").fetchone()[0])
        elif sync:
            stats = sync_history_index(rec_dir, target)
            total = int(stats.get("totalMeetings") or 0)
        elif target.exists():
            status = get_history_index_status(rec_dir, target)
            if status.get("valid"):
                total = int(status.get("totalMeetings") or 0)
        result = {
            "query": raw_query,
            "totalMeetings": total,
            "matchedMeetingCount": 0,
            "meetings": [],
        }
        return {**result, "unreadMeetings": stats["unreadMeetings"]} if stats else result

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
            hit = _format_passage_hit(row, matched_tokens, include_text=include_text)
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

    owned_conn, stats = _ensure_synced_connection(rec_dir, target, perform_sync=sync)
    try:
        try:
            result = run_search(owned_conn)
        except sqlite3.DatabaseError as error:
            _raise_if_busy(error)
            owned_conn.close()
            stats = rebuild_history_index(rec_dir, target)
            owned_conn = _connect_sqlite(target)
            result = run_search(owned_conn)
        return {**result, "unreadMeetings": stats["unreadMeetings"]} if stats else result
    finally:
        try:
            owned_conn.close()
        except Exception:
            pass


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
