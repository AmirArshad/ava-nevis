"""Dates, meeting and speaker names, tags and scope read from a History question."""

from __future__ import annotations

import calendar
import re
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from meetings.normalization import normalize_recording_tag
from search.history_index import extract_query_tokens

_QUESTION_STOPWORDS = frozenset(
    {
        "a",
        "about",
        "action",
        "actually",
        "after",
        "agenda",
        "agree",
        "agreed",
        "all",
        "an",
        "and",
        "another",
        "any",
        "anything",
        "are",
        "as",
        "at",
        "audio",
        "be",
        "before",
        "but",
        "by",
        "came",
        "can",
        "clarify",
        "come",
        "comes",
        "conclusion",
        "conclusions",
        "continue",
        "could",
        "cover",
        "covered",
        "deadline",
        "deadlines",
        "decide",
        "decided",
        "decision",
        "decisions",
        "deep",
        "deeper",
        "detail",
        "details",
        "did",
        "discuss",
        "discussed",
        "do",
        "does",
        "elaborate",
        "else",
        "emerged",
        "everything",
        "expand",
        "explain",
        "file",
        "files",
        "follow",
        "followup",
        "followups",
        "for",
        "from",
        "further",
        "give",
        "go",
        "had",
        "happen",
        "happened",
        "has",
        "have",
        "he",
        "her",
        "here",
        "highlight",
        "highlights",
        "him",
        "his",
        "how",
        "i",
        "if",
        "important",
        "in",
        "into",
        "is",
        "issue",
        "issues",
        "it",
        "item",
        "items",
        "its",
        "just",
        "key",
        "last",
        "latest",
        "left",
        "list",
        "made",
        "main",
        "me",
        "mean",
        "meant",
        "meeting",
        "meetings",
        "mention",
        "mentioned",
        "month",
        "more",
        "most",
        "my",
        "next",
        "note",
        "notes",
        "of",
        "on",
        "open",
        "or",
        "other",
        "our",
        "outcome",
        "outcomes",
        "overview",
        "plan",
        "plans",
        "please",
        "point",
        "points",
        "problem",
        "problems",
        "question",
        "questions",
        "raised",
        "really",
        "recap",
        "recent",
        "recently",
        "recording",
        "recordings",
        "risk",
        "risks",
        "said",
        "say",
        "she",
        "should",
        "show",
        "so",
        "some",
        "something",
        "specific",
        "specifics",
        "step",
        "steps",
        "summaries",
        "summarise",
        "summarized",
        "summarize",
        "summary",
        "takeaway",
        "takeaways",
        "talk",
        "talked",
        "task",
        "tasks",
        "tell",
        "than",
        "that",
        "the",
        "their",
        "them",
        "there",
        "these",
        "they",
        "this",
        "those",
        "timeline",
        "to",
        "today",
        "topic",
        "topics",
        "transcript",
        "transcripts",
        "up",
        "update",
        "updates",
        "ups",
        "us",
        "was",
        "we",
        "week",
        "were",
        "what",
        "when",
        "where",
        "which",
        "who",
        "whom",
        "why",
        "will",
        "with",
        "would",
        "yesterday",
        "you",
        "your",
    }
)

_GENERIC_TITLE_TOKENS = frozenset(
    {
        "audio",
        "meeting",
        "meetings",
        "note",
        "notes",
        "recording",
        "recordings",
        "speaker",
        "speakers",
        "untitled",
    }
)

_TAG_ALIASES: Dict[str, Tuple[str, ...]] = {
    "appointment": ("appointment", "appointments", "consultation", "consultations"),
    "call": ("call", "calls", "phone call", "phone calls", "support call", "support calls"),
    "interview": ("interview", "interviews"),
    "lecture": ("lecture", "lectures", "class", "study"),
    "podcast": ("podcast", "podcasts"),
    "video": ("video", "videos"),
    "voice-note": ("voice-note", "voice note", "voice notes", "voice memo", "voice memos"),
    "brainstorm": ("brainstorm", "brainstorms", "brainstorming"),
    "music": ("music", "rehearsal", "rehearsals"),
}

