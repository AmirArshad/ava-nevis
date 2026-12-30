"""Scoped SQLite FTS5 evidence retrieval for grounded local History Q&A."""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
import sys
from dataclasses import dataclass, field
from datetime import date, datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from meetings.normalization import recording_tag_display_label
from search.history_index import (
    _connect_sqlite,
    _ensure_synced_connection,
    _raise_if_busy,
    estimate_meeting_transcripts,
    extract_query_tokens,
    fetch_meeting_passages,
    fetch_neighbor_passages,
    list_indexed_meeting_headers,
    rebuild_history_index,
    search_history_index,
)

from .query_parsing import (
    _QUESTION_STOPWORDS,
    _is_generic_token,
    match_entities,
    normalize_scope,
    parse_temporal_constraints,
    pick_latest,
)
from .answer_language import ChatLanguage
from .search_words import MAX_NEW_WORDS, describe_languages

MAX_EVIDENCE_BLOCKS = 32
MAX_EVIDENCE_TOKENS = 20_000
MAX_DIRECT_EVIDENCE_BLOCKS = 64
OVERVIEW_MAX_EVIDENCE_BLOCKS = 64
MAX_OVERVIEW_MEETINGS = 3
# shortcut: a longer period is sampled evenly, summarize it in parts when that reads too little.
MAX_PERIOD_OVERVIEW_MEETINGS = 16
MAX_MERGED_PASSAGE_GAP_MS = 10_000
MAX_MERGED_PASSAGE_SPAN_MS = 35_000
MAX_MERGED_PASSAGE_CHARS = 550

_FOLLOW_UP_CUES = frozenset(
    {
        "clarify",
        "continue",
        "detail",
        "details",
        "elaborate",
        "else",
        "expand",
        "he",
        "her",
        "him",
        "his",
        "it",
        "its",
        "more",
        "she",
        "that",
        "their",
        "them",
        "these",
        "they",
        "this",
        "those",
    }
)

_CONVERSATIONAL_FOLLOW_UP_WORDS = _QUESTION_STOPWORDS | _FOLLOW_UP_CUES | frozenset(
    {
        "again",
        "already",
        "also",
        "anyway",
        "basically",
        "bit",
        "brief",
        "briefly",
        "clear",
        "clearly",
        "concise",
        "concisely",
        "context",
        "deeper",
        "describe",
        "earlier",
        "exact",
        "exactly",
        "example",
        "examples",
        "extra",
        "full",
        "fuller",
        "further",
        "general",
        "generally",
        "meaning",
        "means",
        "missed",
        "paraphrase",
        "particular",
        "previously",
        "quick",
        "quickly",
        "really",
        "restate",
        "short",
        "shortly",
        "similar",
        "simply",
        "specific",
        "specifically",
        "still",
        "sum",
        "think",
        "thought",
        "together",
        "want",
        "wanted",
    }
)

_DEEPEN_RE = re.compile(
    r"\b(?:go deep(?:er)?|tell me more|said more than that|elaborate|what else|"
    r"expand on (?:that|this)|give (?:me )?(?:more )?details?|continue|say more)\b",
    re.IGNORECASE,
)
_PRONOUN_FOLLOW_UP_RE = re.compile(
    r"^(?:(?:what|why|when|where|how)\s+)?(?:(?:did|does|was|were|is|are|would|could|should)\s+)?"
    r"(?:he|she|they|it|that|this|those)\b",
    re.IGNORECASE,
)


