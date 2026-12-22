"""Dates, ranges and "latest" in a Chat question. ``now`` is fixed or faked, never the real clock."""

from __future__ import annotations

import json
from datetime import date, datetime, timedelta, timezone

import pytest

from backend.history_qa import query_parsing
from backend.history_qa.query_parsing import parse_temporal_constraints
from backend.history_qa.retrieval import retrieve_evidence
from backend.transcription.captions import hash_transcript_text

TODAY = date(2026, 9, 16)  # a Wednesday


def _parse(question, available=(), now=TODAY):
    return parse_temporal_constraints(question, available, now=now)


@pytest.mark.parametrize(("question", "first", "last"), [
    ("What happened between 2026-09-05 and 2026-09-11?", "2026-09-05", "2026-09-11"),
    ("What happened from 2026-09-05 to 2026-09-11?", "2026-09-05", "2026-09-11"),
    ("What happened 2026-09-05 - 2026-09-11?", "2026-09-05", "2026-09-11"),
    ("What happened 2026-09-05–2026-09-11?", "2026-09-05", "2026-09-11"),
    ("What happened 2026-09-05-2026-09-11?", "2026-09-05", "2026-09-11"),
    ("Decisions from 5 September 2026 until 11 September 2026", "2026-09-05", "2026-09-11"),
    ("Decisions from 5 to 11 September 2026", "2026-09-05", "2026-09-11"),
    ("Decisions between the 5th and the 11th of September 2026", "2026-09-05", "2026-09-11"),
    ("Decisions 5-11 September 2026", "2026-09-05", "2026-09-11"),
    ("Decisions September 5-11, 2026", "2026-09-05", "2026-09-11"),
    ("Decisions Sep. 5 through Sep. 11", "2026-09-05", "2026-09-11"),
    ("Decisions from August to September 2026", "2026-08-01", "2026-09-30"),
    ("Decisions between August 2026 and 5 September 2026", "2026-08-01", "2026-09-05"),
    # Month and year boundaries.
    ("Decisions from 28 August to 2 September", "2026-08-28", "2026-09-02"),
    ("Decisions from 28 December to 3 January 2026", "2025-12-28", "2026-01-03"),
    ("Decisions from 28 December 2025 to 3 January", "2025-12-28", "2026-01-03"),
    ("Decisions from 28 December to 3 January", "2025-12-28", "2026-01-03"),
    ("Decisions from November to February", "2025-11-01", "2026-02-28"),
    ("Decisions from 20 to 25 September", "2025-09-20", "2025-09-25"),
    # The wrong way round.
    ("What happened from 2026-09-11 to 2026-09-05?", "2026-09-05", "2026-09-11"),
    ("Decisions between 11 September and 5 September", "2026-09-05", "2026-09-11"),
    ("Decisions from September to July 2026", "2026-07-01", "2026-09-30"),
    # Weekdays, today and yesterday.
    ("What was said from Monday to Wednesday?", "2026-09-14", "2026-09-16"),
    ("What was said Monday-Tuesday?", "2026-09-14", "2026-09-15"),
    ("What was said between Friday and Monday?", "2026-09-11", "2026-09-14"),
    ("What was said last week from Monday to Wednesday?", "2026-09-07", "2026-09-09"),
    ("What was said from Wednesday to Friday?", "2026-09-09", "2026-09-11"),
    ("What was said from Monday to today?", "2026-09-14", "2026-09-16"),
    ("What was said between 2026-09-05 and yesterday?", "2026-09-05", "2026-09-15"),
    # Numbers only: both dates are read the same way round.
    ("What happened 05/09/2026 - 11/09/2026?", "2026-09-05", "2026-09-11"),
    ("What happened 09/05/2026 - 09/11/2026?", "2026-09-05", "2026-09-11"),
    ("What happened from 25.08.2026 to 02.09.2026?", "2026-08-25", "2026-09-02"),
])
def test_a_range_reads_every_day(question, first, last):
    result = _parse(question)
    assert (result["dateFrom"], result["dateTo"], result["candidateDates"]) == (first, last, [])
    assert result["detectedLabel"] == f"{first} – {last}"
    words = result["strippedQuestion"].casefold().split()
    assert not {"between", "until", "through", "september", "monday"} & set(words)


def test_a_weekday_range_early_in_the_week():
    question = "What was said from Monday to Wednesday?"
    for today, first, last in (
        (date(2026, 9, 15), "2026-09-14", "2026-09-16"),  # Tuesday: this week so far
        (date(2026, 9, 14), "2026-09-07", "2026-09-09"),  # Monday: only the last one can be meant
        (date(2027, 1, 2), "2026-12-28", "2026-12-30"),
    ):
        result = _parse(question, now=today)
        assert (result["dateFrom"], result["dateTo"]) == (first, last)