_MONTH_MAP = {
    "jan": 1,
    "january": 1,
    "feb": 2,
    "february": 2,
    "mar": 3,
    "march": 3,
    "apr": 4,
    "april": 4,
    "may": 5,
    "jun": 6,
    "june": 6,
    "jul": 7,
    "july": 7,
    "aug": 8,
    "august": 8,
    "sep": 9,
    "sept": 9,
    "september": 9,
    "oct": 10,
    "october": 10,
    "nov": 11,
    "november": 11,
    "dec": 12,
    "december": 12,
}

_MONTH_PATTERN = (
    r"jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|"
    r"jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?"
)
_ISO_DATE_RE = re.compile(r"\b(\d{4})-(\d{1,2})-(\d{1,2})\b")
_NUMERIC_DATE_RE = re.compile(r"\b(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})\b")
_DMY_MONTH_RE = re.compile(
    rf"\b(\d{{1,2}})(?:st|nd|rd|th)?(?:\s+of)?\s+({_MONTH_PATTERN})\.?(?:,?\s+(\d{{4}}))?\b",
    re.IGNORECASE,
)
_MDY_MONTH_RE = re.compile(
    rf"\b({_MONTH_PATTERN})\.?\s+(\d{{1,2}})(?:st|nd|rd|th)?(?:,?\s+(\d{{4}}))?\b",
    re.IGNORECASE,
)
_MONTH_YEAR_RE = re.compile(
    rf"\b(?:in\s+)?({_MONTH_PATTERN})\.?\s+(\d{{4}})\b",
    re.IGNORECASE,
)
_GENERIC_SPEAKER_RE = re.compile(r"^(?:speaker(?:\s+|_)\d+|unknown)$", re.IGNORECASE)


def _safe_iso_date(year: int, month: int, day: int) -> Optional[str]:
    try:
        return date(year, month, day).isoformat()
    except ValueError:
        return None


def _resolve_year_for_month_day(
    month: int,
    day: int,
    available_dates: Set[str],
    today: date,
) -> Optional[str]:
    suffix = f"-{month:02d}-{day:02d}"
    matching = sorted((d for d in available_dates if d.endswith(suffix)), reverse=True)
    if matching:
        return matching[0]
    return _safe_iso_date(today.year, month, day)


def _strip_spans(text: str, spans: Sequence[Tuple[int, int]]) -> str:
    if not spans:
        return text
    chars = list(text)
    for start, end in spans:
        for idx in range(max(0, start), min(len(chars), end)):
            chars[idx] = " "
    return re.sub(r"\s+", " ", "".join(chars)).strip()


