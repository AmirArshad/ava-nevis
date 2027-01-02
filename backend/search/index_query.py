"""FTS5 query text, scope filters and passage queries for the History search index."""

from __future__ import annotations

import re
import sqlite3
import unicodedata
from typing import AbstractSet, Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

from .index_common import SNIPPET_END, SNIPPET_START, _get_meeting_norm, _strip_sentinels
from .passages import _build_window_snippet_parts, _parts_to_excerpt, snippet_text_to_parts

# The second line is the CJK and full-width punctuation, the third dashes, curly double quotes and the ellipsis.
_TOKEN_SPLIT_RE = re.compile(
    r'[^\s"*^():\[\]{}<>,.!?;:/\\|`~+=@#$%&'
    r'\u3001-\u3003\u3008-\u3011\u3014-\u301f\u30fb\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65'
    r'\u2010-\u2015\u201c-\u201f\u2026-]+'
)
# Thai, Lao, Burmese, Khmer, Chinese, Japanese and Korean: a word can stand inside a longer run of
# letters, so the unicode61 tokenizer of the index does not see it as a word.
_UNSPACED_CHAR_RE = re.compile(
    r"[\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff\u3005-\u3007\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf"
    r"\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff66-\uff9f\U00020000-\U0003ffff]"
)
# Vowel signs, which most writers leave out, and the two spellings of ye and of ke in Arabic script.
_ARABIC_VOWEL_SIGNS_RE = re.compile("[\u064b-\u0652]")
_ARABIC_LETTER_FORMS = ("\u064a\u06cc", "\u0643\u06a9")
_ISO_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _has_unspaced_script(text: str) -> bool:
    return bool(_UNSPACED_CHAR_RE.search(str(text or "")))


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
        token = _strip_sentinels(match.group(0)).strip("'_-\u2018\u2019")
        if not token or not _has_searchable_char(token):
            continue
        key = token.casefold()
        if key in seen:
            continue
        seen.add(key)
        tokens.append(token)
    return tokens


def _spelling_forms(token: str) -> List[str]:
    """The word as it was typed, and the other common spellings of a word in Arabic script: nine at most.

    The vowel signs stay in one half of them: text with signs is found only by a word with the same signs.
    """
    forms = [token, _ARABIC_VOWEL_SIGNS_RE.sub("", token)]
    for letters in _ARABIC_LETTER_FORMS:
        if any(letter in token for letter in letters):
            forms = [re.sub(f"[{letters}]", letter, form) for form in forms for letter in letters]
    return list(dict.fromkeys([token, *forms]))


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
        star = "*" if (
            prefix_last
            and index == last_index
            and len(safe) >= 2
            and not _has_unspaced_script(safe)
        ) else ""
        forms = [f'"{form}"{star}' for form in _spelling_forms(safe)]
        quoted.append(forms[0] if len(forms) == 1 else f"({' OR '.join(forms)})")

    if not quoted:
        return "", []

    joiner = " OR " if mode == "or" else " AND "
    return joiner.join(quoted), tokens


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


def _word_condition(token: str, columns: Sequence[str], *, prefix: bool) -> Tuple[str, List[str]]:
    """SQL that is true for a passage with this word: by its letters, or through the index."""
    if _has_unspaced_script(token):
        pattern = f"%{_escape_like(token)}%"
        return (
            f"({' OR '.join(f"p.{column} LIKE ? ESCAPE '\\'" for column in columns)})",
            [pattern] * len(columns),
        )
    match_expr, _ = build_fts5_query(token, prefix_last=prefix)
    return (
        # In brackets, because `+` binds stronger than `IN`, and the words that match are counted with it.
        "(p.passage_id IN (SELECT rowid FROM passages_fts WHERE passages_fts MATCH ?))",
        [f"{{{' '.join(columns)}}} : ({match_expr})"],
    )