def test_a_range_without_a_year_is_the_newest_one_with_recordings():
    question = "Decisions from 28 December to 3 January"
    assert _parse(question, ["2024-12-30", "2023-12-30"])["dateFrom"] == "2024-12-28"
    assert _parse(question, ["2025-12-30", "2024-12-30"])["dateFrom"] == "2025-12-28"
    assert _parse("from 27 to 29 February", ["2024-02-29"])["dateTo"] == "2024-02-29"


@pytest.mark.parametrize(("question", "dates"), [
    ("What happened on 2026-09-05 and 2026-09-11?", ["2026-09-05", "2026-09-11"]),
    ("Compare 5 September 2026 and 11 September 2026", ["2026-09-05", "2026-09-11"]),
    ("Was it 2026-09-05 or 2026-09-11?", ["2026-09-05", "2026-09-11"]),
    # A dash that is part of a date or a word is no range.
    ("What happened on 2026-12-01?", ["2026-12-01"]),
    ("What happened on 13-09-2026?", ["2026-09-13"]),
    ("Was the follow-up on 2026-12-01 well-planned?", ["2026-12-01"]),
    ("Top 5 - 2026-12-01", ["2026-12-01"]),
    ("Did 5 to 10 people come on 2026-12-01?", ["2026-12-01"]),
    ("Risks - 2026-12-01", ["2026-12-01"]),
])
def test_single_days_stay_single_days(question, dates):
    result = _parse(question)
    assert result["candidateDates"] == dates
    assert (result["dateFrom"], result["dateTo"]) == (min(dates), max(dates))


@pytest.mark.parametrize("question", [
    "Why was the launch moved from Monday to Wednesday?",
    "Who pushed the release from March to April?",
    "Which one-to-one was good?",
    "Who drove from 5 to 10?",
    "Is this from Mon or to Wed?",
    "Decisions from 30 to 31 February",
])
def test_words_that_are_no_period_do_not_limit_the_search(question):
    result = _parse(question)
    assert (result["dateFrom"], result["dateTo"], result["candidateDates"]) == (None, None, [])
    assert result["strippedQuestion"] == question


def test_a_range_and_another_day_leave_out_the_days_between():
    result = _parse(
        "What happened from 2026-09-01 to 2026-09-03 and on 2026-09-09?",
        ["2026-09-02T10:00:00", "2026-09-05T10:00:00", "2026-09-09T10:00:00"],
    )
    assert result["candidateDates"] == ["2026-09-01", "2026-09-02", "2026-09-03", "2026-09-09"]
    assert result["detectedLabel"] == "2026-09-01 – 2026-09-03 / 2026-09-09"


@pytest.mark.parametrize(("question", "limits"), [
    ("Summarize my latest recording", True), ("What did the most recent meeting decide?", True),
    ("Summarize the latest phone call", True), ("Summarize the latest voice note.", True),
    ("What is the latest on pilings?", False), ("What is the latest?", False), ("Any latest budget numbers?", False),
    ("Summarize my latest recordings", False), ("What was the latest meeting about pilings?", False),
])
def test_latest_limits_only_when_it_names_a_recording(question, limits):
    assert _parse(question)["latestOnly"] is limits


@pytest.mark.parametrize(("offset", "expected"), [(2, "2027-01-01"), (-9, "2026-12-31")])
def test_today_is_the_date_of_the_pc(monkeypatch, offset, expected):
    """Half an hour around New Year in UTC, on a PC in another time zone."""
    instant = datetime(2026, 12, 31, 23, 0, tzinfo=timezone.utc) if offset > 0 else datetime(
        2027, 1, 1, 1, 0, tzinfo=timezone.utc)

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            local = instant.astimezone(tz or timezone(timedelta(hours=offset)))
            return local if tz else local.replace(tzinfo=None)

    monkeypatch.setattr(query_parsing, "datetime", Clock)
    assert parse_temporal_constraints("What was said today?", [])["dateFrom"] == expected


# --- a library in which some recordings have no text ------------------------------------------------

HEADER = "# Audio Transcript\n\n**File:** a.opus\n**Language:** English\n\n---\n\n## Transcript\n\n"
SILENT = f"{HEADER}No speech transcribed.\n"
PLACEHOLDER = (
    "# Recording Awaiting Transcription\n\nThe recording was saved successfully, but a transcript is not available yet.\n"
)


def _library(root, recordings):
    folder = root / "recordings"
    folder.mkdir()
    records = []
    for meeting_id, when, text, more in recordings:
        path = folder / f"{meeting_id}_transcript.md"
        path.write_text(text, encoding="utf-8", newline="\n")
        records.append({"id": meeting_id, "title": f"Recording {meeting_id}", "date": when, "durationSeconds": 60,
                        "transcriptPath": str(path), "transcriptionStatus": "completed", **more})
    (folder / "meetings.json").write_text(json.dumps(records), encoding="utf-8")
    return folder, root / "index.sqlite"