def parse_temporal_constraints(
    question: str,
    available_dates: Sequence[str],
    *,
    now: Optional[date | datetime] = None,
) -> Dict[str, Any]:
    """Parse explicit and relative dates deterministically against indexed dates."""
    raw = str(question or "")
    today = (
        now.date()
        if isinstance(now, datetime)
        else (now if isinstance(now, date) else datetime.now(timezone.utc).date())
    )
    date_set = {str(d)[:10] for d in available_dates if str(d or "").strip()}
    spans: List[Tuple[int, int]] = []
    candidate_dates: List[str] = []
    date_from: Optional[str] = None
    date_to: Optional[str] = None
    detected_label: Optional[str] = None
    latest_only = False
    recent_hint = False

    def add_span(match: re.Match[str]) -> None:
        spans.append((match.start(), match.end()))

    # 1. Explicit YYYY-MM-DD
    for match in _ISO_DATE_RE.finditer(raw):
        iso = _safe_iso_date(int(match.group(1)), int(match.group(2)), int(match.group(3)))
        if iso:
            candidate_dates.append(iso)
            add_span(match)

    # 2. Numeric DD/MM/YYYY or MM/DD/YYYY disambiguated against indexed_meetings
    for match in _NUMERIC_DATE_RE.finditer(raw):
        first = int(match.group(1))
        second = int(match.group(2))
        year = int(match.group(3))
        dmy = _safe_iso_date(year, second, first)
        mdy = _safe_iso_date(year, first, second)
        if not dmy and not mdy:
            continue
        add_span(match)
        if dmy and mdy and dmy != mdy:
            dmy_exists = dmy in date_set
            mdy_exists = mdy in date_set
            if dmy_exists and not mdy_exists:
                candidate_dates.append(dmy)
            elif mdy_exists and not dmy_exists:
                candidate_dates.append(mdy)
            else:
                candidate_dates.extend([dmy, mdy])
        else:
            candidate_dates.append(dmy or mdy)  # type: ignore[arg-type]

    # 3. Month-name dates ("5 Sep 2026", "Sep 5, 2026")
    for match in _DMY_MONTH_RE.finditer(raw):
        day = int(match.group(1))
        month = _MONTH_MAP.get(match.group(2).lower())
        year = int(match.group(3)) if match.group(3) else None
        if not month:
            continue
        iso = _safe_iso_date(year, month, day) if year else _resolve_year_for_month_day(month, day, date_set, today)
        if iso:
            candidate_dates.append(iso)
            add_span(match)

    for match in _MDY_MONTH_RE.finditer(raw):
        month = _MONTH_MAP.get(match.group(1).lower())
        day = int(match.group(2))
        year = int(match.group(3)) if match.group(3) else None
        if not month:
            continue
        iso = _safe_iso_date(year, month, day) if year else _resolve_year_for_month_day(month, day, date_set, today)
        if iso:
            candidate_dates.append(iso)
            add_span(match)

    # 4. Month + Year ("September 2026") when no specific day matched inside that span
    if not candidate_dates:
        for match in _MONTH_YEAR_RE.finditer(raw):
            month = _MONTH_MAP.get(match.group(1).lower())
            year = int(match.group(2))
            if not month:
                continue
            last_day = calendar.monthrange(year, month)[1]
            date_from = date(year, month, 1).isoformat()
            date_to = date(year, month, last_day).isoformat()
            detected_label = f"{date_from} – {date_to}"
            add_span(match)
            break

    candidate_dates = list(dict.fromkeys(candidate_dates))
    if candidate_dates:
        date_from = min(candidate_dates)
        date_to = max(candidate_dates)
        detected_label = " / ".join(candidate_dates)

    # 5. Relative phrases when no explicit date was supplied
    if not candidate_dates and not date_from:
        rel_patterns: List[Tuple[re.Pattern[str], str]] = [
            (re.compile(r"\btoday\b", re.IGNORECASE), "today"),
            (re.compile(r"\byesterday\b", re.IGNORECASE), "yesterday"),
            (re.compile(r"\bthis\s+week\b", re.IGNORECASE), "this_week"),
            (re.compile(r"\b(?:past\s+week|last\s+7\s+days|past\s+7\s+days)\b", re.IGNORECASE), "past_7d"),
            (re.compile(r"\blast\s+week\b", re.IGNORECASE), "last_week"),
            (re.compile(r"\b(?:most\s+recent|latest)\b", re.IGNORECASE), "latest"),
            (re.compile(r"\brecent(?:ly)?\b", re.IGNORECASE), "recent"),
        ]
        for pattern, kind in rel_patterns:
            m = pattern.search(raw)
            if not m:
                continue
            add_span(m)
            if kind == "today":
                date_from = date_to = today.isoformat()
                detected_label = date_from
            elif kind == "yesterday":
                yday = (today - timedelta(days=1)).isoformat()
                date_from = date_to = yday
                detected_label = yday
            elif kind == "this_week":
                monday = today - timedelta(days=today.weekday())
                date_from = monday.isoformat()
                date_to = today.isoformat()
                detected_label = f"{date_from} – {date_to}"
            elif kind == "past_7d":
                date_from = (today - timedelta(days=7)).isoformat()
                date_to = today.isoformat()
                detected_label = f"{date_from} – {date_to}"
            elif kind == "last_week":
                prev_mon = today - timedelta(days=today.weekday() + 7)
                prev_sun = today - timedelta(days=today.weekday() + 1)
                date_from = prev_mon.isoformat()
                date_to = prev_sun.isoformat()
                detected_label = f"{date_from} – {date_to}"
            elif kind == "latest":
                latest_only = True
            elif kind == "recent":
                recent_hint = True
            break

    return {
        "dateFrom": date_from,
        "dateTo": date_to,
        "candidateDates": candidate_dates,
        "latestOnly": latest_only,
        "recentHint": recent_hint,
        "strippedQuestion": _strip_spans(raw, spans),
        "detectedLabel": detected_label,
    }