def _format_passage_hit(
    row: sqlite3.Row,
    tokens: Sequence[str],
    *,
    include_text: bool = True,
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
    hit: Dict[str, Any] = {
        "passageId": int(row["passage_id"]),
        "kind": kind,
        "seqIndex": int(row["seq_index"]),
        "startMs": int(start_ms) if start_ms is not None else None,
        "endMs": int(end_ms) if end_ms is not None else None,
        "startSec": round(start_ms / 1000.0, 3) if start_ms is not None else None,
        "endSec": round(end_ms / 1000.0, 3) if end_ms is not None else None,
        "speaker": speaker,
        "excerpt": _parts_to_excerpt(parts),
        "snippetParts": parts,
        "rank": float(row["rank_score"]),
        "matchedBody": bool(has_body_match or body_token_match or row["body_tier"] == 0),
        "sourceTranscriptHash": str(row["source_transcript_hash"] or ""),
    }
    if include_text:
        hit["text"] = text
    return hit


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

    def run_words(words: Sequence[str], joiner: str) -> List[sqlite3.Row]:
        """Read every passage in scope, for words that the index does not hold as words."""
        any_column = [_word_condition(word, ("title", "speaker", "text"), prefix=word == words[-1]) for word in words]
        in_body = [_word_condition(word, ("speaker", "text"), prefix=word == words[-1]) for word in words]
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
                    (CASE WHEN p.kind = 'transcript' THEN -2.0 WHEN p.kind = 'summary' THEN -1.5 ELSE -1.0 END)
                        - ({" + ".join(sql for sql, _ in any_column)}) AS rank_score,
                    '' AS title_snippet,
                    '' AS speaker_snippet,
                    '' AS text_snippet,
                    (CASE
                        WHEN ({" OR ".join(sql for sql, _ in in_body)}) THEN 0
                        WHEN p.kind = 'title' THEN 1
                        ELSE 2
                    END) AS body_tier,
                    (CASE WHEN p.kind = 'transcript' THEN 0 WHEN p.kind = 'summary' THEN 1 ELSE 2 END) AS kind_tier
                FROM passages p
                JOIN indexed_meetings m ON m.meeting_id = p.meeting_id
                WHERE {" AND ".join([f"({joiner.join(sql for sql, _ in any_column)})", *scope_clauses])}
            ),
            {select_ranked(
                "body_tier, kind_tier, rank_score, seq_index",
                "body_tier, kind_tier, rank_score, meeting_date DESC, seq_index",
            )}
        """
        any_params = [param for _, params in any_column for param in params]
        body_params = [param for _, params in in_body for param in params]
        return conn.execute(
            sql, [*any_params, *body_params, *any_params, *scope_params, per_meeting_cap, limit_rows]
        ).fetchall()

    if any(_has_unspaced_script(token) for token in tokens):
        rows = run_words(tokens, " AND ")
        if not rows and len(tokens) > 1:
            return run_words(fallback_tokens, " OR "), fallback_tokens
        return rows, tokens

    rows = run_fts(match_and)
    if not rows and len(tokens) > 1:
        match_or, _ = build_fts5_query(" ".join(fallback_tokens), mode="or", prefix_last=True)
        if match_or:
            rows = run_fts(match_or)
            if rows:
                return rows, fallback_tokens

    return rows, tokens


def find_known_words(conn: sqlite3.Connection, words: Iterable[str], spoken_language: str) -> Set[str]:
    """The words that somebody says in the recordings in this language."""
    known = set()
    for word in words:
        match_expr, _ = build_fts5_query(word)
        if match_expr and conn.execute(
            """
            SELECT 1
            FROM passages_fts
            JOIN passages p ON p.passage_id = passages_fts.rowid
            JOIN indexed_meetings m ON m.meeting_id = p.meeting_id
            WHERE passages_fts MATCH ? AND p.kind = 'transcript' AND m.spoken_language = ?
            LIMIT 1
            """,
            (f"{{text}} : ({match_expr})", spoken_language),
        ).fetchone():
            known.add(word)
    return known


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
            m.spoken_language,
            m.tag,
            m.transcript_hash,
            (CASE WHEN m.summary_hash != '' THEN 1 ELSE 0 END) AS has_summary,
            EXISTS (
                SELECT 1 FROM passages t WHERE t.meeting_id = m.meeting_id AND t.kind != 'title'
            ) AS has_text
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
            "spokenLanguage": str(row["spoken_language"] or ""),
            "tag": str(row["tag"] or ""),
            "transcriptHash": str(row["transcript_hash"] or ""),
            "hasSummary": bool(row["has_summary"]),
            "hasText": bool(row["has_text"]),
            "speakers": speakers_by_meeting.get(str(row["meeting_id"]), []),
        }
        for row in rows
    ]