def _said(text):
    return f"{HEADER}**[00:01 - 00:05]**\n{text}\n"


def _ask(library, question, **kwargs):
    result = retrieve_evidence(*library, question=question, now=TODAY, **kwargs)
    return list(dict.fromkeys(item["meetingId"] for item in result["evidence"])), result["searchedMeetingCount"], result


def test_latest_skips_recordings_without_text_and_the_count_leaves_them_out(tmp_path):
    summary = tmp_path / "recordings" / "silent_summary.md"
    library = _library(tmp_path, [
        ("waiting", "2026-09-16T09:00:00", PLACEHOLDER, {"transcriptionStatus": "pending"}),
        ("silent", "2026-09-15T09:00:00", SILENT, {"ai": {"summary": {
            "status": "completed", "markdownPath": str(summary), "sourceTranscriptHash": hash_transcript_text(SILENT)}}}),
        ("spoken", "2026-09-14T09:00:00", _said("The crane needs pilings."), {}),
        ("older", "2026-09-10T09:00:00", _said("The pilings were ordered."), {}),
        ("chat", "2026-09-08T09:00:00", _said("Chen explained caching."), {"tag": "interview"}),
    ])
    summary.write_text("# Summary\n\nThe file a.opus is in English.\n", encoding="utf-8")
    assert _ask(library, "Summarize my latest recording")[:2] == (["spoken"], 1)
    assert _ask(library, "Summarize my latest interview")[:2] == (["chat"], 1)
    assert _ask(library, "Summarize my latest call")[:2] == (["spoken"], 1)
    assert set(_ask(library, "What is the latest on pilings?")[0]) >= {"spoken", "older"}
    assert _ask(library, "What happened?")[1] == 3
    # Nothing was read for these days, so the count says how many were looked through.
    found, count, result = _ask(library, "What happened today?")
    assert (found, count, result["detectedDateFilter"]) == ([], 3, "2026-09-16")
    only_silent = {"type": "selected_meetings", "meetingIds": ["silent"]}
    assert _ask(library, "What happened?", scope=only_silent)[:2] == ([], 0)


def test_weekdays_and_months_that_belong_to_the_subject_do_not_hide_recordings(tmp_path):
    """"Open from Monday to Friday" is what was said. Without a subject the same words name a period."""
    library = _library(tmp_path, [
        ("ads", "2026-09-04T09:00:00", _said("The marketing campaign budget is forty thousand from January to March."), {}),
        ("shop", "2026-09-03T09:00:00", _said("The shop opening hours are nine to five from Monday to Friday."), {}),
        ("crane", "2026-09-15T09:00:00", _said("The crane needs pilings."), {}),
    ])
    for question, meeting_id in [
        ("What is the marketing campaign budget from January to March?", "ads"),
        ("What is the marketing campaign budget for January to March?", "ads"),
        ("What are the shop opening hours from Monday to Friday?", "shop"),
    ]:
        found, _count, result = _ask(library, question)
        assert meeting_id in found, question
        assert result["detectedDateFilter"] == "", question
    assert _ask(library, "What was said from Monday to Wednesday?")[:2] == (["crane"], 1)
    # A day, a year, today or "last week" names a period, whatever the subject is.
    for question in ("Which shop hours from 14 September to 16 September?", "Which shop hours from Monday to today?"):
        assert "shop" not in _ask(library, question)[0], question
    assert _ask(library, "Which shop hours from January 2026 to March 2026?")[2]["detectedDateFilter"]
    assert _ask(library, "Which shop hours last week from Monday to Friday?")[2]["detectedDateFilter"]


@pytest.mark.parametrize("recordings", [[], [("waiting", "2026-09-16T09:00:00", PLACEHOLDER, {})]])
@pytest.mark.parametrize("question", [
    "Summarize my latest recording", "What is the latest on pilings?", "What happened from Monday to Wednesday?",
])
def test_a_library_without_text(tmp_path, recordings, question):
    assert _ask(_library(tmp_path, recordings), question)[:2] == ([], 0)


def test_a_period_with_many_recordings_is_read_from_its_first_to_its_last_day(tmp_path):
    days = [date(2026, 8, 1) + timedelta(days=index) for index in range(30)]
    library = _library(tmp_path, [
        (f"d{day:%m%d}", f"{day}T09:00:00", _said(f"Report of {day:%d %B}."), {}) for day in days
    ])
    found, count, _ = _ask(library, "What happened between 2026-08-10 and 2026-08-15?")
    assert sorted(found) == ["d0810", "d0811", "d0812", "d0813", "d0814", "d0815"]
    assert count == 6
    found, count, _ = _ask(library, "What happened in August 2026?")
    assert (min(found), max(found)) == ("d0801", "d0830")
    assert count == len(found) == 16