def _is_generic_token(token: str) -> bool:
    cf = token.casefold()
    if cf in _QUESTION_STOPWORDS or cf in _GENERIC_TITLE_TOKENS:
        return True
    if token.isdigit():
        return True
    return False


def match_entities(
    question: str,
    headers: Sequence[Dict[str, Any]],
) -> Dict[str, Any]:
    """Pre-match recording titles, non-generic speaker names, and canonical tags."""
    q_norm = " ".join(re.findall(r"[^\W_]+", str(question or ""), re.UNICODE)).casefold()
    q_tokens = {tok.casefold() for tok in extract_query_tokens(question) if not _is_generic_token(tok)}
    if not q_norm:
        return {
            "meetingIds": [],
            "strongMeetingIds": [],
            "matchedTokens": set(),
            "matchedTitles": [],
            "matchedSpeakers": [],
            "matchedTags": [],
        }

    matched_ids: List[str] = []
    exact_title_ids: List[str] = []
    strong_ids: List[str] = []
    matched_tokens: Set[str] = set()
    matched_titles: List[str] = []
    matched_speakers: List[str] = []
    matched_tags: List[str] = []

    for header in headers:
        mid = str(header.get("meetingId") or "")
        if not mid:
            continue
        title = str(header.get("title") or "")
        raw_title_tokens = extract_query_tokens(title)
        title_tokens = [tok for tok in raw_title_tokens if not _is_generic_token(tok)]
        title_phrase = " ".join(title_tokens).casefold()
        full_title_phrase = " ".join(raw_title_tokens).casefold()
        distinctive_title_tokens = [tok for tok in title_tokens if len(tok) >= 3]

        is_title_match = False
        is_exact_title = False
        is_strong_title = False
        if (
            full_title_phrase
            and title_tokens
            and len(raw_title_tokens) >= 2
            and re.search(rf"\b{re.escape(full_title_phrase)}\b", q_norm)
        ):
            is_title_match = True
            is_exact_title = True
            is_strong_title = True
            matched_tokens.update(tok.casefold() for tok in raw_title_tokens)
        elif title_phrase and len(title_tokens) >= 2 and re.search(rf"\b{re.escape(title_phrase)}\b", q_norm):
            is_title_match = True
            is_strong_title = True
            matched_tokens.update(tok.casefold() for tok in title_tokens)
        elif distinctive_title_tokens:
            overlap = [tok.casefold() for tok in distinctive_title_tokens if tok.casefold() in q_tokens]
            if len(overlap) >= 2 or (len(distinctive_title_tokens) == 1 and len(overlap) == 1):
                is_title_match = True
                is_strong_title = len(overlap) >= 2
                matched_tokens.update(overlap)

        speaker_hit = False
        for speaker in header.get("speakers") or []:
            spk = str(speaker or "").strip()
            if not spk or _GENERIC_SPEAKER_RE.match(spk):
                continue
            spk_tokens = [tok.casefold() for tok in extract_query_tokens(spk) if len(tok) >= 2 and not _is_generic_token(tok)]
            if not spk_tokens:
                continue
            spk_phrase = " ".join(spk_tokens)
            if re.search(rf"\b{re.escape(spk_phrase)}\b", q_norm) or any(tok in q_tokens and len(tok) >= 3 for tok in spk_tokens):
                speaker_hit = True
                matched_speakers.append(spk)
                matched_tokens.update(tok for tok in spk_tokens if tok in q_tokens)

        tag_hit = False
        tag = str(header.get("tag") or "").strip().lower()
        if tag and tag in _TAG_ALIASES:
            for alias in _TAG_ALIASES[tag]:
                if re.search(rf"\b{re.escape(alias)}\b", q_norm):
                    tag_hit = True
                    matched_tags.append(tag)
                    matched_tokens.update(tok.casefold() for tok in extract_query_tokens(alias))
                    break

        if is_title_match or speaker_hit or tag_hit:
            matched_ids.append(mid)
            if is_exact_title:
                exact_title_ids.append(mid)
            if is_title_match:
                matched_titles.append(title)
            if is_strong_title or speaker_hit or tag_hit:
                strong_ids.append(mid)

    final_ids = exact_title_ids if exact_title_ids and not matched_speakers and not matched_tags else matched_ids
    final_strong_ids = exact_title_ids if exact_title_ids and not matched_speakers and not matched_tags else strong_ids

    return {
        "meetingIds": list(dict.fromkeys(final_ids)),
        "strongMeetingIds": list(dict.fromkeys(final_strong_ids)),
        "matchedTokens": matched_tokens,
        "matchedTitles": list(dict.fromkeys(matched_titles)),
        "matchedSpeakers": list(dict.fromkeys(matched_speakers)),
        "matchedTags": list(dict.fromkeys(matched_tags)),
    }


