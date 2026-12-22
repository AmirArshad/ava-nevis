"""A fixed library and fixed questions, with the exact passages Chat is given for each today.

``retrieve_evidence`` decides which passages Chat sees by the order of its branches. This set
fails when a route, a passage or the order of the passages changes. After an intended change:

    python tests/python/test_retrieval_fixed_set.py --write

and read the diff of ``tests/fixtures/retrieval-fixed-set.json``.

``now`` is always passed in, dates are compared as text and rank numbers are left out, so the
result does not depend on the clock, the time zone or the SQLite build.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
import sys
import tempfile
from datetime import date
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if __name__ == "__main__":
    sys.path[:0] = [str(ROOT), str(ROOT / "backend")]

from backend.history_qa import retrieval
from backend.history_qa.retrieval import retrieve_evidence
from backend.transcription.captions import hash_transcript_text
from search.history_index import HistoryIndexBusyError, sync_history_index

EXPECTED = ROOT / "tests" / "fixtures" / "retrieval-fixed-set.json"
NOW = date(2026, 9, 16)


def _lines(speaker_lines, start=10, step=60, length=12):
    out = []
    for index, (speaker, text) in enumerate(speaker_lines):
        begin = start + index * step
        end = begin + length
        name = f" **{speaker}:**" if speaker else ""
        out.append(f"**[{begin // 60:02d}:{begin % 60:02d} - {end // 60:02d}:{end % 60:02d}]**{name}\n{text}\n")
    return "\n".join(out)


HARBOR = [
    ("Priya" if index % 2 else "Marcus", f"Harbor segment {index}: {text}")
    for index, text in enumerate(
        [
            "the crane foundation needs new pilings.",
            "divers inspected the eastern quay wall.",
            "corrosion was worst near the fuel berth.",
            "the insurer asked for fresh photographs.",
            "permits depend on the tidal survey.",
            "the tidal survey starts after the storm season.",
            "welding crews can only work at low water.",
            "the budget covers pilings but not dredging.",
            "dredging would add four months.",
            "the harbormaster prefers a phased closure.",
        ]
        * 5
    )
]

LIBRARY = [
    ("m_harbor", "Harbor Retrofit Survey", "2026-09-14T09:00:00", "interview", 3000.0, _lines(HARBOR), None),
    ("m_budget", "Quarterly Budget Council", "2026-09-11T10:00:00", "", 240.0, _lines([
        ("Alice", "The marketing budget grows by ten percent."),
        ("Bob", "Travel spending stays frozen until spring."),
        ("Alice", "Finance wants the budget signed before Friday."),
    ], step=15), "Budget council agreed to freeze travel and to grow marketing."),
    ("m_infra", "Kubernetes Ingress Review", "2026-09-10T09:00:00", "", 180.0, _lines([
        ("Alice", "We migrated kubernetes ingress controllers."),
        ("Chen", "Rollback took eleven minutes in the drill."),
    ]), None),
    ("m_podcast", "Lighthouse Stories", "2026-09-05T18:00:00", "podcast", 400.0, _lines([
        ("Marcus", "The lighthouse keeper logged every storm."),
        ("Nadia", "Her grandmother painted the lamp room green."),
        ("Marcus", "Fog signals replaced the bell in winter."),
    ]), None),
    ("m_untimed", "Garden Committee", "2026-08-20T12:00:00", "", 60.0,
     "Tomatoes failed because the irrigation timer broke.\n\nThe committee ordered a brass timer.\n",
     "Garden committee replaced the irrigation timer."),
    ("m_german", "Werkstatt Runde", "2026-08-02T08:00:00", "", 120.0, _lines([
        ("Jürgen", "Der Förderband Motor läuft zu heiß."),
        ("", "Ersatzteile kommen erst im Oktober."),
    ]), None),
    ("m_twin_a", "Atlas Launch Review", "2026-07-15T09:00:00", "", 120.0, _lines([
        ("Chen", "Atlas telemetry dropped during the launch window."),
    ]), None),
    ("m_twin_b", "Atlas Pricing Review", "2026-07-15T15:00:00", "", 120.0, _lines([
        ("Nadia", "Atlas pricing moves to yearly contracts."),
    ]), None),
    ("m_zephyr", "Zephyr Meeting", "2026-06-01T09:00:00", "", 120.0, _lines([
        ("", "The turbine blades arrived cracked."),
        ("", "A second supplier was invited."),
    ]), None),
]

ONLY = {"type": "selected_meetings"}


def _follow(last_question, *cited, **more):
    return {"lastQuestion": last_question, "lastCitedMeetingIds": list(cited), **more}


CASES = {
    # Scope and questions that search nothing.
    "scope none": ("What about the budget?", {"scope": {"type": "none"}}),
    "empty question": ("", {}),
    "only filler": ("What happened?", {}),
    "unknown topic": ("Was quantum submarine mentioned?", {}),
    # Dates.
    "iso date": ("What happened on 2026-09-10?", {}),
    "month": ("Which decisions came up in August 2026?", {}),
    "ambiguous numeric date": ("What was discussed on 05/09/2026?", {}),
    "yesterday has nothing": ("What did we decide yesterday?", {}),
    "last week": ("What was said about ingress last week?", {}),
    "this week": ("What was said this week?", {}),
    "latest": ("Summarize my latest recording", {}),
    "latest with a topic": ("What did the most recent recording say about pilings?", {"max_evidence_tokens": 900}),
    "recent is only a hint": ("What came up recently?", {}),
    "two dates leave out the days between": ("What happened on 2026-09-05 and 2026-09-11?", {}),
    "between two dates": ("What happened between 2026-09-05 and 2026-09-11?", {}),
    "from one date to another with a topic": (
        "What was said about the storm from 5 to 14 September 2026?", {"max_evidence_tokens": 900},
    ),
    "a dash between two dates": ("What happened 2026-09-05 - 2026-09-11?", {}),
    "weekdays": ("What was said from Monday to Wednesday?", {"max_evidence_blocks": 3}),
    "a period with more than three recordings": ("What happened between August and September 2026?", {}),
    "a topic in a period without it": ("Was the turbine named between 2026-09-05 and 2026-09-11?", {}),
    "the latest on a topic": ("What is the latest on the storm?", {"max_evidence_tokens": 900}),
    "the latest with a tag": ("Summarize the latest podcast", {}),
    "date outside the scope": (
        "What happened on 2026-09-10?", {"scope": {"type": "all", "dateFrom": "2026-09-11"}},
    ),
    "scope dates and question dates": (
        "What was said about ingress in September 2026?",
        {"scope": {"type": "all", "dateFrom": "2026-09-06", "dateTo": "2026-09-12"}, "max_evidence_blocks": 4},
    ),
    "scope with two dates": (
        "Was lighthouse or kubernetes on 2026-09-10 or 2026-09-05?", {"max_evidence_tokens": 250},
    ),
    # Entities.
    "title": ("Summarize the Quarterly Budget Council", {}),
    "speaker": ("What did Jürgen say?", {}),
    "speaker with topic": ("What did Alice say about the budget?", {}),
    "speaker over cap": ("What did Marcus say about storm logs?", {"max_evidence_tokens": 700}),
    "tag": ("What came up in the podcast?", {}),
    "strong and weak titles": ("Compare Atlas Launch Review with lighthouse", {}),
    "same day titles": ("Tell me about Atlas", {}),
    "many strong recordings": ("What did Alice, Marcus and Chen say about storm pricing?", {}),
    "weak title": ("Tell me about zephyr", {}),
    "weak title over cap": ("Tell me about zephyr", {"max_evidence_blocks": 1}),
    "tag scope": ("Which storm was logged?", {"scope": {"type": "all", "tags": ["podcast", "interview"]}}),
    # Routes.
    "topic in one recording": ("Was irrigation repaired?", {}),
    "topic in several recordings": ("Which storm or timer or budget was named?", {}),
    "topic in five recordings": ("Which of storm, timer, budget, kubernetes, motor or telemetry was named?", {}),
    "summary passages": ("Was anything said about travel freeze?", {}),
    "summary passages come after the transcript": ("Which timer?", {}),
    "summary passages come before the neighbours": ("Was marketing named?", {"max_evidence_blocks": 2}),
    "many passages of one recording": ("Which segment?", {}),
    "accents": ("Förderband Motor", {}),
    "single recording fits": (
        "Which walls did divers inspect?", {"scope": {**ONLY, "meetingIds": ["m_infra"]}},
    ),
    "single long recording": (
        "Which walls did divers inspect?",
        {"scope": {**ONLY, "meetingIds": ["m_harbor"]}, "max_evidence_tokens": 1500},
    ),
    "long recording overview": (
        "Give me the main points", {"scope": {**ONLY, "meetingIds": ["m_harbor"]}, "max_evidence_tokens": 1200},
    ),
    "overview of the newest recordings": ("Give me the main points", {}),
    "scope without recordings": ("Was the budget signed?", {"scope": {**ONLY, "meetingIds": ["gone"]}}),
    # Limits.
    "no blocks": ("Was the budget signed?", {"max_evidence_blocks": 0}),
    "negative blocks": ("Was the budget signed?", {"max_evidence_blocks": -3}),
    "two blocks": ("Which storm or timer or budget was named?", {"max_evidence_blocks": 2}),
    "two blocks overview": ("Give me the main points", {"max_evidence_blocks": 2}),
    "no tokens": ("Was the budget signed?", {"max_evidence_tokens": 0}),
    "few tokens": ("Which storm or timer or budget was named?", {"max_evidence_tokens": 200}),
    # Follow-ups.
    "pronoun follow-up": (
        "What did she say?", {"thread_context": _follow("What did Alice say about ingress?", "m_infra")},
    ),
    "follow-up with a new topic": (
        "What did she say about the budget?",
        {"thread_context": _follow("What did Alice say about ingress?", "m_infra")},
    ),
    "follow-up topic outside the cited recording": (
        "Did they mention irrigation?",
        {"thread_context": _follow("Which walls did divers inspect?", "m_harbor"), "max_evidence_tokens": 600},
    ),
    "follow-up without a cited recording": (
        "What did he say about that?", {"thread_context": _follow("What did Jürgen say about the motor?")},
    ),
    "follow-up names a title only in the last question": (
        "Is that really so?", {"thread_context": _follow("Was the Lighthouse Stories episode sad?")},
    ),
    "follow-up speaker comes from the last answer": (
        "What else did they say?",
        {"thread_context": _follow("Who painted something?", lastAssistantSummary="Nadia described a lamp room.")},
    ),
    "follow-up with named entities": (
        "Tell me more", {"thread_context": _follow("Go on", priorEntities=["Kubernetes"], speakers=["Chen"])},
    ),
    "follow-up without any hint": ("Tell me more", {"thread_context": {}}),
    "follow-up hint in lower case": (
        "Tell me more", {"thread_context": _follow("was the irrigation repaired?")},
    ),
    "entity beats the thread": (
        "What did Jürgen say about it?", {"thread_context": _follow("What about ingress?", "m_infra")},
    ),
    "entity and topic beat the thread": (
        "Tell me more about what Marcus said about the storm",
        {"thread_context": _follow("Was travel frozen?", "m_budget"), "max_evidence_tokens": 700},
    ),
    "date and topic beat the thread": (
        "Tell me more about fog on 2026-09-05",
        {"thread_context": _follow("Which lamp room was painted?", "m_podcast"), "max_evidence_blocks": 2},
    ),
    "the cited recording is searched first": (
        "What did they say about the storm?",
        {"thread_context": _follow("What about the bell?", "m_podcast"), "max_evidence_tokens": 900},
    ),
    "the speaker of the thread comes first": (
        "What did he say about pilings?",
        {"thread_context": _follow("What did Priya say?", "m_harbor"), "max_evidence_tokens": 900},
    ),
    "no hint gives an overview of the cited recording": (
        "What did she say?", {"thread_context": _follow("", "m_harbor"), "max_evidence_tokens": 900},
    ),
    "date beats the thread": (
        "What did they say on 2026-09-05?", {"thread_context": _follow("What about ingress?", "m_infra")},
    ),
    "deepen past cited passages": (
        "Tell me more",
        {
            "thread_context": _follow(
                "Which walls did divers inspect?", "m_harbor",
                lastCitedPassageKeys=["m_harbor:2", "m_harbor:3", "bad", "m_harbor:x"],
            ),
            "max_evidence_tokens": 1500,
        },
    ),
    "deepen with a topic": (
        "Tell me more about dredging",
        {"thread_context": _follow("Which walls did divers inspect?", "m_harbor"), "max_evidence_tokens": 900},
    ),
    "deepen across recordings": (
        "What else was said about the storm?",
        {
            "thread_context": _follow("Which storm was logged?", "m_harbor", "m_podcast"),
            "max_evidence_tokens": 1500,
        },
    ),
    "cited passages without words to search": (
        "Tell me more",
        {
            "thread_context": {"lastCitedPassageKeys": ["m_harbor:5"], "lastCitedMeetingIds": ["m_harbor"]},
            "max_evidence_tokens": 1200,
        },
    ),
    "cited passage that is gone falls back to an overview": (
        "Tell me more",
        {
            "thread_context": {"lastCitedPassageKeys": ["m_harbor:900"]},
            "max_evidence_tokens": 1200,
        },
    ),
    "cited passage that is gone falls back to the full text": (
        "Tell me more", {"thread_context": {"lastCitedPassageKeys": ["m_infra:900"]}},
    ),
    "pronoun with a cited passage only": (
        "Is it so?",
        {"thread_context": {"lastCitedPassageKeys": ["m_harbor:900"]}, "max_evidence_tokens": 900},
    ),
    "prior turn wins over the thread": (
        "What did she say?",
        {
            "thread_context": _follow("What about ingress?", "m_infra"),
            "prior_turn_context": _follow("What about the lighthouse?", "m_podcast"),
        },
    ),
    "prior turn inside the thread": (
        "What did she say?",
        {"thread_context": {"priorTurnContext": _follow("What about the lighthouse?", "m_podcast")}},
    ),
    "broken contexts are ignored": ("What did she say?", {"thread_context": "x", "prior_turn_context": "y"}),
}


# Titles of one telling word that is also a subject elsewhere, and a range of months as a subject.
TITLE_LIBRARY = [
    *LIBRARY,
    ("m_acme", "Acme Meeting", "2026-09-08T09:00:00", "", 200.0, _lines([
        ("Nadia", "The contract renewal was signed."),
        ("Chen", "Hiring starts after the summer."),
        ("Nadia", "The office gets a second hiring round."),
    ]), None),
    ("m_planning", "Quarterly Planning", "2026-09-09T09:00:00", "", 200.0, _lines([
        ("Bob", "The Acme budget doubles to forty thousand."),
        ("Nadia", "Acme wants the hiring plan first."),
        ("Bob", "The canteen budget stays the same."),
    ]), None),
    ("m_canteen", "Canteen Costs Round", "2026-08-25T09:00:00", "", 600.0, _lines([
        ("Priya", f"Budget line {index} of the canteen budget is for {item}.")
        for index, item in enumerate(["bread", "soup", "fruit", "milk", "rice", "beans", "cheese", "salad"])
    ]), None),
    ("m_lease", "Relocation Plan", "2026-07-20T09:00:00", "", 120.0, _lines([
        ("Alice", "The lease must cover the gap from March to April."),
        ("Alice", "The movers want a deposit."),
    ]), None),
]

TITLE_CASES = {
    "a title word is also the subject": ("What was the budget for Acme?", {}),
    "a title word is also the subject, few blocks": ("What was the budget for Acme?", {"max_evidence_blocks": 3}),
    "a title word is also the subject, in a period": ("What was the budget for Acme in September 2026?", {}),
    "a title word is also the subject, between dates": (
        "What was the Acme budget between 5 and 11 September 2026?", {"max_evidence_blocks": 2},
    ),
    "a title is meant": ("Tell me about the Acme meeting", {}),
    "a title is meant, in a period": ("What came up in the Acme meeting in September 2026?", {}),
    "a title is meant and it has the subject": ("What was said about the renewal in the Acme meeting?", {}),
    "a title is meant and the subject is elsewhere": ("Did the Acme meeting mention irrigation?", {}),
    "a title word is meant and it has the subject": ("Was the renewal signed with Acme?", {}),
    "a title word is meant and the subject is elsewhere": ("Was irrigation a subject with Acme?", {}),
    "a full title with a title word as the subject": (
        "What did Quarterly Planning say about Acme?", {"max_evidence_blocks": 2},
    ),
    "a full title and a title word": ("Compare Quarterly Planning with Acme on hiring", {}),
    "a speaker and a title word": ("What did Nadia say about Acme hiring?", {}),
    "a speaker and a title word without a subject": ("What did Nadia say about Acme?", {}),
    "a follow-up with a title word": (
        "Tell me more about Acme", {"thread_context": _follow("Which budget was named?", "m_canteen")},
    ),
    "a subject in a period": ("Which budget was named between 5 and 11 September 2026?", {}),
    "months that are the subject": ("What was said about the lease from March to April?", {}),
    # The same questions over everything.
    "months that are the subject, over everything": (
        "What was said about the lease from March to April?", {"ignore_period": True},
    ),
    "a subject in a period, over everything": (
        "Which budget was named between 5 and 11 September 2026?", {"ignore_period": True, "max_evidence_blocks": 5},
    ),
    "only a period, over everything": (
        "What happened between 5 and 11 September 2026?", {"ignore_period": True, "max_evidence_tokens": 900},
    ),
    "a period outside the only recording, over everything": (
        "What was agreed from March to April?", {"ignore_period": True, "scope": {**ONLY, "meetingIds": ["m_lease"]}},
    ),
    "a period next to the dates of the scope, over everything": (
        "Which budget was named in July 2026?",
        {"ignore_period": True, "scope": {"type": "all", "dateFrom": "2026-09-08", "dateTo": "2026-09-09"}},
    ),
    "a pronoun and a period after an answer, over everything": (
        "What did they say about the budget yesterday?",
        {"ignore_period": True, "thread_context": _follow("What about hiring?", "m_acme"), "max_evidence_blocks": 4},
    ),
    "no period to leave out": ("What was the budget for Acme?", {"ignore_period": True}),
}


def _build_library(root, meetings=LIBRARY):
    recordings = root / "recordings"
    recordings.mkdir(parents=True)
    records = []
    for meeting_id, title, when, tag, seconds, transcript, summary in meetings:
        audio = recordings / f"{meeting_id}.opus"
        audio.write_bytes(b"OggS")
        path = recordings / f"{meeting_id}_transcript.md"
        path.write_text(transcript, encoding="utf-8", newline="\n")
        record = {
            "id": meeting_id, "title": title, "date": when, "tag": tag or None, "durationSeconds": seconds,
            "language": "en", "audioPath": str(audio), "transcriptPath": str(path),
            "transcriptionStatus": "completed",
        }
        if summary:
            summary_path = recordings / f"{meeting_id}_summary.md"
            summary_path.write_text(f"# Summary\n\n{summary}\n", encoding="utf-8", newline="\n")
            record["ai"] = {"summary": {
                "status": "completed", "markdownPath": str(summary_path),
                "sourceTranscriptHash": hash_transcript_text(transcript),
            }}
        records.append(record)
    (recordings / "meetings.json").write_text(json.dumps(records), encoding="utf-8")
    index = root / "search" / "history-index.sqlite"
    sync_history_index(recordings, index)
    return recordings, index


@pytest.fixture(scope="module")
def library(tmp_path_factory):
    return _build_library(tmp_path_factory.mktemp("library"))


@pytest.fixture(scope="module")
def title_library(tmp_path_factory):
    return _build_library(tmp_path_factory.mktemp("title-library"), TITLE_LIBRARY)


def _ask(library, name, **changes):
    question, kwargs = {**CASES, **TITLE_CASES}[name]
    return retrieve_evidence(*library, question=question, **{"now": NOW, "sync": False, **kwargs, **changes})


def _digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]


def _summary(result):
    entities = result["matchedEntities"]
    return {
        **{key: value for key, value in result.items() if key not in ("evidence", "matchedEntities")},
        # The index lists the speakers of a recording in no fixed order.
        "matchedEntities": {**entities, "speakers": sorted(entities["speakers"])},
        "evidence": [
            f"{item['passageKey']} {item['kind']} {item['startSec']}-{item['endSec']} "
            f"{item['speaker'] or '-'} {_digest(item['text'])}"
            for item in result["evidence"]
        ],
    }


@pytest.mark.parametrize("name", CASES)
def test_the_question_gets_the_same_passages_in_the_same_order(library, name):
    expected = json.loads(EXPECTED.read_text(encoding="utf-8"))
    result = _ask(library, name)
    assert _summary(result) == expected[name]
    known = {meeting[0]: meeting for meeting in LIBRARY}
    for number, item in enumerate(result["evidence"], start=1):
        _id, title, when, tag, _seconds, transcript, _text = known[item["meetingId"]]
        assert item["evidenceId"] == f"E{number}"
        assert (item["meetingTitle"], item["meetingDate"], item["tag"]) == (title, when, tag)
        assert item["sourceTranscriptHash"] == hash_transcript_text(transcript)


@pytest.mark.parametrize("name", TITLE_CASES)
def test_a_question_with_a_title_word_gets_the_same_passages(title_library, name):
    assert _summary(_ask(title_library, name)) == json.loads(EXPECTED.read_text(encoding="utf-8"))[name]


def test_everything_is_the_scope_the_user_set(title_library):
    """Only the period of the question is left out. The dates and recordings of the scope stay."""
    def found(name):
        return {item["meetingId"] for item in _ask(title_library, name)["evidence"]}

    assert found("a period next to the dates of the scope, over everything") == {"m_acme", "m_planning"}
    assert found("a period outside the only recording, over everything") == {"m_lease"}
    assert found("months that are the subject") == set()
    assert found("months that are the subject, over everything") == {"m_lease"}
    assert "m_acme" not in found("a pronoun and a period after an answer, over everything")


def test_passages_that_name_the_subject_with_the_period_come_first(tmp_path):
    lines = [("Bob", f"The night rota needs change {index}.") for index in range(50)]
    lines.append(("Bob", "The night rota runs from Monday to Friday."))
    plan = ("m_rota", "Works Council", "2026-01-15T09:00:00", "", 3100.0, _lines(lines), None)
    built = _build_library(tmp_path, [*LIBRARY, plan])
    ask = {"question": "What about the night rota from Monday to Friday?", "now": NOW, "sync": False}
    everything = retrieve_evidence(*built, **ask, ignore_period=True)
    assert everything["evidence"][0]["text"] == "The night rota runs from Monday to Friday."
    assert len(everything["evidence"]) > 10
    assert everything["detectedDateFilter"] == ""
    limited = retrieve_evidence(*built, **ask)
    assert {item["meetingId"] for item in limited["evidence"]} == {"m_harbor"}
    assert limited["detectedDateFilter"] == "2026-09-14 \u2013 2026-09-18"


def test_the_expected_file_has_no_other_questions():
    assert list(json.loads(EXPECTED.read_text(encoding="utf-8"))) == [*CASES, *TITLE_CASES]


# --- branches that need a special index or search result ---------------------------------------------


def _hit(seq, **changes):
    return {"kind": "transcript", "seqIndex": seq, "startMs": seq * 100_000, "endMs": seq * 100_000 + 1000,
            "startSec": seq * 100, "endSec": seq * 100 + 1, "speaker": "Marcus", "text": f"text {seq}",
            "rank": 0.0, "matchedBody": True, **changes}


def _patch_search(monkeypatch, *responses):
    calls = []

    def search(_recordings, _index, **kwargs):
        calls.append(kwargs)
        return {"meetings": responses[min(len(calls), len(responses)) - 1]}

    monkeypatch.setattr(retrieval, "search_history_index", search)
    monkeypatch.setattr(retrieval, "_nearby_candidates", lambda *_args, **_kwargs: [])
    return calls


def test_hits_without_a_body_match_are_left_out_and_gaps_get_defaults(library, monkeypatch):
    _patch_search(monkeypatch, [{"meetingId": "m_harbor", "matches": [
        _hit(1, text="  "), _hit(2, text=None), _hit(3, kind="title"), _hit(4, matchedBody=False),
        _hit(5, kind=None, seqIndex=None, speaker=None, text=" kept "), _hit(6, matchedBody=None),
    ]}])
    result = _ask(library, "unknown topic")
    assert [(item["passageKey"], item["kind"], item["speaker"], item["text"]) for item in result["evidence"]] == [
        ("m_harbor:0", "transcript", "", "kept"), ("m_harbor:6", "transcript", "Marcus", "text 6"),
    ]
    assert {(item["meetingTitle"], item["meetingDate"], item["tag"]) for item in result["evidence"]} == {
        ("Untitled recording", "", ""),
    }


def test_the_search_gets_the_scope_and_is_repeated_with_a_larger_budget(library, monkeypatch):
    calls = _patch_search(monkeypatch, [{"meetingId": "m_infra", "matches": [_hit(1)]}])
    _ask(library, "unknown topic", scope={"type": "all", "dateFrom": "2026-09-01", "tags": []})
    shared = {
        "query": "quantum submarine", "limit": 12, "date_from": "2026-09-01", "date_to": None, "tags": None,
        "sync": False, "qa_stopwords": retrieval._CONVERSATIONAL_FOLLOW_UP_WORDS,
    }
    assert [{key: value for key, value in call.items() if key != "conn"} for call in calls] == [
        {**shared, "meeting_ids": None, "max_matches_per_meeting": 12},
        {**shared, "meeting_ids": ["m_infra"], "max_matches_per_meeting": 40},
    ]


def test_a_hit_from_an_unlisted_recording_does_not_repeat_the_search(library, monkeypatch):
    calls = _patch_search(monkeypatch, [{"meetingId": "not-listed", "matches": [_hit(1)]}])
    result = _ask(library, "unknown topic")
    assert len(calls) == 1
    assert [item["passageKey"] for item in result["evidence"]] == ["not-listed:1"]


@pytest.mark.parametrize(("recordings", "cap"), [(4, 20_000), (5, 18_000)])
def test_many_recordings_get_a_smaller_token_budget(library, monkeypatch, recordings, cap):
    _patch_search(monkeypatch, [{"meetingId": meeting[0], "matches": [_hit(1)]} for meeting in LIBRARY[:recordings]])
    caps = []
    real = retrieval._pack_evidence_items
    monkeypatch.setattr(
        retrieval, "_pack_evidence_items",
        lambda items, **kwargs: caps.append(kwargs["token_cap"]) or real(items, **kwargs),
    )
    assert len(_ask(library, "unknown topic")["evidence"]) == recordings
    assert caps == [cap]


def test_the_full_text_is_tried_once(library, monkeypatch):
    """The first try already has the cited recordings, so a second one could not find more."""
    tries = []

    def direct(_conn, headers, **kwargs):
        tries.append(([header["meetingId"] for header in headers], kwargs))
        return []

    monkeypatch.setattr(retrieval, "_retrieve_direct_evidence", direct)
    result = _ask(library, "cited passage that is gone falls back to the full text", max_evidence_blocks=7)
    assert result["retrievalMode"] == "overview"
    assert tries == [(["m_infra"], {"block_cap": 7, "token_cap": 20_000})]


@pytest.mark.parametrize(
    ("question", "mode", "created"),
    [("Give me the main points", "overview", False), ("Was the budget signed?", "targeted", True)],
)
def test_a_missing_index_without_sync(tmp_path, question, mode, created):
    """Only the search creates the index then, after the recordings were counted as none."""
    index = tmp_path / "none.sqlite"
    result = retrieve_evidence(tmp_path, index, question=question, sync=False, now=NOW)
    assert (result["retrievalMode"], result["evidence"], result["totalIndexedMeetings"]) == (mode, [], 0)
    assert index.exists() is created


class _Connection:
    """The real connection with a log of ``close``, which can be made to fail."""

    def __init__(self, conn, log, close_fails=False):
        self._conn, self._log, self._close_fails = conn, log, close_fails

    def __getattr__(self, name):
        return getattr(self._conn, name)

    def close(self):
        self._log.append("close")
        self._conn.close()
        if self._close_fails:
            raise sqlite3.OperationalError("close failed")


@pytest.fixture
def broken_index(library, monkeypatch):
    """The first ``failures`` reads fail with ``error``; the log has every open, close and rebuild."""
    def prepare(error, *, failures=1, close_fails=False):
        log = []
        left = [failures]
        real_open, real_connect = retrieval._ensure_synced_connection, retrieval._connect_sqlite
        real_headers = retrieval.list_indexed_meeting_headers

        def ensure(*args, **kwargs):
            log.append(("open", kwargs["perform_sync"]))
            return _Connection(real_open(*args, **kwargs)[0], log, close_fails), None

        def headers(conn, **kwargs):
            if left[0]:
                left[0] -= 1
                raise error
            return real_headers(conn, **kwargs)

        monkeypatch.setattr(retrieval, "_ensure_synced_connection", ensure)
        monkeypatch.setattr(
            retrieval, "_connect_sqlite",
            lambda path: log.append("reopen") or _Connection(real_connect(path), log, close_fails),
        )
        monkeypatch.setattr(retrieval, "rebuild_history_index", lambda *_args: log.append("rebuild"))
        monkeypatch.setattr(retrieval, "list_indexed_meeting_headers", headers)
        return log
    return prepare


@pytest.mark.parametrize("close_fails", [False, True])
def test_a_damaged_index_is_closed_rebuilt_and_asked_again(library, broken_index, close_fails):
    expected = json.loads(EXPECTED.read_text(encoding="utf-8"))
    log = broken_index(sqlite3.DatabaseError("malformed"), close_fails=close_fails)
    assert _summary(_ask(library, "title")) == expected["title"]
    assert log == [("open", False), "close", "rebuild", "reopen", "close"]


def test_an_index_that_stays_damaged_raises_and_is_closed(library, broken_index):
    log = broken_index(sqlite3.DatabaseError("malformed"), failures=2)
    with pytest.raises(sqlite3.DatabaseError, match="malformed"):
        _ask(library, "title")
    assert log == [("open", False), "close", "rebuild", "reopen", "close"]


def test_a_busy_index_is_not_rebuilt(library, broken_index):
    log = broken_index(HistoryIndexBusyError("in use"))
    with pytest.raises(HistoryIndexBusyError):
        _ask(library, "title")
    assert log == [("open", False), "close"]


def test_other_errors_only_close_the_connection(library, broken_index):
    log = broken_index(ValueError("bug"))
    with pytest.raises(ValueError, match="bug"):
        _ask(library, "title", sync=True)
    assert log == [("open", True), "close"]


if __name__ == "__main__":
    if sys.argv[1:] != ["--write"]:
        raise SystemExit(__doc__)
    with tempfile.TemporaryDirectory() as folder:
        built = _build_library(Path(folder))
        answers = {name: _summary(_ask(built, name)) for name in CASES}
        built = _build_library(Path(folder) / "titles", TITLE_LIBRARY)
        answers.update({name: _summary(_ask(built, name)) for name in TITLE_CASES})
    EXPECTED.write_text(json.dumps(answers, indent=1, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
