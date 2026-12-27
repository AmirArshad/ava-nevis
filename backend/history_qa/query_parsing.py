"""Dates, meeting and speaker names, tags and scope read from a History question."""

from __future__ import annotations

import calendar
import re
from datetime import date, datetime, timedelta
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
_WEEKDAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
_WEEKDAY_PATTERN = (
    r"mon(?:day)?|tue(?:s(?:day)?)?|wed(?:s|nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?"
)
# One end of a range. A bare day such as the 5 in "5-11 September" takes the month of the other end.
_RANGE_POINT_RE = re.compile(
    rf"""\b(?:
        (?P<year0>\d{{4}})-(?P<month0>\d{{1,2}})-(?P<day0>\d{{1,2}})
        | (?P<first>\d{{1,2}})[/.\-](?P<second>\d{{1,2}})[/.\-](?P<year4>\d{{4}})
        | (?P<day1>\d{{1,2}})(?:st|nd|rd|th)?(?:\s+of)?\s+(?P<month1>{_MONTH_PATTERN})\.?(?:,?\s+(?P<year1>\d{{4}}))?
        | (?P<month2>{_MONTH_PATTERN})\.?\s+(?P<day2>\d{{1,2}})(?:st|nd|rd|th)?(?:,?\s+(?P<year2>\d{{4}}))?
        | (?P<month3>{_MONTH_PATTERN})\.?(?:,?\s+(?P<year3>\d{{4}}))?
        | (?P<weekday>{_WEEKDAY_PATTERN})
        | (?P<near>today|yesterday)
        | (?P<bare>\d{{1,2}})(?:st|nd|rd|th)?(?:,?\s+(?P<year5>\d{{4}}))?
    )\b""",
    re.IGNORECASE | re.VERBOSE,
)
_RANGE_START_RE = re.compile(r"\b(from|between)\s+(?:the\s+)?$", re.IGNORECASE)
_RANGE_LINK_RE = re.compile(
    r"\.?,?\s*(?:[-\u2013\u2014]|\b(?:up\s+)?(?:to|until|till)\b|\b(?:through|thru)\b|\b(?P<both>and)\b)\s*(?:the\s+)?",
    re.IGNORECASE,
)
# "moved from March to April" tells what was said, not when.
_MOVED_RE = re.compile(
    r"\b(?:mov|shift|postpon|push|delay|reschedul|extend|bring|brought|slip)\w*\b[^.?!;]*$", re.IGNORECASE
)
_LATEST_RE = re.compile(r"\b(?:most\s+recent|latest)\b", re.IGNORECASE)
# Only a word for one recording, without a subject of its own, asks for the newest recording.
_LATEST_RECORDING_RE = re.compile(
    r"\b(?:most\s+recent|latest)\s+(?P<noun>(?:audio\s+)?recording|audio|meeting|transcript|session|conversation|"
    r"appointment|consultation|(?:phone\s+|support\s+)?call|interview|lecture|class|podcast|video|"
    r"voice[\s-]note|voice\s+memo|brainstorm|rehearsal)\b"
    r"(?!\s+(?:about|on|with|regarding|concerning|where|that|which)\b)",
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


def _month_range(
    start: Tuple[Optional[int], int, Optional[int]],
    end: Tuple[Optional[int], int, Optional[int]],
    available_dates: Set[str],
    today: date,
) -> Optional[Tuple[str, str]]:
    """First and last day between two (year or None, month, day or None)."""
    def bounds(first_year: int, last_year: int) -> Optional[Tuple[str, str]]:
        first, last = (first_year, *start[1:]), (last_year, *end[1:])
        if (first[0], first[1], first[2] or 1) > (last[0], last[1], last[2] or 31):
            first, last = last, first
        try:
            return (
                date(first[0], first[1], first[2] or 1).isoformat(),
                date(last[0], last[1], last[2] or calendar.monthrange(last[0], last[1])[1]).isoformat(),
            )
        except ValueError:
            return None

    # "28 December to 3 January" goes into the next year. "September to July" is written backwards.
    backwards = (start[1], start[2] or 1) > (end[1], end[2] or 31)
    new_year = int(backwards and start[1] != end[1] and (end[1] - start[1]) % 12 <= 6)
    if start[0] or end[0]:
        first_year = start[0] or end[0] - new_year
        return bounds(first_year, end[0] or first_year + new_year)
    years = [int(day[:4]) for day in available_dates if day[:4].isdigit()]
    ranges = [
        found for year in range(max([today.year, *years]), min([today.year - 8, *years]) - 1, -1)
        if (found := bounds(year, year + new_year))
    ]
    with_recordings = [found for found in ranges if any(found[0] <= day <= found[1] for day in available_dates)]
    begun = [found for found in ranges if found[0] <= today.isoformat()]
    return next(iter(with_recordings or begun), None)


def _day_range(first: re.Match[str], last: re.Match[str], today: date, last_week: bool) -> Optional[Tuple[str, str]]:
    """A range with a weekday in it. Recordings lie in the past, so it began before today."""
    def weekday(match: re.Match[str]) -> Optional[int]:
        return _WEEKDAYS.index(match["weekday"][:3].lower()) if match["weekday"] else None

    def day(match: re.Match[str]) -> Optional[date]:
        if match["near"]:
            return today - timedelta(days=match["near"].lower() == "yesterday")
        iso = _safe_iso_date(int(match["year0"]), int(match["month0"]), int(match["day0"])) if match["year0"] else None
        return date.fromisoformat(iso) if iso else None

    start_weekday, end_weekday = weekday(first), weekday(last)
    if start_weekday is None:
        start = day(first)
        if start is None:
            return None
        end = start + timedelta(days=(end_weekday - start.weekday()) % 7)
    else:
        anchor = today - timedelta(days=today.weekday() + 1) if last_week else today
        end = None if end_weekday is not None else day(last)
        if end_weekday is None and end is None:
            return None
        anchor = end or anchor
        start = anchor - timedelta(days=(anchor.weekday() - start_weekday) % 7)
        if end is None:
            end = start + timedelta(days=(end_weekday - start_weekday) % 7)
            if start == today < end:
                start, end = start - timedelta(days=7), end - timedelta(days=7)
    return start.isoformat(), end.isoformat()


def _resolve_range(
    first: re.Match[str],
    last: re.Match[str],
    available_dates: Set[str],
    today: date,
    last_week: bool,
) -> Optional[Tuple[str, str]]:
    if first["weekday"] or last["weekday"]:
        return _day_range(first, last, today, last_week)

    def parts(match: re.Match[str], other: re.Match[str], month_first: bool):
        """(year, month, day) of one end, or None when it is no date."""
        if match["near"]:
            day = today - timedelta(days=match["near"].lower() == "yesterday")
            return day.year, day.month, day.day
        if match["year4"]:
            month, day = (match["first"], match["second"]) if month_first else (match["second"], match["first"])
            return int(match["year4"]), int(month), int(day)
        if match["year0"]:
            return int(match["year0"]), int(match["month0"]), int(match["day0"])
        month = match["month1"] or match["month2"] or match["month3"]
        day = match["day1"] or match["day2"]
        if match["bare"]:
            month, day = other["month1"] if match is first else other["month2"], match["bare"]
        if not month:
            return None
        year = match["year1"] or match["year2"] or match["year3"] or match["year5"]
        return int(year) if year else None, _MONTH_MAP[month.lower()], int(day) if day else None

    ranges = []
    for month_first in (False, True):
        ends = parts(first, last, month_first), parts(last, first, month_first)
        if None in ends or any(not 1 <= end[1] <= 12 for end in ends):
            continue
        found = _month_range(*ends, available_dates, today)
        if found:
            ranges.append(found)
    # 05/09 - 11/09 reads both ways: take the one with recordings, then the shorter one.
    return min(ranges, default=None, key=lambda found: (
        not any(found[0] <= day <= found[1] for day in available_dates),
        date.fromisoformat(found[1]) - date.fromisoformat(found[0]),
    ))


def _find_ranges(
    raw: str, available_dates: Set[str], today: date
) -> List[Tuple[Tuple[int, int], Tuple[str, str]]]:
    """Every "between A and B", "from A to B" and "A - B" of dates, with its place in the question."""
    last_week = bool(re.search(r"\blast\s+week\b", raw, re.IGNORECASE))
    points = list(_RANGE_POINT_RE.finditer(raw))
    ranges = []
    index = 0
    while index + 1 < len(points):
        first, last = points[index], points[index + 1]
        index += 1
        link = _RANGE_LINK_RE.fullmatch(raw, first.end(), last.start())
        start = _RANGE_START_RE.search(raw[:first.start()])
        word = start.group(1).lower() if start else ""
        if not link or (link["both"] and word != "between"):
            continue
        named_only = any(point["weekday"] or point["near"] or point["month3"] for point in (first, last))
        if named_only and word == "from" and _MOVED_RE.search(raw[:start.start()]):
            continue
        found = _resolve_range(first, last, available_dates, today, last_week)
        if found:
            ranges.append(((start.start() if start else first.start(), last.end()), found))
            index += 1
    return ranges


def pick_latest(headers: Sequence[Dict[str, Any]], noun: str) -> List[Dict[str, Any]]:
    """The newest recording, or the newest with the tag that ``noun`` names. ``headers`` are newest first."""
    word = " ".join(noun.lower().split())
    tagged = [header for header in headers if word in _TAG_ALIASES.get(str(header.get("tag") or "").lower(), ())]
    return list((tagged or headers)[:1])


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
        else (now if isinstance(now, date) else datetime.now().date())
    )
    date_set = {str(d)[:10] for d in available_dates if str(d or "").strip()}
    spans: List[Tuple[int, int]] = []
    candidate_dates: List[str] = []
    date_from: Optional[str] = None
    date_to: Optional[str] = None
    detected_label: Optional[str] = None
    latest_noun = ""
    recent_hint = False

    def add_span(match: re.Match[str]) -> None:
        spans.append((match.start(), match.end()))

    # 0. Ranges. Single dates are then read from the rest of the question.
    ranges = _find_ranges(raw, date_set, today)
    rest = raw
    for (start, end), _days in ranges:
        spans.append((start, end))
        rest = rest[:start] + " " * (end - start) + rest[end:]

    # 1. Explicit YYYY-MM-DD
    for match in _ISO_DATE_RE.finditer(rest):
        iso = _safe_iso_date(int(match.group(1)), int(match.group(2)), int(match.group(3)))
        if iso:
            candidate_dates.append(iso)
            add_span(match)

    # 2. Numeric DD/MM/YYYY or MM/DD/YYYY disambiguated against indexed_meetings
    for match in _NUMERIC_DATE_RE.finditer(rest):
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
    for match in _DMY_MONTH_RE.finditer(rest):
        day = int(match.group(1))
        month = _MONTH_MAP.get(match.group(2).lower())
        year = int(match.group(3)) if match.group(3) else None
        if not month:
            continue
        iso = _safe_iso_date(year, month, day) if year else _resolve_year_for_month_day(month, day, date_set, today)
        if iso:
            candidate_dates.append(iso)
            add_span(match)

    for match in _MDY_MONTH_RE.finditer(rest):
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
    if not candidate_dates and not ranges:
        for match in _MONTH_YEAR_RE.finditer(raw):
            month = _MONTH_MAP.get(match.group(1).lower())
            year = int(match.group(2))
            if not month or not year:
                continue
            last_day = calendar.monthrange(year, month)[1]
            date_from = date(year, month, 1).isoformat()
            date_to = date(year, month, last_day).isoformat()
            detected_label = f"{date_from} – {date_to}"
            add_span(match)
            break

    candidate_dates = list(dict.fromkeys(candidate_dates))
    if candidate_dates or ranges:
        detected_label = " / ".join([*(f"{first} – {last}" for _span, (first, last) in ranges), *candidate_dates])
        days = [*candidate_dates, *(day for _span, found in ranges for day in found)]
        date_from = min(days)
        date_to = max(days)
        if ranges and (candidate_dates or len(ranges) > 1):
            # The days between the parts were not asked for.
            candidate_dates = sorted({
                *days, *(day for day in date_set for _span, (first, last) in ranges if first <= day <= last),
            })

    # 5. Relative phrases when no explicit date was supplied
    if not candidate_dates and not date_from:
        rel_patterns: List[Tuple[re.Pattern[str], str]] = [
            (re.compile(r"\btoday\b", re.IGNORECASE), "today"),
            (re.compile(r"\byesterday\b", re.IGNORECASE), "yesterday"),
            (re.compile(r"\bthis\s+week\b", re.IGNORECASE), "this_week"),
            (re.compile(r"\b(?:past\s+week|last\s+7\s+days|past\s+7\s+days)\b", re.IGNORECASE), "past_7d"),
            (re.compile(r"\blast\s+week\b", re.IGNORECASE), "last_week"),
            (re.compile(r"\bthis\s+month\b", re.IGNORECASE), "this_month"),
            (re.compile(r"\blast\s+month\b", re.IGNORECASE), "last_month"),
            (re.compile(r"\bthis\s+year\b", re.IGNORECASE), "this_year"),
            (re.compile(r"\blast\s+year\b", re.IGNORECASE), "last_year"),
            (_LATEST_RECORDING_RE, "latest"),
            (_LATEST_RE, "recent"),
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
            elif kind in ("this_month", "this_year"):
                first = today.replace(day=1) if kind == "this_month" else date(today.year, 1, 1)
                date_from = first.isoformat()
                date_to = today.isoformat()
                detected_label = f"{date_from} – {date_to}"
            elif kind == "last_month":
                last_day = today.replace(day=1) - timedelta(days=1)
                date_from = last_day.replace(day=1).isoformat()
                date_to = last_day.isoformat()
                detected_label = f"{date_from} – {date_to}"
            elif kind == "last_year":
                date_from = date(today.year - 1, 1, 1).isoformat()
                date_to = date(today.year - 1, 12, 31).isoformat()
                detected_label = f"{date_from} – {date_to}"
            elif kind == "latest":
                latest_noun = m["noun"]
            elif kind == "recent":
                recent_hint = True
            break

    return {
        "dateFrom": date_from,
        "dateTo": date_to,
        "candidateDates": candidate_dates,
        "latestOnly": bool(latest_noun),
        "latestNoun": latest_noun,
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
            "weakTitleTokens": set(),
            "matchedTitles": [],
            "matchedSpeakers": [],
            "matchedTags": [],
        }

    matched_ids: List[str] = []
    exact_title_ids: List[str] = []
    strong_ids: List[str] = []
    matched_tokens: Set[str] = set()
    weak_title_tokens: Set[str] = set()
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
                (matched_tokens if is_strong_title else weak_title_tokens).update(overlap)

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

    only_exact_titles = bool(exact_title_ids) and not matched_speakers and not matched_tags
    # One title word can also be the subject of the question. Next to a full title it is nothing else.
    weak_title_tokens = set() if only_exact_titles else weak_title_tokens - matched_tokens
    final_ids = exact_title_ids if only_exact_titles else matched_ids
    final_strong_ids = exact_title_ids if only_exact_titles else strong_ids

    return {
        "meetingIds": list(dict.fromkeys(final_ids)),
        "strongMeetingIds": list(dict.fromkeys(final_strong_ids)),
        "matchedTokens": matched_tokens,
        "weakTitleTokens": weak_title_tokens,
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