def normalize_scope(raw_scope: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    if raw_scope is None:
        return {"type": "all", "meetingIds": None, "dateFrom": None, "dateTo": None, "tags": []}

    if not isinstance(raw_scope, dict):
        raise ValueError("Invalid history scope.")
    if "type" not in raw_scope and ("meetingIds" in raw_scope or "meetingId" in raw_scope):
        raise ValueError("Missing history scope type.")
    scope_type = raw_scope.get("type", "all")
    if not isinstance(scope_type, str) or scope_type.strip().lower() not in (
        "all",
        "single_meeting",
        "selected_meetings",
        "none",
    ):
        raise ValueError("Invalid history scope type.")
    scope_type = scope_type.strip().lower()
    date_pattern = r"\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?"
    for key in ("dateFrom", "dateTo"):
        value = raw_scope.get(key)
        if value is not None:
            if not isinstance(value, str) or (value.strip() and not re.fullmatch(date_pattern, value.strip())):
                raise ValueError("Invalid history scope date.")
    raw_ids = raw_scope.get("meetingIds")
    if raw_ids is not None:
        if not isinstance(raw_ids, list) or any(not isinstance(item, str) or not item.strip() for item in raw_ids):
            raise ValueError("Invalid history scope meeting IDs.")
    meeting_id = raw_scope.get("meetingId")
    if meeting_id is not None and (not isinstance(meeting_id, str) or not meeting_id.strip()):
        raise ValueError("Invalid history scope meeting ID.")

    raw_tags = raw_scope.get("tags")
    cleaned_tags: List[str] = []
    if raw_tags is not None:
        if not isinstance(raw_tags, list):
            raise ValueError("Invalid history scope tags.")
        seen_tags = set()
        for item in raw_tags:
            if not isinstance(item, str) or not item.strip():
                raise ValueError("Invalid history scope tags.")
            try:
                normalized_tag = normalize_recording_tag(item, strict=True)
            except ValueError as exc:
                raise ValueError("Invalid history scope tags.") from exc
            if normalized_tag and normalized_tag not in seen_tags:
                seen_tags.add(normalized_tag)
                cleaned_tags.append(normalized_tag)

    if scope_type == "none":
        return {
            "type": "none",
            "meetingIds": [],
            "dateFrom": None,
            "dateTo": None,
            "tags": [],
        }

    cleaned_ids: Optional[List[str]] = None
    if scope_type in ("single_meeting", "selected_meetings"):
        ids: List[str] = []
        if isinstance(raw_ids, list):
            ids.extend(str(item).strip() for item in raw_ids if str(item or "").strip())
        if meeting_id is not None and str(meeting_id).strip():
            ids.append(str(meeting_id).strip())
        # Preserve caller order without duplicates.
        cleaned_ids = list(dict.fromkeys(ids))
        scope_type = "selected_meetings"
    else:
        scope_type = "all"

    date_from = str(raw_scope.get("dateFrom") or "").strip() or None
    date_to = str(raw_scope.get("dateTo") or "").strip() or None
    return {
        "type": scope_type,
        "meetingIds": cleaned_ids,
        "dateFrom": date_from,
        "dateTo": date_to,
        "tags": cleaned_tags,
    }