def estimate_token_count(text: Any) -> int:
    """Estimate tokens at four UTF-8 bytes per token, rounded up."""
    raw = str(text or "").encode("utf-8", errors="replace")
    if not raw:
        return 0
    return max(1, (len(raw) + 3) // 4)


def build_retrieval_query(
    question: str,
    *,
    extra_stopwords: Optional[Set[str]] = None,
    allow_raw_fallback: bool = True,
) -> Tuple[str, List[str]]:
    """Strip conversational filler & meta-words while preserving real topic terms."""
    raw_tokens = extract_query_tokens(question)
    if not raw_tokens:
        return "", []

    stop = _QUESTION_STOPWORDS | {tok.casefold() for tok in (extra_stopwords or ())}
    content_tokens = [tok for tok in raw_tokens if tok.casefold() not in stop]
    if content_tokens:
        return " ".join(content_tokens), content_tokens
    if not allow_raw_fallback:
        return "", []
    return " ".join(raw_tokens), raw_tokens


def _merge_adjacent_candidates(
    candidates: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Coalesce only short, contiguous passages from the same speaker."""
    groups: Dict[Tuple[str, str], Dict[int, Dict[str, Any]]] = {}
    for item in candidates:
        key = (item["meetingId"], item["kind"])
        groups.setdefault(key, {}).setdefault(item["seqIndex"], item)

    merged: List[Dict[str, Any]] = []
    for (_, kind), by_seq in groups.items():
        current: Optional[Dict[str, Any]] = None
        for item in sorted(by_seq.values(), key=lambda item: item["seqIndex"]):
            if (
                current is not None
                and kind == "transcript"
                and item["seqIndex"] == current["seqLastIndex"] + 1
                and item.get("speaker") == current.get("speaker")
                and item.get("isNeighbor") == current.get("isNeighbor")
                and item.get("alreadyCited") == current.get("alreadyCited")
                and ("contextDistance" in item) == ("contextDistance" in current)
                and current["startMs"] is not None
                and current["endMs"] is not None
                and item["startMs"] is not None
                and item["endMs"] is not None
                and item["startMs"] - current["endMs"] <= MAX_MERGED_PASSAGE_GAP_MS
                and max(current["endMs"], item["endMs"]) - current["startMs"] <= MAX_MERGED_PASSAGE_SPAN_MS
                and len(current["text"]) + 1 + len(item["text"]) <= MAX_MERGED_PASSAGE_CHARS
            ):
                current["seqLastIndex"] = item["seqIndex"]
                current["endMs"] = max(current["endMs"], item["endMs"])
                current["endSec"] = round(current["endMs"] / 1000.0, 3)
                current["text"] += " " + item["text"]
                if "contextDistance" in item:
                    current["contextDistance"] = min(current["contextDistance"], item["contextDistance"])
                if item.get("rank", 0.0) < current.get("rank", 0.0):
                    current["rank"] = item["rank"]
                    if item.get("excerpt"):
                        current["excerpt"] = item["excerpt"]
                elif current.get("rank", 0.0) == 0.0 and item.get("rank", 0.0) == 0.0:
                    current["excerpt"] = ""
                continue

            current = {**item, "seqLastIndex": item["seqIndex"]}
            merged.append(current)
    return merged


def _build_source_hash_lookup(
    recordings_dir: Path,
    index_path: Path,
    meeting_ids: Sequence[str],
    *,
    conn: Optional[sqlite3.Connection] = None,
) -> Dict[str, str]:
    clean_ids = [mid for mid in set(meeting_ids) if mid]
    if not clean_ids:
        return {}
    owned_conn: Optional[sqlite3.Connection] = None
    active_conn = conn
    if active_conn is None:
        if not index_path.exists():
            return {}
        owned_conn, _stats = _ensure_synced_connection(recordings_dir, index_path, perform_sync=False)
        active_conn = owned_conn
    try:
        placeholders = ", ".join("?" for _ in clean_ids)
        rows = active_conn.execute(
            f"SELECT meeting_id, transcript_hash FROM indexed_meetings WHERE meeting_id IN ({placeholders})",
            clean_ids,
        ).fetchall()
        return {str(row["meeting_id"]): str(row["transcript_hash"] or "") for row in rows}
    finally:
        if owned_conn is not None:
            owned_conn.close()


def _intersect_date_bounds(
    base_from: Optional[str],
    base_to: Optional[str],
    parsed_from: Optional[str],
    parsed_to: Optional[str],
) -> Tuple[Optional[str], Optional[str], bool]:
    eff_from = base_from
    if parsed_from:
        eff_from = max(eff_from[:10], parsed_from[:10]) if eff_from else parsed_from
    eff_to = base_to
    if parsed_to:
        eff_to = min(eff_to[:10], parsed_to[:10]) if eff_to else parsed_to
    conflict = bool(eff_from and eff_to and eff_from[:10] > eff_to[:10])
    return eff_from, eff_to, conflict


def _uniform_sample(items: List[Dict[str, Any]], cap: int) -> List[Dict[str, Any]]:
    if cap <= 0 or len(items) <= cap:
        return items[: max(0, cap)]
    if cap == 1:
        return [items[0]]
    indices = sorted({round(i * (len(items) - 1) / (cap - 1)) for i in range(cap)})
    return [items[idx] for idx in indices]


def _estimate_item_tokens(item: Dict[str, Any]) -> int:
    title = str(item.get("meetingTitle") or "Untitled recording").encode("utf-8", errors="replace")[:512].decode("utf-8", errors="ignore")
    speaker = str(item.get("speaker") or "").encode("utf-8", errors="replace")[:512].decode("utf-8", errors="ignore")
    raw_tag = str(item.get("tag") or "").encode("utf-8", errors="replace")[:64].decode("utf-8", errors="ignore")
    tag_display = recording_tag_display_label(raw_tag) or raw_tag
    date_str = str(item.get("meetingDate") or "")[:10]
    tag_part = f" [Tag: {tag_display}]" if tag_display else ""
    speaker_part = f", Speaker: {speaker}" if speaker else ""
    overhead = len(
        f"[E10] Recording: {title}{tag_part} ({date_str}, Summary / Untimed{speaker_part})\n\n".encode("utf-8")
    ) + 128
    text_bytes = len(str(item.get("text") or "").encode("utf-8", errors="replace"))
    return (overhead + text_bytes + 3) // 4


def _allocate_fair_counts(
    meeting_ids: Sequence[str],
    tx_map: Dict[str, List[Dict[str, Any]]],
    budget: int,
) -> Dict[str, int]:
    counts = {mid: 0 for mid in meeting_ids}
    remaining = max(0, int(budget))
    active = [mid for mid in meeting_ids if tx_map.get(mid)]
    while remaining > 0 and active:
        share = max(1, remaining // len(active))
        next_active: List[str] = []
        progressed = False
        for mid in active:
            if remaining <= 0:
                break
            avail = len(tx_map[mid]) - counts[mid]
            if avail <= 0:
                continue
            take = min(avail, share, remaining)
            if take > 0:
                counts[mid] += take
                remaining -= take
                progressed = True
            if len(tx_map[mid]) > counts[mid]:
                next_active.append(mid)
        if not progressed:
            break
        active = next_active
    return counts


def _pack_evidence_items(
    items: Sequence[Dict[str, Any]],
    *,
    block_cap: int,
    token_cap: int,
    hash_lookup: Dict[str, str],
) -> List[Dict[str, Any]]:
    selected: List[Dict[str, Any]] = []
    used_tokens = 0
    for item in items:
        if len(selected) >= block_cap:
            break
        remaining_bytes = (token_cap - used_tokens) * 4
        title = str(item.get("meetingTitle") or "Untitled recording").encode("utf-8", errors="replace")[:512].decode("utf-8", errors="ignore")
        speaker = str(item.get("speaker") or "").encode("utf-8", errors="replace")[:512].decode("utf-8", errors="ignore")
        tag = str(item.get("tag") or "").encode("utf-8", errors="replace")[:64].decode("utf-8", errors="ignore")
        tag_display = recording_tag_display_label(tag) or tag
        date_str = str(item.get("meetingDate") or "")[:10]
        tag_part = f" [Tag: {tag_display}]" if tag_display else ""
        speaker_part = f", Speaker: {speaker}" if speaker else ""
        overhead = len(
            f"[E{len(selected) + 1}] Recording: {title}{tag_part} ({date_str}, Summary / Untimed{speaker_part})\n\n".encode("utf-8")
        ) + 128
        if remaining_bytes <= overhead:
            break
        text = str(item.get("text") or "").encode("utf-8", errors="replace")[: remaining_bytes - overhead].decode("utf-8", errors="ignore")
        if not text.strip():
            break
        block_cost = (overhead + len(text.encode("utf-8")) + 3) // 4
        evidence_id = f"E{len(selected) + 1}"
        raw_excerpt = str(item.get("excerpt") or "").strip()
        if raw_excerpt:
            excerpt = raw_excerpt if len(raw_excerpt) <= 280 else f"{raw_excerpt[:279]}…"
        else:
            excerpt = text if len(text) <= 280 else f"{text[:279]}…"
        selected.append(
            {
                "evidenceId": evidence_id,
                "meetingId": item["meetingId"],
                "meetingTitle": title,
                "meetingDate": item.get("meetingDate") or "",
                "tag": tag,
                "kind": item.get("kind") or "transcript",
                "passageKey": f'{item["meetingId"]}:{item["seqIndex"]}',
                "startSec": item.get("startSec"),
                "endSec": item.get("endSec"),
                "speaker": speaker,
                "excerpt": excerpt,
                "text": text,
                "sourceTranscriptHash": item.get("sourceTranscriptHash") or hash_lookup.get(item["meetingId"], ""),
            }
        )
        used_tokens += block_cost
    return selected


def _retrieve_direct_evidence(
    conn: sqlite3.Connection,
    headers: Sequence[Dict[str, Any]],
    *,
    block_cap: int,
    token_cap: int,
) -> List[Dict[str, Any]]:
    if not 1 <= len(headers) <= MAX_OVERVIEW_MEETINGS or block_cap <= 0 or token_cap <= 0:
        return []
    ordered_headers = sorted(headers, key=lambda h: (h["date"], h["meetingId"]))
    meeting_ids = [h["meetingId"] for h in ordered_headers]
    sizes = estimate_meeting_transcripts(conn, meeting_ids)
    if (
        len(sizes) != len(meeting_ids)
        or sum(size for _, size in sizes.values()) > token_cap * 4
    ):
        return []
    order = {mid: idx for idx, mid in enumerate(meeting_ids)}
    raw_items = [
        item
        for item in fetch_meeting_passages(conn, meeting_ids, kinds=("transcript",))
        if str(item.get("text") or "").strip()
    ]
    items = sorted(
        _merge_adjacent_candidates(raw_items),
        key=lambda item: (order[item["meetingId"]], item["seqIndex"]),
    )
    if (
        len(items) > block_cap
        or {item["meetingId"] for item in items} != order.keys()
        or sum(_estimate_item_tokens(item) for item in items) > token_cap
    ):
        return []
    hash_lookup = {
        h["meetingId"]: str(h.get("transcriptHash") or "")
        for h in ordered_headers
        if h.get("transcriptHash")
    }
    return _pack_evidence_items(items, block_cap=block_cap, token_cap=token_cap, hash_lookup=hash_lookup)


def _retrieve_overview_evidence(
    conn_headers: Sequence[Dict[str, Any]],
    *,
    rec_dir: Path,
    idx_path: Path,
    block_cap: int,
    token_cap: int,
    conn: Optional[sqlite3.Connection] = None,
) -> List[Dict[str, Any]]:
    if not conn_headers or block_cap <= 0 or token_cap <= 0:
        return []

    chosen_headers = list(conn_headers)
    chosen_ids = [h["meetingId"] for h in chosen_headers]
    order_map = {mid: idx for idx, mid in enumerate(chosen_ids)}

    owned_conn: Optional[sqlite3.Connection] = None
    active_conn = conn
    if active_conn is None:
        if not idx_path.exists():
            return []
        owned_conn, _ = _ensure_synced_connection(rec_dir, idx_path, perform_sync=False)
        active_conn = owned_conn
    try:
        raw_passages = fetch_meeting_passages(active_conn, chosen_ids, kinds=("summary", "transcript"))
        hash_lookup: Dict[str, str] = {
            h["meetingId"]: str(h.get("transcriptHash") or "")
            for h in chosen_headers
            if h.get("transcriptHash")
        }
        for p in raw_passages:
            if p.get("sourceTranscriptHash") and p["meetingId"] not in hash_lookup:
                hash_lookup[p["meetingId"]] = str(p["sourceTranscriptHash"])
        missing_ids = [mid for mid in chosen_ids if mid not in hash_lookup]
        if missing_ids:
            hash_lookup.update(_build_source_hash_lookup(rec_dir, idx_path, missing_ids, conn=active_conn))
    finally:
        if owned_conn is not None:
            owned_conn.close()

    candidates: List[Dict[str, Any]] = []
    for p in raw_passages:
        if not str(p.get("text") or "").strip():
            continue
        candidates.append(
            {
                **p,
                "meetingOrder": order_map.get(p["meetingId"], 0),
            }
        )

    if not candidates:
        return []

    merged = sorted(
        _merge_adjacent_candidates(candidates),
        key=lambda item: (item["meetingOrder"], item["seqIndex"]),
    )
    transcripts = [item for item in merged if item["kind"] == "transcript"]
    all_summaries = [item for item in merged if item["kind"] == "summary"]
    per_meeting_tx: Dict[str, List[Dict[str, Any]]] = {}
    for item in transcripts:
        per_meeting_tx.setdefault(item["meetingId"], []).append(item)

    timed_meeting_ids = {
        mid for mid, items in per_meeting_tx.items()
        if all(item.get("startSec") is not None for item in items)
    }
    needed_summaries = [item for item in all_summaries if item["meetingId"] not in timed_meeting_ids]
    summary_tokens = sum(_estimate_item_tokens(item) for item in needed_summaries)
    total_tx_tokens = sum(_estimate_item_tokens(item) for item in transcripts)

    counts = {mid: len(items) for mid, items in per_meeting_tx.items()}
    if len(transcripts) + len(needed_summaries) > block_cap or total_tx_tokens + summary_tokens > token_cap:
        summaries = list(needed_summaries)
        for _ in range(2):
            rem_blocks = max(0, block_cap - len(summaries))
            rem_tokens = max(0, token_cap - sum(_estimate_item_tokens(item) for item in summaries))
            if rem_blocks <= 0 or rem_tokens <= 0 or not transcripts:
                counts = {mid: 0 for mid in per_meeting_tx}
                sampled_tx: List[Dict[str, Any]] = []
            else:
                target_blocks = min(rem_blocks, len(transcripts))
                sampled_tx = []
                while target_blocks >= 1:
                    counts = _allocate_fair_counts(chosen_ids, per_meeting_tx, target_blocks)
                    sampled_tx = [
                        item
                        for mid in per_meeting_tx
                        for item in _uniform_sample(per_meeting_tx[mid], counts[mid])
                    ]
                    sampled_tokens = sum(_estimate_item_tokens(item) for item in sampled_tx)
                    if sampled_tokens <= rem_tokens or target_blocks == 1:
                        break
                    target_blocks = min(
                        target_blocks - 1,
                        max(1, target_blocks * rem_tokens // max(1, sampled_tokens)),
                    )
            fully_timed_ids = {
                mid for mid in timed_meeting_ids
                if counts.get(mid, 0) == len(per_meeting_tx[mid])
            }
            next_summaries = [item for item in all_summaries if item["meetingId"] not in fully_timed_ids]
            if len(next_summaries) == len(summaries):
                transcripts = sampled_tx
                break
            summaries = next_summaries
            transcripts = sampled_tx
        needed_summaries = summaries

    ordered_evidence = [*transcripts, *needed_summaries]
    if needed_summaries and (
        len(ordered_evidence) > block_cap
        or sum(_estimate_item_tokens(item) for item in ordered_evidence) > token_cap
    ):
        ordered_evidence = [*needed_summaries, *transcripts]
    return _pack_evidence_items(
        ordered_evidence,
        block_cap=block_cap,
        token_cap=token_cap,
        hash_lookup=hash_lookup,
    )


def _context_strings(context: Dict[str, Any], key: str) -> List[str]:
    values = context.get(key)
    if not isinstance(values, (list, tuple)):
        return []
    return [value.strip() for value in values if isinstance(value, str) and value.strip()][:64]


def _passage_budget(recording_count: int, *, deepen: bool) -> int:
    if recording_count <= 1:
        return 48 if deepen else 40
    if recording_count <= 4:
        return 16 if deepen else 12
    return 6 if deepen else 5


def _nearby_candidates(
    conn: sqlite3.Connection,
    hits: Sequence[Dict[str, Any]],
    cited_keys: Set[str],
    *,
    anchors: Sequence[str],
    passage_budget: int,
    deepen: bool,
) -> List[Dict[str, Any]]:
    by_meeting: Dict[str, Dict[int, Dict[str, Any]]] = {}
    for hit in hits:
        if hit["kind"] == "transcript":
            by_meeting.setdefault(hit["meetingId"], {})[hit["seqIndex"]] = hit

    extra = []
    for mid in anchors:
        direct = by_meeting.get(mid, {})
        prefix = f"{mid}:"
        cited = {
            int(key[len(prefix):])
            for key in cited_keys
            if key.startswith(prefix) and re.fullmatch(r"[0-9]{1,9}", key[len(prefix):])
        }
        expansion_seeds = (cited or direct.keys()) if deepen else ()
        if expansion_seeds:
            # Look farther forward than backward to surface the next part of the discussion.
            radius = min(2 * passage_budget, 96)
            seqs = {
                seq
                for anchor in expansion_seeds
                for seq in range(max(1, anchor - radius // 2), anchor + radius + 1)
            }
            distances = {seq: min(abs(seq - anchor) for anchor in expansion_seeds) for seq in seqs}
            seqs = set(sorted(seqs, key=lambda seq: (distances[seq], -seq))[:radius * 2])
        else:
            seqs = {seq + offset for seq in direct for offset in (-1, 1) if seq + offset >= 1}
        if not seqs:
            continue
        for passage in fetch_neighbor_passages(conn, mid, sorted(seqs - direct.keys())):
            seq = passage["seqIndex"]
            if expansion_seeds:
                extra.append({**passage, "contextDistance": distances[seq]})
                continue
            for adjacent in (direct.get(seq - 1), direct.get(seq + 1)):
                if adjacent is None:
                    continue
                before, after = sorted((passage, adjacent), key=lambda item: item["seqIndex"])
                if (
                    before["endMs"] is None
                    or after["startMs"] is None
                    or after["startMs"] - before["endMs"] <= MAX_MERGED_PASSAGE_GAP_MS
                ):
                    extra.append({**passage, "isNeighbor": True})
                    break
    return extra


@dataclass
class _RetrievalRun:
    """What the steps of one question share. A retry after a rebuild starts with a new one."""

    conn: Optional[sqlite3.Connection]
    rec_dir: Path
    idx_path: Path
    raw_question: str
    raw_query_tokens: List[str]
    normalized_scope: Dict[str, Any]
    block_limit: Optional[int]
    # The user asked to search again without the period that the question names.
    ignore_period: bool = False
    # The question's words in the languages of the recordings. They join every search.
    extra_words: Sequence[str] = ()
    # Off: never ask for such words. Chat can still say which language the recordings are in.
    ask_for_words: bool = True
    # The words of that period. They can be the subject: "the lease from March to April".
    period_tokens: List[str] = field(default_factory=list)
    # Set by _parse_question.
    scoped_tags: Optional[List[str]] = None
    scoped_headers: List[Dict[str, Any]] = field(default_factory=list)
    total_indexed: int = 0
    # The recordings the answer is based on. A question about days without any counts the whole scope.
    read_count: int = 0
    # The recordings the search by words covered.
    searched_headers: List[Dict[str, Any]] = field(default_factory=list)
    temporal: Dict[str, Any] = field(default_factory=dict)
    eff_from: Optional[str] = None
    eff_to: Optional[str] = None
    date_conflict: bool = False
    filtered_headers: List[Dict[str, Any]] = field(default_factory=list)
    entities: Dict[str, Any] = field(default_factory=dict)
    entity_ids: Set[str] = field(default_factory=set)
    entity_headers: List[Dict[str, Any]] = field(default_factory=list)
    topic_tokens: List[str] = field(default_factory=list)
    # Set by _resolve_follow_up, which can also shorten topic_tokens.
    deepen: bool = False
    pronoun: bool = False
    follow_up: bool = False
    cited_keys: Set[str] = field(default_factory=set)
    prior_headers: List[Dict[str, Any]] = field(default_factory=list)
    carry_tokens: List[str] = field(default_factory=list)


def _parse_question(run: _RetrievalRun, now: Optional[date | datetime]) -> None:
    """Read dates, named recordings, speakers and topic words from the question."""
    run.scoped_tags = run.normalized_scope["tags"] or None
    run.scoped_headers = []
    if run.conn is not None:
        run.scoped_headers = list_indexed_meeting_headers(
            run.conn,
            meeting_ids=run.normalized_scope["meetingIds"],
            date_from=run.normalized_scope["dateFrom"],
            date_to=run.normalized_scope["dateTo"],
            tags=run.scoped_tags,
        )
        # A recording that waits for its transcript, or in which nobody spoke, has nothing to read.
        run.scoped_headers = [h for h in run.scoped_headers if h["hasText"]]
        run.total_indexed = int(run.conn.execute("SELECT COUNT(*) FROM indexed_meetings").fetchone()[0])

    available_dates = [str(h.get("date") or "")[:10] for h in run.scoped_headers if h.get("date")]
    run.temporal = parse_temporal_constraints(run.raw_question, available_dates, now=now)
    run.ignore_period = run.ignore_period and bool(run.temporal["dateFrom"])
    if run.ignore_period:
        kept = {tok.casefold() for tok in extract_query_tokens(run.temporal["strippedQuestion"])}
        run.period_tokens = [
            tok for tok in run.raw_query_tokens if tok.casefold() not in kept and not _is_generic_token(tok)
        ]
        run.temporal.update(dateFrom=None, dateTo=None, candidateDates=[], detectedLabel=None)

    run.eff_from, run.eff_to, run.date_conflict = _intersect_date_bounds(
        run.normalized_scope["dateFrom"],
        run.normalized_scope["dateTo"],
        run.temporal["dateFrom"],
        run.temporal["dateTo"],
    )

    # Filter headers by parsed temporal constraint (respecting disambiguated candidate dates).
    candidate_date_set = set(run.temporal["candidateDates"])
    run.filtered_headers = list(run.scoped_headers)
    if run.date_conflict:
        run.filtered_headers = []
    else:
        if run.eff_from:
            run.filtered_headers = [h for h in run.filtered_headers if str(h.get("date") or "")[:10] >= run.eff_from[:10]]
        if run.eff_to:
            run.filtered_headers = [h for h in run.filtered_headers if str(h.get("date") or "")[:10] <= run.eff_to[:10]]
        if candidate_date_set:
            run.filtered_headers = [h for h in run.filtered_headers if str(h.get("date") or "")[:10] in candidate_date_set]

    if run.temporal["latestOnly"] and run.filtered_headers:
        run.filtered_headers = pick_latest(run.filtered_headers, run.temporal["latestNoun"])
    run.read_count = len(run.filtered_headers) or len(run.scoped_headers)

    run.entities = match_entities(run.temporal["strippedQuestion"], run.filtered_headers)
    run.entity_ids = set(run.entities["meetingIds"])
    run.entity_headers = [h for h in run.filtered_headers if h["meetingId"] in run.entity_ids]
    _, cleaned_tokens = build_retrieval_query(run.temporal["strippedQuestion"], allow_raw_fallback=False)
    run.topic_tokens = [
        tok for tok in cleaned_tokens
        if tok.casefold() not in run.entities["matchedTokens"] and not _is_generic_token(tok)
    ]
    # A question with no other word than one from a title is about that recording.
    if all(tok.casefold() in run.entities["weakTitleTokens"] for tok in run.topic_tokens):
        run.topic_tokens = []


def _resolve_follow_up(
    run: _RetrievalRun,
    thread_context: Optional[Dict[str, Any]],
    prior_turn_context: Optional[Dict[str, Any]],
) -> None:
    """Decide whether the question continues the thread, and what it takes over from it."""
    thread = thread_context if isinstance(thread_context, dict) else {}
    prior_turn = prior_turn_context or thread.get("priorTurnContext")
    prior = {**thread, **(prior_turn if isinstance(prior_turn, dict) else {})}
    last_question = str(prior.get("lastQuestion") or "")
    run.deepen = bool(_DEEPEN_RE.search(run.raw_question))
    run.pronoun = bool(_PRONOUN_FOLLOW_UP_RE.search(run.raw_question))
    # An explicit current entity or time constraint takes precedence over the thread.
    has_date_filter = bool(
        run.temporal["dateFrom"] or run.temporal["dateTo"] or run.temporal["latestOnly"] or run.ignore_period
    )
    conversational = all(tok.casefold() in _CONVERSATIONAL_FOLLOW_UP_WORDS for tok in run.topic_tokens)
    has_cue = any(tok.casefold() in _FOLLOW_UP_CUES for tok in run.raw_query_tokens)
    run.follow_up = (run.deepen or run.pronoun or (conversational and has_cue)) and not run.entity_ids and not has_date_filter
    run.deepen = run.deepen and run.follow_up
    prior_ids = set(_context_strings(prior, "lastCitedMeetingIds"))
    run.cited_keys = set(_context_strings(prior, "lastCitedPassageKeys"))
    prior_ids.update(key.rsplit(":", 1)[0] for key in run.cited_keys if ":" in key)
    run.prior_headers = [h for h in run.filtered_headers if run.follow_up and h["meetingId"] in prior_ids]
    explicit_hints = _context_strings(prior, "priorEntities") + _context_strings(prior, "speakers")
    run.carry_tokens = []
    if run.follow_up and (run.deepen or run.pronoun or run.prior_headers):
        hint_headers = run.prior_headers or run.filtered_headers
        prior_entities = match_entities(last_question, hint_headers)
        hinted_speakers = prior_entities["matchedSpeakers"]
        if not explicit_hints and not hinted_speakers:
            hinted_speakers = match_entities(
                str(prior.get("lastAssistantSummary") or ""), hint_headers
            )["matchedSpeakers"]
        hints = [*explicit_hints, *hinted_speakers]
        _, prior_tokens = build_retrieval_query(last_question, allow_raw_fallback=False)
        prior_topic = [
            tok
            for tok in prior_tokens
            if tok.casefold() not in prior_entities["matchedTokens"] | prior_entities["weakTitleTokens"]
            and tok.casefold() not in _CONVERSATIONAL_FOLLOW_UP_WORDS
            and not _is_generic_token(tok)
        ]
        if not hints:
            # A name mentioned in speech may not be a named speaker in the index.
            hints = [tok for tok in prior_topic if tok[0].isupper()]
        if not hints:
            hints = prior_topic
        _, run.carry_tokens = build_retrieval_query(" ".join(hints), allow_raw_fallback=False)
        if not run.prior_headers:
            carry_ids = set(prior_entities["strongMeetingIds"]) or set(
                match_entities(" ".join(hints), hint_headers)["strongMeetingIds"]
            )
            run.prior_headers = [h for h in hint_headers if h["meetingId"] in carry_ids]
        run.topic_tokens = [tok for tok in run.topic_tokens if tok.casefold() not in _CONVERSATIONAL_FOLLOW_UP_WORDS]


def _build_result(
    run: _RetrievalRun,
    mode: str,
    evidence: List[Dict[str, Any]],
    tokens: Sequence[str] = (),
) -> Dict[str, Any]:
    return {
        "question": run.raw_question,
        "retrievalQuery": " ".join(tokens),
        "queryTokens": list(tokens),
        "retrievalMode": mode,
        "detectedDateFilter": run.temporal["detectedLabel"] or "",
        "matchedEntities": {
            "titles": run.entities["matchedTitles"],
            "speakers": run.entities["matchedSpeakers"],
            "tags": run.entities["matchedTags"],
        },
        "totalIndexedMeetings": run.total_indexed,
        "searchedMeetingCount": run.read_count,
        # Everything the chat's scope holds. More than the line above when the question narrowed it.
        "scopeMeetingCount": len(run.scoped_headers),
        "matchedMeetingCount": len({item["meetingId"] for item in evidence}),
        "evidence": evidence,
    }


def _direct_evidence(run: _RetrievalRun, strong_ids: Set[str], token_cap: int) -> List[Dict[str, Any]]:
    """The full transcripts of the recordings in question, or nothing when they do not fit."""
    strong_entity_headers = [h for h in run.entity_headers if h["meetingId"] in strong_ids]
    direct_headers = run.prior_headers if (run.deepen or not run.topic_tokens) and run.prior_headers else run.filtered_headers
    if run.entity_headers and not run.topic_tokens:
        direct_headers = run.entity_headers
    elif strong_entity_headers and 1 <= len(strong_entity_headers) <= MAX_OVERVIEW_MEETINGS:
        direct_headers = strong_entity_headers
    direct = _retrieve_direct_evidence(
        run.conn, direct_headers,
        block_cap=min(MAX_DIRECT_EVIDENCE_BLOCKS, run.block_limit) if run.block_limit is not None else MAX_DIRECT_EVIDENCE_BLOCKS,
        token_cap=token_cap,
    )
    if direct:
        run.read_count = len(direct_headers)
    return direct


def _search_passages(
    run: _RetrievalRun,
    query_tokens: Sequence[str],
    headers: Sequence[Dict[str, Any]],
) -> Tuple[List[Dict[str, Any]], int]:
    """Search the given recordings. Returns the hits and the passage budget they were searched with."""
    per_meeting = _passage_budget(len(headers), deepen=run.deepen)
    if not query_tokens:
        return [], per_meeting
    meeting_ids = run.normalized_scope["meetingIds"]
    if run.conn is not None and (headers != run.scoped_headers or meeting_ids is not None):
        meeting_ids = [h["meetingId"] for h in headers]
    response = search_history_index(
        run.rec_dir,
        run.idx_path,
        # The question's own words last: the index also takes the last word as the start of a word.
        query=" ".join([*run.extra_words, *query_tokens]),
        limit=12,
        max_matches_per_meeting=per_meeting,
        meeting_ids=meeting_ids,
        date_from=run.eff_from,
        date_to=run.eff_to,
        tags=run.scoped_tags,
        sync=False,
        conn=run.conn,
        qa_stopwords=_CONVERSATIONAL_FOLLOW_UP_WORDS,
    )
    hits = []
    for meeting in response["meetings"]:
        mid = meeting["meetingId"]
        for passage in meeting["matches"]:
            text = str(passage.get("text") or "").strip()
            kind = passage.get("kind") or "transcript"
            if not text or kind == "title" or passage.get("matchedBody") is False:
                continue
            hits.append({
                **passage,
                "meetingId": mid,
                "meetingTitle": meeting.get("title") or "Untitled recording",
                "meetingDate": meeting.get("date") or "",
                "tag": meeting.get("tag") or "",
                "kind": kind,
                "seqIndex": passage.get("seqIndex") or 0,
                "startMs": passage.get("startMs"),
                "endMs": passage.get("endMs"),
                "speaker": passage.get("speaker") or "",
                "text": text,
            })
    return hits, per_meeting


def _gather_candidates(
    run: _RetrievalRun,
    query_tokens: Sequence[str],
    target_headers: List[Dict[str, Any]],
) -> Tuple[List[Dict[str, Any]], List[str]]:
    """Hits, widened or deepened where that helps, with nearby passages. Also the recording order."""
    candidates, per_meeting = _search_passages(run, query_tokens, target_headers)
    if not candidates and target_headers != run.filtered_headers and not (run.deepen and run.prior_headers):
        target_headers = run.filtered_headers
        candidates, per_meeting = _search_passages(run, query_tokens, target_headers)
    run.searched_headers = target_headers
    run.read_count = len(target_headers)

    meeting_order = list(dict.fromkeys(c["meetingId"] for c in candidates))
    if run.conn is not None and 1 <= len(meeting_order) <= 4:
        upgraded_budget = _passage_budget(len(meeting_order), deepen=run.deepen)
        if upgraded_budget > per_meeting:
            matched_id_set = set(meeting_order)
            matched_headers = [h for h in target_headers if h["meetingId"] in matched_id_set]
            if matched_headers:
                candidates, per_meeting = _search_passages(run, query_tokens, matched_headers)
                meeting_order = list(dict.fromkeys(c["meetingId"] for c in candidates))
    if run.period_tokens:
        # Passages that name the subject together with the period come first.
        hits, _ = _search_passages(run, [*query_tokens, *run.period_tokens], target_headers)
        texts = [f'{hit["speaker"]} {hit["text"]}'.casefold() for hit in hits]
        named = [
            hit for hit, text in zip(hits, texts)
            if all(tok.casefold() in text for tok in run.period_tokens)
            and any(tok.casefold() in text for tok in [*query_tokens, *run.extra_words])
        ]
        candidates = [*named, *candidates]
        meeting_order = list(dict.fromkeys(c["meetingId"] for c in candidates))
    if run.conn is not None:
        anchor_ids = list(dict.fromkeys([*meeting_order, *(h["meetingId"] for h in run.prior_headers)]))
        candidates += _nearby_candidates(
            run.conn, candidates, run.cited_keys, anchors=anchor_ids, passage_budget=per_meeting, deepen=run.deepen,
        )
    return candidates, meeting_order


def _rank_and_trim(
    run: _RetrievalRun,
    candidates: List[Dict[str, Any]],
    meeting_order: List[str],
    token_cap: int,
) -> List[Dict[str, Any]]:
    """The passages in the order Chat gets them, cut to the block and token budgets."""
    for item in candidates:
        item["alreadyCited"] = f'{item["meetingId"]}:{item["seqIndex"]}' in run.cited_keys
    # Spend the first slots across recordings in router order. Within each recording,
    # put fresh matching passages and expansion context ahead of previously cited text.
    carried = {tok.casefold() for tok in run.carry_tokens}
    by_meeting: Dict[str, List[Dict[str, Any]]] = {}
    for item in _merge_adjacent_candidates(candidates):
        by_meeting.setdefault(item["meetingId"], []).append(item)
    routed_ids = list(dict.fromkeys([*meeting_order, *by_meeting]))
    for items in by_meeting.values():
        items.sort(key=lambda item: (
            run.deepen and item["alreadyCited"],
            bool(item.get("isNeighbor")),
            item["kind"] != "transcript",
            item.get("contextDistance", 0),
            not any(tok.casefold() in carried for tok in extract_query_tokens(item.get("speaker"))),
            item.get("rank", 0),
            item["seqIndex"],
        ))

    matched_recordings = len(routed_ids)
    final_per_meeting = _passage_budget(matched_recordings, deepen=run.deepen)
    ordered = [
        by_meeting[mid][slot]
        for slot in range(final_per_meeting)
        for mid in routed_ids
        if mid in by_meeting and slot < len(by_meeting[mid])
    ]
    block_cap = run.block_limit if run.block_limit is not None else (
        final_per_meeting if matched_recordings <= 1 else MAX_EVIDENCE_BLOCKS
    )
    if matched_recordings >= 5:
        token_cap = min(token_cap, 18_000)
    missing_hash_ids = [c["meetingId"] for c in ordered if not c.get("sourceTranscriptHash")]
    header_hashes = _build_source_hash_lookup(run.rec_dir, run.idx_path, missing_hash_ids, conn=run.conn) if missing_hash_ids else {}
    evidence = _pack_evidence_items(ordered, block_cap=block_cap, token_cap=token_cap, hash_lookup=header_hashes)
    return evidence


def _add_language_notes(run: _RetrievalRun, language: Optional[ChatLanguage], result: Dict[str, Any]) -> Dict[str, Any]:
    """Say when the search by words covered recordings in other languages than the question.

    ``wordRequest`` is what the model needs to give the words in those languages. ``mostlyIn``
    comes with a search that found nothing, for the hint in Chat.
    """
    if language is None or run.conn is None or not run.searched_headers:
        return result
    languages = describe_languages(run.conn, run.raw_question, language, run.searched_headers)
    if languages["search"] and run.ask_for_words and not run.extra_words:
        result["wordRequest"] = {"languages": languages["search"], "words": result["queryTokens"]}
    if languages["mostly"] and not result["evidence"]:
        result["mostlyIn"] = languages["mostly"]
    return result


def retrieve_evidence(
    recordings_dir: str | Path,
    index_path: str | Path,
    *,
    question: str,
    scope: Optional[Dict[str, Any]] = None,
    thread_context: Optional[Dict[str, Any]] = None,
    prior_turn_context: Optional[Dict[str, Any]] = None,
    max_evidence_blocks: Optional[int] = None,
    max_evidence_tokens: Optional[int] = None,
    sync: bool = True,
    ignore_period: bool = False,
    now: Optional[date | datetime] = None,
    language: Optional[ChatLanguage] = None,
    extra_words: Sequence[str] = (),
    ask_for_words: bool = True,
) -> Dict[str, Any]:
    """Route scoped Q&A to full transcripts, targeted passages, or an overview.

    ``ignore_period`` searches the whole scope although the question names a period.
    With ``language``, the language of the question, a search by words also says which other
    languages the recordings are in. ``extra_words`` are the search words in those languages.
    """
    rec_dir = Path(recordings_dir)
    idx_path = Path(index_path)
    normalized_scope = normalize_scope(scope)
    raw_question = str(question or "").strip()
    if normalized_scope["type"] == "none":
        return {
            "question": raw_question,
            "retrievalQuery": "",
            "queryTokens": [],
            "retrievalMode": "none",
            "detectedDateFilter": "",
            "matchedEntities": {"titles": [], "speakers": [], "tags": []},
            "totalIndexedMeetings": 0,
            "searchedMeetingCount": 0,
            "scopeMeetingCount": 0,
            "matchedMeetingCount": 0,
            "evidence": [],
        }
    raw_query_tokens = extract_query_tokens(raw_question)
    block_limit = max(0, int(max_evidence_blocks)) if max_evidence_blocks is not None else None

    def _run_with_conn(conn: Optional[sqlite3.Connection]) -> Dict[str, Any]:
        run = _RetrievalRun(
            conn=conn,
            rec_dir=rec_dir,
            idx_path=idx_path,
            raw_question=raw_question,
            raw_query_tokens=raw_query_tokens,
            normalized_scope=normalized_scope,
            block_limit=block_limit,
            ignore_period=ignore_period,
            extra_words=extra_words,
            ask_for_words=ask_for_words,
        )
        _parse_question(run, now)
        _resolve_follow_up(run, thread_context, prior_turn_context)

        if not run.raw_query_tokens or run.date_conflict or (run.scoped_headers and not run.filtered_headers):
            return _build_result(run, "targeted", [], run.topic_tokens)

        token_cap = max(0, min(MAX_EVIDENCE_TOKENS, (
            max_evidence_tokens if max_evidence_tokens is not None else MAX_EVIDENCE_TOKENS
        )))
        strong_ids = set(run.entities["strongMeetingIds"])
        if conn is not None:
            direct = _direct_evidence(run, strong_ids, token_cap)
            if direct:
                return _build_result(run, "direct_full", direct)

        def overview(headers: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
            if run.temporal["dateFrom"] or run.ignore_period:
                headers = _uniform_sample(list(headers), MAX_PERIOD_OVERVIEW_MEETINGS)
            else:
                headers = headers[:MAX_OVERVIEW_MEETINGS]
            run.read_count = len(headers)
            evidence = _retrieve_overview_evidence(
                headers,
                rec_dir=run.rec_dir,
                idx_path=run.idx_path,
                block_cap=run.block_limit if run.block_limit is not None else OVERVIEW_MAX_EVIDENCE_BLOCKS,
                token_cap=token_cap,
                conn=run.conn,
            )
            return _build_result(run, "overview", evidence)

        if not run.topic_tokens and not (run.follow_up and (run.deepen or run.pronoun) and (run.carry_tokens or run.cited_keys)):
            return overview(run.entity_headers or run.prior_headers or run.filtered_headers)

        target_headers = run.prior_headers or [h for h in run.entity_headers if h["meetingId"] in strong_ids] or run.filtered_headers
        query_tokens = list(dict.fromkeys([*run.topic_tokens, *run.carry_tokens])) if run.follow_up and run.deepen else run.topic_tokens or run.carry_tokens

        candidates, meeting_order = _gather_candidates(run, query_tokens, target_headers)
        if not candidates:
            if run.follow_up and (run.deepen or not run.topic_tokens) and run.prior_headers:
                return overview(run.prior_headers)
            return _add_language_notes(run, language, _build_result(run, "targeted", [], query_tokens))

        evidence = _rank_and_trim(run, candidates, meeting_order, token_cap)
        return _add_language_notes(run, language, _build_result(run, "targeted", evidence, query_tokens))

    conn: Optional[sqlite3.Connection] = None
    if sync or idx_path.exists():
        conn, _ = _ensure_synced_connection(rec_dir, idx_path, perform_sync=sync)
    try:
        try:
            return _run_with_conn(conn)
        except sqlite3.DatabaseError as error:
            _raise_if_busy(error)
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
                conn = None
            rebuild_history_index(rec_dir, idx_path)
            conn = _connect_sqlite(idx_path)
            return _run_with_conn(conn)
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def read_language_options(payload: Dict[str, Any], language: ChatLanguage) -> Dict[str, Any]:
    """The arguments of ``retrieve_evidence`` that decide about recordings in other languages."""
    words = payload.get("extraSearchWords")
    return {
        "language": language,
        "extra_words": [word for word in words if isinstance(word, str)][:MAX_NEW_WORDS] if isinstance(words, list) else [],
        "ask_for_words": payload.get("searchInOtherLanguages") is not False,
    }


def main() -> None:
    from history_qa.qa_runner import QAPromptBudget

    parser = argparse.ArgumentParser(description="AvaNevis local FTS5 evidence retrieval preflight")
    parser.add_argument("--recordings-dir", required=True)
    parser.add_argument("--index-path", required=True)
    parser.add_argument("--stdin-json", action="store_true", required=True)
    args = parser.parse_args()

    payload = json.loads(sys.stdin.read() or "{}")
    question = str(payload.get("question") or "")
    budget = QAPromptBudget(payload, question)
    result = retrieve_evidence(
        Path(args.recordings_dir),
        Path(args.index_path),
        question=question,
        scope=payload.get("scope"),
        thread_context=payload.get("threadContext"),
        prior_turn_context=payload.get("priorTurnContext"),
        max_evidence_blocks=(
            int(payload["maxEvidenceBlocks"])
            if payload.get("maxEvidenceBlocks") is not None
            else None
        ),
        max_evidence_tokens=budget.evidence_tokens(),
        sync=bool(payload.get("sync", True)),
        ignore_period=payload.get("ignorePeriod") is True,
        **read_language_options(payload, budget.language),
    )
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
