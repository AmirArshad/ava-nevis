import json
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path

import pytest

from backend.meeting_manager import MeetingManager
from backend.search.history_index import (
    HistoryIndexBusyError,
    INDEX_SCHEMA_VERSION,
    build_fts5_query,
    extract_query_tokens,
    get_history_index_status,
    rebuild_history_index,
    search_history_index,
    snippet_text_to_parts,
    sync_history_index,
)
from backend.transcription import captions as transcript_captions


ROOT = Path(__file__).resolve().parents[2]


def _seed_meeting(
    recordings_dir: Path,
    *,
    meeting_id: str,
    title: str,
    date_iso: str,
    transcript_md: str,
    duration: str = "03:00",
    duration_seconds: float = 180.0,
    language: str = "en",
    cues=None,
    summary_md: str = "",
    summary_hash_override: str = "",
    transcription_status: str = "completed",
) -> dict:
    recordings_dir.mkdir(parents=True, exist_ok=True)
    stem = meeting_id
    audio_path = recordings_dir / f"{stem}.opus"
    audio_path.write_bytes(b"OggS-fake-audio")

    transcript_path = recordings_dir / f"{stem}_transcript.md"
    transcript_path.write_text(transcript_md, encoding="utf-8")

    transcript_hash = transcript_captions.hash_transcript_text(transcript_md)

    captions_path = None
    if cues is not None:
        captions_file = recordings_dir / f"{stem}.captions.json"
        payload = transcript_captions.build_captions_payload(
            cues=cues,
            source_transcript_hash=transcript_hash,
            engine="faster-whisper",
        )
        captions_file.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        captions_path = str(captions_file)

    summary_meta = None
    if summary_md:
        summary_file = recordings_dir / f"{stem}_summary.md"
        summary_file.write_text(summary_md, encoding="utf-8")
        summary_meta = {
            "status": "completed",
            "markdownPath": str(summary_file),
            "sourceTranscriptHash": summary_hash_override or transcript_hash,
            "modelId": "qwen3.5-9b-q4-k-m",
        }

    meetings_file = recordings_dir / "meetings.json"
    existing = json.loads(meetings_file.read_text(encoding="utf-8")) if meetings_file.exists() else []
    entry = {
        "id": meeting_id,
        "title": title,
        "date": date_iso,
        "duration": duration,
        "durationSeconds": duration_seconds,
        "language": language,
        "audioPath": str(audio_path),
        "transcriptPath": str(transcript_path),
        "transcriptionStatus": transcription_status,
        **({"captionsPath": captions_path} if captions_path else {}),
        **({"ai": {"summary": summary_meta}} if summary_meta else {}),
    }
    existing = [m for m in existing if m.get("id") != meeting_id]
    existing.append(entry)
    meetings_file.write_text(json.dumps(existing, indent=2), encoding="utf-8")
    return entry


def test_indexes_captions_passages_groups_cues_and_splits_on_speaker_change(tmp_path):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"

    cues = [
        {"id": 1, "startMs": 1_000, "endMs": 6_000, "speaker": "Alice", "text": "Let us review the telemetry rollout schedule."},
        {"id": 2, "startMs": 6_500, "endMs": 12_000, "speaker": "Alice", "text": "The alpha builds passed every latency budget."},
        {"id": 3, "startMs": 13_000, "endMs": 19_000, "speaker": "Alice", "text": "Storage quotas stay strictly inside userData."},
        {"id": 4, "startMs": 20_000, "endMs": 28_000, "speaker": "Bob", "text": "Wait, what about the GPU memory cap on CachyOS Linux?"},
    ]
    _seed_meeting(
        rec_dir,
        meeting_id="meeting_20261110_090000",
        title="Platform Engineering Sync",
        date_iso="2026-11-10T09:00:00",
        transcript_md="# Transcript\n\nPlaceholder text replaced by captions hash match.",
        cues=cues,
    )

    stats = sync_history_index(rec_dir, index_path)
    assert stats["totalMeetings"] == 1
    assert stats["syncedMeetings"] == 1

    conn = sqlite3.connect(str(index_path))
    conn.row_factory = sqlite3.Row
    transcript_rows = conn.execute(
        "SELECT speaker, start_ms, end_ms, text FROM passages WHERE kind='transcript' ORDER BY seq_index"
    ).fetchall()
    conn.close()

    # Alice cues (1s..19s, <25s) grouped into one passage; speaker change to Bob flushes new passage.
    assert len(transcript_rows) == 2
    assert transcript_rows[0]["speaker"] == "Alice"
    assert transcript_rows[0]["start_ms"] == 1_000
    assert transcript_rows[0]["end_ms"] == 19_000
    assert transcript_rows[1]["speaker"] == "Bob"
    assert transcript_rows[1]["start_ms"] == 20_000

    res = search_history_index(rec_dir, index_path, query="CachyOS")
    assert res["matchedMeetingCount"] == 1
    hit = res["meetings"][0]["bestPassage"]
    assert hit["startSec"] == 20.0
    assert hit["speaker"] == "Bob"
    assert any(p["match"] and "CachyOS" in p["text"] for p in hit["snippetParts"])


def test_search_uses_the_timings_of_an_engine_that_only_another_device_has(tmp_path):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    meeting = _seed_meeting(
        rec_dir, meeting_id="from_phone", title="Phone", date_iso="2026-11-10T09:00:00",
        transcript_md="# Transcript\n\nWe talked about the harbour.",
        cues=[{"startMs": 20_000, "endMs": 24_000, "text": "We talked about the harbour."}],
    )
    captions_file = Path(meeting["captionsPath"])
    payload = json.loads(captions_file.read_text(encoding="utf-8"))
    captions_file.write_text(json.dumps({**payload, "engine": "apple-speech"}), encoding="utf-8")

    sync_history_index(rec_dir, index_path)
    hit = search_history_index(rec_dir, index_path, query="harbour")["meetings"][0]["bestPassage"]
    assert hit["startSec"] == 20.0


def test_v2_markdown_and_untimed_markdown_and_placeholder_exclusion(tmp_path):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"

    _seed_meeting(
        rec_dir,
        meeting_id="meeting_v2",
        title="Roadmap Review",
        date_iso="2026-11-11T10:00:00",
        transcript_md=(
            "# Meeting Transcription\n\n---\n\n## Transcript\n\n"
            "**[02:15 - 02:40]** **Dana:**\n"
            "We finalized the quarterly procurement budget today.\n"
            "Follow-up signoff happens next Tuesday with finance.\n"
        ),
    )
    _seed_meeting(
        rec_dir,
        meeting_id="meeting_untimed",
        title="Quick Voice Note",
        date_iso="2026-11-12T10:00:00",
        transcript_md=(
            "# Meeting Transcription\n\n"
            "**File:** note.opus\n"
            "**Date:** 2026-11-12\n\n---\n\n"
            "Remember to double-check the microphone gain curve tomorrow.\n"
        ),
    )
    _seed_meeting(
        rec_dir,
        meeting_id="meeting_pending",
        title="Awaiting Audio",
        date_iso="2026-11-13T10:00:00",
        transcript_md=(
            "# Recording Awaiting Transcription\n\n"
            "The recording was saved successfully, but a transcript is not available yet.\n"
        ),
        transcription_status="pending",
    )

    sync_history_index(rec_dir, index_path)

    r1 = search_history_index(rec_dir, index_path, query="procurement budget")
    assert [m["meetingId"] for m in r1["meetings"]] == ["meeting_v2"]
    assert r1["meetings"][0]["bestPassage"]["startSec"] == 135.0
    assert r1["meetings"][0]["bestPassage"]["speaker"] == "Dana"
    assert "Tuesday" in r1["meetings"][0]["bestPassage"]["text"]

    r2 = search_history_index(rec_dir, index_path, query="microphone gain")
    assert [m["meetingId"] for m in r2["meetings"]] == ["meeting_untimed"]
    assert r2["meetings"][0]["bestPassage"]["startSec"] is None

    # Boilerplate placeholder text must never pollute search hits.
    r3 = search_history_index(rec_dir, index_path, query="saved successfully")
    assert all(m["meetingId"] != "meeting_pending" for m in r3["meetings"])


def test_summary_hash_gating_and_hard_delete_zero_hits(tmp_path):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"

    _seed_meeting(
        rec_dir,
        meeting_id="meeting_fresh_summary",
        title="Launch Checklist",
        date_iso="2026-11-14T10:00:00",
        transcript_md="**[00:10 - 00:25]**\nLet us walk through release items.\n",
        summary_md="# Summary\n\n**Model:** qwen\n\nMain deliverable is zephryx hardware certification.\n",
    )
    _seed_meeting(
        rec_dir,
        meeting_id="meeting_stale_summary",
        title="Old Sync",
        date_iso="2026-11-14T11:00:00",
        transcript_md="**[00:10 - 00:25]**\nNothing unusual discussed here.\n",
        summary_md="# Summary\n\nOrphaned mention of zephryx from old transcript.\n",
        summary_hash_override="sha256:0000000000000000000000000000000000000000000000000000000000000000",
    )

    sync_history_index(rec_dir, index_path)

    res = search_history_index(rec_dir, index_path, query="zephryx")
    assert [m["meetingId"] for m in res["meetings"]] == ["meeting_fresh_summary"]
    assert res["meetings"][0]["bestPassage"]["kind"] == "summary"

    # Hard-delete the meeting via MeetingManager and verify incremental sync leaves zero hits.
    manager = MeetingManager(recordings_dir=str(rec_dir))
    assert manager.delete_meeting("meeting_fresh_summary") is True

    stats = sync_history_index(rec_dir, index_path)
    assert stats["removedMeetings"] == 1
    after = search_history_index(rec_dir, index_path, query="zephryx")
    assert after["matchedMeetingCount"] == 0
    assert after["meetings"] == []


def test_corrupt_sqlite_file_triggers_atomic_rebuild(tmp_path):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"

    _seed_meeting(
        rec_dir,
        meeting_id="meeting_corrupt_test",
        title="Recovery Check",
        date_iso="2026-11-15T12:00:00",
        transcript_md="**[00:05 - 00:15]**\nQuantum espresso extraction notes.\n",
    )

    index_path.parent.mkdir(parents=True, exist_ok=True)
    index_path.write_bytes(b"NOT A VALID SQLITE DATABASE FILE AT ALL")

    before_status = get_history_index_status(rec_dir, index_path)
    assert before_status["exists"] is True
    assert before_status["valid"] is False

    res = search_history_index(rec_dir, index_path, query="espresso")
    assert res["matchedMeetingCount"] == 1
    assert res["meetings"][0]["meetingId"] == "meeting_corrupt_test"

    status = get_history_index_status(rec_dir, index_path)
    assert status["valid"] is True
    assert status["schemaVersion"] == INDEX_SCHEMA_VERSION
    assert status["dbSizeBytes"] > 0
    assert status["totalMeetings"] == 1


def test_fts5_injection_diacritics_non_latin_and_long_meeting_fairness(tmp_path):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"

    # Meeting A has 8 matching passages; Meeting B has 1 matching passage.
    # Asking for limit=2, max_matches_per_meeting=2 must return BOTH meetings instead of starving Meeting B.
    lines_a = "\n".join(
        f"**[00:{i:02d} - 00:{i + 2:02d}]**\nDiscussion item {i} about budgeting forecasts.\n"
        for i in range(1, 16, 2)
    )
    _seed_meeting(
        rec_dir,
        meeting_id="meeting_many",
        title="Café résumé planning",
        date_iso="2026-11-16T09:00:00",
        transcript_md=lines_a,
    )
    _seed_meeting(
        rec_dir,
        meeting_id="meeting_other",
        title="Tokyo Architecture",
        date_iso="2026-11-16T15:00:00",
        transcript_md="**[01:00 - 01:10]**\nApproved budgeting targets for नमस्ते and 東京プロジェクト release.\n",
    )

    rebuild_history_index(rec_dir, index_path)

    # FTS5 operator injection attempt should be safely quoted and not raise OperationalError.
    match_expr, _ = build_fts5_query('budgeting AND NOT OR * " () NEAR/3')
    assert "NEAR" in match_expr and '"' in match_expr

    res_fair = search_history_index(
        rec_dir,
        index_path,
        query="budgeting",
        limit=2,
        max_matches_per_meeting=2,
    )
    assert res_fair["matchedMeetingCount"] == 2
    assert {m["meetingId"] for m in res_fair["meetings"]} == {"meeting_many", "meeting_other"}
    assert all(len(m["matches"]) <= 2 for m in res_fair["meetings"])

    # Diacritics stripped in title search.
    res_diacritics = search_history_index(rec_dir, index_path, query="cafe resume")
    assert [m["meetingId"] for m in res_diacritics["meetings"]] == ["meeting_many"]

    # Non-Latin Devanagari + CJK fallback.
    res_hindi = search_history_index(rec_dir, index_path, query="नमस्ते")
    assert [m["meetingId"] for m in res_hindi["meetings"]] == ["meeting_other"]

    res_cjk = search_history_index(rec_dir, index_path, query="東京プロ")
    assert [m["meetingId"] for m in res_cjk["meetings"]] == ["meeting_other"]


def test_date_range_scope_and_cli_json_roundtrip(tmp_path):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"

    _seed_meeting(
        rec_dir,
        meeting_id="m_oct",
        title="October Sync",
        date_iso="2026-10-05T10:00:00",
        transcript_md="**[00:05 - 00:15]**\nAlpha milestone review.\n",
    )
    _seed_meeting(
        rec_dir,
        meeting_id="m_nov",
        title="November Sync",
        date_iso="2026-11-18T10:00:00",
        transcript_md="**[00:05 - 00:15]**\nAlpha milestone review.\n",
    )

    scoped = search_history_index(
        rec_dir,
        index_path,
        query="Alpha",
        date_from="2026-11-01",
        date_to="2026-11-30",
    )
    assert [m["meetingId"] for m in scoped["meetings"]] == ["m_nov"]

    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "search.cli",
            "--recordings-dir",
            str(rec_dir),
            "--index-path",
            str(index_path),
            "search",
            "--query",
            "Alpha",
        ],
        cwd=str(ROOT / "backend"),
        capture_output=True,
        text=True,
        check=True,
    )
    cli_payload = json.loads(proc.stdout)
    assert cli_payload["matchedMeetingCount"] == 2
    assert snippet_text_to_parts("\x01Alpha\x02 review") == [
        {"text": "Alpha", "match": True},
        {"text": " review", "match": False},
    ]


def test_unbound_summary_is_not_indexed(tmp_path):
    rec_dir = tmp_path / 'recordings'
    index_path = tmp_path / 'search' / 'history-index.sqlite'
    _seed_meeting(
        rec_dir,
        meeting_id='m_mismatched',
        title='Mismatched',
        date_iso='2026-11-10',
        transcript_md='ordinary transcript',
        summary_md='secretmismatchedsummary',
        summary_hash_override='sha256:badhash',
    )
    _seed_meeting(
        rec_dir,
        meeting_id='m_incomplete',
        title='Incomplete',
        date_iso='2026-11-10',
        transcript_md='ordinary transcript',
        summary_md='secretincompletesummary',
    )
    _seed_meeting(
        rec_dir,
        meeting_id='m_legacy_completed',
        title='Legacy Completed',
        date_iso='2026-11-10',
        transcript_md='ordinary transcript',
        summary_md='secretlegacysummary',
    )
    metadata = json.loads((rec_dir / 'meetings.json').read_text())
    del metadata[1]['ai']['summary']['sourceTranscriptHash']
    metadata[1]['ai']['summary']['status'] = 'failed'
    del metadata[2]['ai']['summary']['sourceTranscriptHash']
    (rec_dir / 'meetings.json').write_text(json.dumps(metadata))

    assert search_history_index(rec_dir, index_path, query='secretmismatchedsummary')['matchedMeetingCount'] == 0
    assert search_history_index(rec_dir, index_path, query='secretincompletesummary')['matchedMeetingCount'] == 0
    legacy_res = search_history_index(rec_dir, index_path, query='secretlegacysummary')
    assert [m['meetingId'] for m in legacy_res['meetings']] == ['m_legacy_completed']
    assert legacy_res['meetings'][0]['bestPassage']['kind'] == 'summary'


def test_schema_rebuild_from_v1_untimed_speakers_and_tag_sync(tmp_path):
    rec_dir = tmp_path / 'recordings'
    index_path = tmp_path / 'search' / 'history-index.sqlite'
    _seed_meeting(
        rec_dir,
        meeting_id='m_untimed_spk',
        title='Untimed Sync',
        date_iso='2026-11-19T09:00:00',
        transcript_md=(
            '# Audio Transcript\n\n'
            '**Alice:** Welcome everyone to the quarterly planning session.\n\n'
            '**Bob:** Let us review the shipping checklist next.\n'
        ),
    )

    # Seed an obsolete v1 SQLite database missing tag & speaker_names_hash columns.
    index_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(index_path))
    conn.executescript(
        """
        CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO index_meta (key, value) VALUES ('schema_version', '1');
        CREATE TABLE indexed_meetings (
            meeting_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            date_iso TEXT NOT NULL,
            duration_sec REAL NOT NULL,
            language TEXT NOT NULL,
            transcript_hash TEXT NOT NULL,
            summary_hash TEXT NOT NULL,
            captions_hash TEXT NOT NULL,
            title_hash TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE passages (
            passage_id INTEGER PRIMARY KEY AUTOINCREMENT,
            meeting_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            seq_index INTEGER NOT NULL,
            start_ms INTEGER,
            end_ms INTEGER,
            title TEXT NOT NULL,
            speaker TEXT NOT NULL,
            text TEXT NOT NULL,
            source_transcript_hash TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE passages_fts USING fts5(title, speaker, text, content='passages', content_rowid='passage_id');
        """
    )
    conn.commit()
    conn.close()

    stats = sync_history_index(rec_dir, index_path)
    assert stats['rebuilt'] is True
    assert stats['schemaVersion'] == INDEX_SCHEMA_VERSION
    assert INDEX_SCHEMA_VERSION != '1'

    res = search_history_index(rec_dir, index_path, query='quarterly planning')
    assert res['matchedMeetingCount'] == 1
    assert res['meetings'][0]['bestPassage']['speaker'] == 'Alice'

    # Updating tag in meetings.json incrementally re-syncs without full rebuild.
    metadata = json.loads((rec_dir / 'meetings.json').read_text())
    metadata[0]['tag'] = 'interview'
    (rec_dir / 'meetings.json').write_text(json.dumps(metadata))

    inc_stats = sync_history_index(rec_dir, index_path)
    assert inc_stats['rebuilt'] is False
    assert inc_stats['syncedMeetings'] == 1

    res_tagged = search_history_index(rec_dir, index_path, query='shipping checklist')
    assert res_tagged['meetings'][0]['tag'] == 'interview'
    assert res_tagged['meetings'][0]['bestPassage']['speaker'] == 'Bob'


def test_rebuild_refuses_live_wal_reader(tmp_path):
    rec_dir = tmp_path / 'recordings'
    index_path = tmp_path / 'search' / 'history-index.sqlite'
    sync_history_index(rec_dir, index_path)
    conn = sqlite3.connect(index_path)
    try:
        conn.execute('BEGIN')
        conn.execute('SELECT * FROM index_meta').fetchall()
        with pytest.raises(HistoryIndexBusyError):
            rebuild_history_index(rec_dir, index_path)
        assert index_path.exists()
    finally:
        conn.close()


def test_cli_reads_leading_hyphen_query_from_stdin(tmp_path):
    result = subprocess.run(
        [sys.executable, '-m', 'backend.search.cli', '--recordings-dir', str(tmp_path / 'recordings'),
         '--index-path', str(tmp_path / 'search' / 'history-index.sqlite'), 'search', '--stdin-json'],
        input=json.dumps({'query': '-private'}), text=True, capture_output=True, cwd=ROOT,
        env={**__import__('os').environ, 'PYTHONPATH': str(ROOT / 'backend')},
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)['query'] == '-private'


def test_mixed_untimed_speech_is_indexed_and_superseded_legacy_summary_excluded(tmp_path):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"

    # 1. Untimed labeled speech, continuation lines and unlabeled paragraphs.
    _seed_meeting(
        rec_dir,
        meeting_id="m_untimed_multi",
        title="Untimed Multi-Para",
        date_iso="2026-11-20T10:00:00",
        transcript_md=(
            "# Audio Transcript\n\n"
            "Opening paragraph on inventory.\n\n"
            "**Alice:** First paragraph by Alice about onboarding.\n"
            "Continuation about training.\n\n"
            "Second paragraph on quotas.\n\n"
            "---\n\n"
            "Third paragraph after divider with no speaker.\n\n"
            "**Dr. Li:** Closing remarks.\n"
        ),
    )

    # 2. Legacy completed summary without sourceTranscriptHash must be rejected when transcript was superseded.
    _seed_meeting(
        rec_dir,
        meeting_id="m_superseded_attempt",
        title="Retranscribed Attempt",
        date_iso="2026-11-20T11:00:00",
        transcript_md="Fresh transcript body.",
        summary_md="# Summary\n\nStaleAttemptSummarySecret from old transcription.\n",
    )
    _seed_meeting(
        rec_dir,
        meeting_id="m_superseded_path",
        title="Retranscribed Path",
        date_iso="2026-11-20T12:00:00",
        transcript_md="Fresh transcript body.",
        summary_md="# Summary\n\nStalePathSummarySecret from old transcription.\n",
    )
    metadata = json.loads((rec_dir / "meetings.json").read_text(encoding="utf-8"))
    for row in metadata:
        if row["id"] == "m_superseded_attempt":
            del row["ai"]["summary"]["sourceTranscriptHash"]
            row["transcriptionResult"] = {
                "schemaVersion": 1,
                "attemptId": "11111111-1111-4111-8111-111111111111",
                "engine": "whisper",
                "modelSize": "small",
                "language": "en",
                "device": "cpu",
                "computeType": "int8",
                "artifactRevision": None,
                "transcriptHash": None,
            }
        elif row["id"] == "m_superseded_path":
            del row["ai"]["summary"]["sourceTranscriptHash"]
            old_path = Path(row["transcriptPath"])
            new_path = rec_dir / "m_superseded_path.transcript-att3.md"
            new_path.write_text(old_path.read_text(encoding="utf-8"), encoding="utf-8")
            row["transcriptPath"] = str(new_path)
    (rec_dir / "meetings.json").write_text(json.dumps(metadata, indent=2), encoding="utf-8")

    sync_history_index(rec_dir, index_path)

    with closing(sqlite3.connect(index_path)) as conn, conn:
        conn.execute("UPDATE index_meta SET value = '2' WHERE key = 'schema_version'")
    assert sync_history_index(rec_dir, index_path)["rebuilt"] is True
    assert search_history_index(rec_dir, index_path, query="quotas")["meetings"][0]["meetingId"] == "m_untimed_multi"

    from backend.search.history_index import list_indexed_meeting_headers

    conn = sqlite3.connect(str(index_path))
    conn.row_factory = sqlite3.Row
    try:
        rows = conn.execute(
            "SELECT speaker, text FROM passages WHERE meeting_id = 'm_untimed_multi' AND kind = 'transcript' ORDER BY seq_index"
        ).fetchall()
        assert [(row["speaker"], row["text"]) for row in rows] == [
            ("", "Opening paragraph on inventory."),
            ("Alice", "First paragraph by Alice about onboarding. Continuation about training."),
            ("", "Second paragraph on quotas. Third paragraph after divider with no speaker."),
            ("Dr. Li", "Closing remarks."),
        ]

        headers = list_indexed_meeting_headers(conn, meeting_ids=["m_untimed_multi"])
        assert len(headers) == 1
        assert headers[0]["speakers"] == ["Alice", "Dr. Li"]
    finally:
        conn.close()

    assert search_history_index(rec_dir, index_path, query="StaleAttemptSummarySecret")["matchedMeetingCount"] == 0
    assert search_history_index(rec_dir, index_path, query="StalePathSummarySecret")["matchedMeetingCount"] == 0


def test_tags_filtering_cli_and_localized_summary_metadata_stripping(tmp_path):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"

    _seed_meeting(
        rec_dir,
        meeting_id="m_interview",
        title="Candidate Screen",
        date_iso="2026-11-10T09:00:00",
        transcript_md="**[00:10 - 00:20]** **Interviewer:**\nLet us discuss distributed consensus.\n",
        summary_md=(
            "# Resumo\n\n"
            "**Etiqueta:** Entrevista · **Perfil:** Equilibrado\n\n"
            "Candidato explicou consenso distribuído.\n"
        ),
    )
    _seed_meeting(
        rec_dir,
        meeting_id="m_lecture",
        title="Systems Class",
        date_iso="2026-11-12T09:00:00",
        transcript_md="**[00:10 - 00:20]** **Prof:**\nDistributed consensus guarantees safety under partitions.\n",
        summary_md=(
            "# Zusammenfassung\n\n"
            "**Kategorie:** Vorlesung / Studium · **Profil:** Ausgewogen\n\n"
            "Der Kurs behandelte verteilten Konsens.\n"
        ),
    )
    _seed_meeting(
        rec_dir,
        meeting_id="m_untagged",
        title="Quick Sync",
        date_iso="2026-11-14T09:00:00",
        transcript_md="**[00:10 - 00:20]** **Alice:**\nDistributed consensus notes.\n",
    )

    metadata = json.loads((rec_dir / "meetings.json").read_text(encoding="utf-8"))
    metadata[0]["tag"] = "interview"
    metadata[1]["tag"] = "lecture"
    (rec_dir / "meetings.json").write_text(json.dumps(metadata), encoding="utf-8")

    sync_history_index(rec_dir, index_path)

    # Filter by single and multiple tags
    res_single = search_history_index(rec_dir, index_path, query="consensus", tags=["interview"])
    assert [m["meetingId"] for m in res_single["meetings"]] == ["m_interview"]

    res_multi = search_history_index(rec_dir, index_path, query="consensus", tags=["interview", "lecture"])
    assert {m["meetingId"] for m in res_multi["meetings"]} == {"m_interview", "m_lecture"}

    # Localized Tag/Tipo metadata lines are stripped from summary passages
    conn = sqlite3.connect(str(index_path))
    conn.row_factory = sqlite3.Row
    try:
        rows = conn.execute(
            "SELECT meeting_id, text FROM passages WHERE kind = 'summary' ORDER BY meeting_id"
        ).fetchall()
        joined_by_id = {r["meeting_id"]: r["text"] for r in rows}
        assert "Etiqueta:" not in joined_by_id.get("m_interview", "")
        assert "Kategorie:" not in joined_by_id.get("m_lecture", "")
    finally:
        conn.close()

    # Incremental re-sync clears tag cleanly when tag is removed
    metadata[0]["tag"] = None
    (rec_dir / "meetings.json").write_text(json.dumps(metadata), encoding="utf-8")
    sync_stats = sync_history_index(rec_dir, index_path)
    assert sync_stats["syncedMeetings"] == 1
    res_after_clear = search_history_index(rec_dir, index_path, query="consensus", tags=["interview"])
    assert res_after_clear["matchedMeetingCount"] == 0

    # CLI --tags and --stdin-json tags filtering
    env = {**__import__("os").environ, "PYTHONPATH": str(ROOT / "backend")}
    cli_flag = subprocess.run(
        [
            sys.executable, "-m", "backend.search.cli",
            "--recordings-dir", str(rec_dir),
            "--index-path", str(index_path),
            "search", "--query", "consensus", "--tags", "lecture",
        ],
        text=True, capture_output=True, check=True, cwd=ROOT, env=env,
    )
    assert [m["meetingId"] for m in json.loads(cli_flag.stdout)["meetings"]] == ["m_lecture"]

    cli_stdin = subprocess.run(
        [
            sys.executable, "-m", "backend.search.cli",
            "--recordings-dir", str(rec_dir),
            "--index-path", str(index_path),
            "search", "--stdin-json",
        ],
        input=json.dumps({"query": "consensus", "tags": ["lecture"]}),
        text=True, capture_output=True, check=True, cwd=ROOT, env=env,
    )
    assert [m["meetingId"] for m in json.loads(cli_stdin.stdout)["meetings"]] == ["m_lecture"]


def test_rendered_summary_metadata_after_overview_is_not_indexed(tmp_path):
    from backend.summaries.summary_pipeline import render_summary_markdown

    rec_dir = tmp_path / 'recordings'
    index_path = tmp_path / 'index.sqlite'
    markdown = render_summary_markdown(
        {'summary': 'Overview contains unique content.', 'topics': [{'title': 'A topic'}]},
        {'tag': 'meeting', 'profile': 'balanced', 'model': 'Example', 'generatedAt': '2026-11-21T00:00:00Z'},
    )
    _seed_meeting(rec_dir, meeting_id='m1', title='Test', date_iso='2026-11-21',
                  transcript_md='Transcript text', summary_md=markdown)
    sync_history_index(rec_dir, index_path)
    with sqlite3.connect(index_path) as conn:
        text = ' '.join(row[0] for row in conn.execute("SELECT text FROM passages WHERE kind = 'summary'"))
    assert 'Overview contains unique content' in text
    for label in ('Tag:', 'Profile:', 'Model:', 'Generated:'):
        assert label not in text


def test_invalid_tags_rejected_even_without_query_tokens(tmp_path):
    for tags in ([''], ['lecture', '  '], 7, {'lecture': True}):
        with pytest.raises(ValueError):
            search_history_index(tmp_path, tmp_path / 'index', query='', tags=tags, sync=False)
    for tags in ([''], ['lecture', ''], 7, {'lecture': True}, None):
        proc = subprocess.run(
            [sys.executable, '-m', 'backend.search.cli', '--recordings-dir', str(tmp_path),
             '--index-path', str(tmp_path / 'index'), 'search', '--stdin-json'],
            input=json.dumps({'query': '', 'tags': tags}), text=True, capture_output=True, cwd=ROOT,
            env={**__import__('os').environ, 'PYTHONPATH': str(ROOT / 'backend')},
        )
        assert proc.returncode != 0
        assert 'Invalid recording tag' in proc.stderr


def test_speaker_name_overlay_reindexes_captions_and_markdown(tmp_path):
    rec_dir = tmp_path / 'recordings'
    index_path = tmp_path / 'search' / 'history-index.sqlite'
    for meeting_id, cues in [('timed', [{'id': 1, 'startMs': 0, 'endMs': 1000, 'speaker': 'Speaker 1', 'text': 'Hello there'}]), ('untimed', None)]:
        _seed_meeting(rec_dir, meeting_id=meeting_id, title=meeting_id, date_iso='2026-11-10', transcript_md='# Transcript\n\n**Speaker 1:** Hello there', cues=cues)
    sync_history_index(rec_dir, index_path)
    manager = MeetingManager(str(rec_dir))
    for meeting_id in ('timed', 'untimed'):
        manager.update_meeting(meeting_id, speaker_names={'Speaker 1': 'Alice'})
    stats = sync_history_index(rec_dir, index_path)
    assert stats['syncedMeetings'] == 2
    results = search_history_index(rec_dir, index_path, query='Alice')
    assert results['matchedMeetingCount'] == 2
    manager.update_meeting('timed', speaker_names={'Speaker 1': 'Bob'})
    assert sync_history_index(rec_dir, index_path)['syncedMeetings'] == 1
    assert search_history_index(rec_dir, index_path, query='Bob')['matchedMeetingCount'] == 1


def test_mixed_markdown_speaker_boundaries_overlays_and_highlighting(tmp_path):
    rec_dir = tmp_path / 'recordings'
    index_path = tmp_path / 'search' / 'history-index.sqlite'
    _seed_meeting(rec_dir, meeting_id='mixed', title='Mixed', date_iso='2026-11-10', transcript_md=(
        '**Speaker 1:** Before timing\n'
        '[00:01 - 00:03] **speaker 1:** Timed words\n'
        '[00:04 - 00:05] **Speaker 1:**\n'
        '**Speaker 2:** After timing\n'
        '[00:06 - 00:07] speaker_00: Final words\n'
        '[00:08 - 00:09]\n'
        '**Speaker 1:** Untimed after a bare timestamp\n'
    ))
    manager = MeetingManager(str(rec_dir))
    manager.update_meeting('mixed', speaker_names={'Speaker 1': 'Alice', 'Speaker 2': 'Bob', 'SPEAKER_00': 'Carol'})
    sync_history_index(rec_dir, index_path)
    with sqlite3.connect(index_path) as conn:
        rows = conn.execute("SELECT speaker, text, start_ms FROM passages WHERE kind='transcript' ORDER BY seq_index").fetchall()
    assert rows == [('Alice', 'Before timing', None), ('Alice', 'Timed words', 1000),
                    ('Bob', 'After timing', None), ('Carol', 'Final words', 6000),
                    ('Alice', 'Untimed after a bare timestamp', None)]
    hit = search_history_index(rec_dir, index_path, query='Bob')['meetings'][0]['bestPassage']
    assert hit['snippetParts'][0] == {'text': 'Bob', 'match': True}
    assert hit['snippetParts'][1] == {'text': ': ', 'match': False}
    assert 'After timing' in hit['excerpt']


def test_warm_noop_sync_is_o1_and_detects_external_file_and_metadata_edits(tmp_path, monkeypatch):
    import os
    import time
    from backend.search import index_sync as index_sync_module

    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"

    entry_a = _seed_meeting(
        rec_dir,
        meeting_id="m_alpha",
        title="Alpha Review",
        date_iso="2026-11-20T09:00:00",
        transcript_md="**[00:01 - 00:05]**\nOriginal alpha transcript content.\n",
    )
    _seed_meeting(
        rec_dir,
        meeting_id="m_beta",
        title="Beta Review",
        date_iso="2026-11-20T10:00:00",
        transcript_md="**[00:01 - 00:05]**\nOriginal beta transcript content.\n",
    )

    # Pre-create lock file via MeetingManager and backdate mtimes past the racy-mtime window.
    MeetingManager(str(rec_dir)).list_meetings()
    old_ts = time.time() - 10.0
    for item in list(rec_dir.iterdir()) + [rec_dir]:
        os.utime(item, (old_ts, old_ts))

    cold_stats = sync_history_index(rec_dir, index_path)
    assert cold_stats["rebuilt"] is True
    assert cold_stats["totalMeetings"] == 2

    # Warm no-op sync must complete in O(1) without instantiating MeetingManager or reading recordings.
    def fail_manager():
        raise AssertionError("O(1) warm no-op sync must not instantiate MeetingManager")

    monkeypatch.setattr(index_sync_module, "_get_meeting_manager_cls", fail_manager)
    noop_stats = sync_history_index(rec_dir, index_path)
    assert noop_stats["rebuilt"] is False
    assert noop_stats["syncedMeetings"] == 0
    assert noop_stats["removedMeetings"] == 0
    assert noop_stats["totalMeetings"] == 2
    assert noop_stats["totalPassages"] == cold_stats["totalPassages"]
    monkeypatch.undo()

    # 1. Updating 1 recording in meetings.json re-indexes only that 1 recording without reading the untouched one.
    read_paths = []
    real_read = index_sync_module._read_utf8_and_hash

    def tracking_read(file_path, label):
        read_paths.append(Path(file_path).name)
        return real_read(file_path, label)

    monkeypatch.setattr(index_sync_module, "_read_utf8_and_hash", tracking_read)
    metadata = json.loads((rec_dir / "meetings.json").read_text(encoding="utf-8"))
    for row in metadata:
        if row["id"] == "m_alpha":
            row["title"] = "Alpha Renamed External"
    (rec_dir / "meetings.json").write_text(json.dumps(metadata, indent=2), encoding="utf-8")

    inc_stats = sync_history_index(rec_dir, index_path)
    assert inc_stats["syncedMeetings"] == 1
    assert "m_beta_transcript.md" not in read_paths
    assert search_history_index(rec_dir, index_path, query="Renamed External")["matchedMeetingCount"] == 1
    monkeypatch.undo()

    # 2. Atomic replacement of an existing transcript .md file updates recordings_dir mtime and triggers re-indexing.
    transcript_a = Path(entry_a["transcriptPath"])
    tmp_transcript = rec_dir / "m_alpha_transcript.md.tmp"
    tmp_transcript.write_text("**[00:01 - 00:05]**\nReplaced transcript with xylophone_calibration_token.\n", encoding="utf-8")
    os.replace(tmp_transcript, transcript_a)

    edit_stats = sync_history_index(rec_dir, index_path)
    assert edit_stats["syncedMeetings"] == 1
    hit = search_history_index(rec_dir, index_path, query="xylophone_calibration_token")
    assert [m["meetingId"] for m in hit["meetings"]] == ["m_alpha"]

    # 3. Verify cold rebuild created triggers & indexes so deletes remove FTS5 hits cleanly.
    with sqlite3.connect(str(index_path)) as conn:
        triggers = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'trigger'")}
        indexes = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'index'")}
    assert {"passages_ai", "passages_ad", "passages_au"}.issubset(triggers)
    assert {"idx_passages_meeting_seq", "idx_indexed_meetings_date"}.issubset(indexes)

    manager = MeetingManager(str(rec_dir))
    assert manager.delete_meeting("m_alpha") is True
    del_stats = sync_history_index(rec_dir, index_path)
    assert del_stats["removedMeetings"] == 1
    assert search_history_index(rec_dir, index_path, query="xylophone_calibration_token")["matchedMeetingCount"] == 0


def test_inplace_edits_to_transcript_md_and_captions_json_invalidate_noop_sync(tmp_path):
    """H2: In-place edits to .md and .captions.json (no dir mtime change) trigger re-indexing."""
    import os
    import time
    from backend.transcription.captions import hash_transcript_text

    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"

    md_v1 = "**[00:01 - 00:05]**\nInitial transcript aurora_v1.\n"
    cap_path = rec_dir / "m_inplace.captions.json"
    entry = _seed_meeting(
        rec_dir,
        meeting_id="m_inplace",
        title="Inplace Edit Test",
        date_iso="2026-11-21T09:00:00",
        transcript_md=md_v1,
    )
    cap_v1 = {
        "schemaVersion": 1,
        "sourceTranscriptHash": hash_transcript_text(md_v1),
        "engine": "parakeet",
        "timingPrecision": "word",
        "cues": [{"id": 1, "startMs": 1000, "endMs": 5000, "text": "Initial caption aurora_v1."}],
    }
    cap_path.write_text(json.dumps(cap_v1), encoding="utf-8")
    meta = json.loads((rec_dir / "meetings.json").read_text(encoding="utf-8"))
    meta[0]["captionsPath"] = str(cap_path)
    (rec_dir / "meetings.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")

    # Backdate past racy window so sync_fingerprint is published.
    old_ts = time.time() - 10.0
    for item in list(rec_dir.iterdir()) + [rec_dir]:
        os.utime(item, (old_ts, old_ts))

    sync_history_index(rec_dir, index_path)
    # Confirm warm no-op is active.
    assert sync_history_index(rec_dir, index_path)["syncedMeetings"] == 0
    assert search_history_index(rec_dir, index_path, query="aurora_v1")["matchedMeetingCount"] == 1

    # 1. Edit transcript .md IN PLACE (open 'r+' / 'w' on existing inode; keep rec_dir mtime identical!).
    dir_st_before = os.stat(rec_dir)
    md_v2 = "**[00:01 - 00:05]**\nEdited inplace solstice_v2.\n"
    Path(entry["transcriptPath"]).write_text(md_v2, encoding="utf-8")
    os.utime(rec_dir, ns=(dir_st_before.st_atime_ns, dir_st_before.st_mtime_ns))

    stats_md = sync_history_index(rec_dir, index_path)
    assert stats_md["syncedMeetings"] == 1
    assert search_history_index(rec_dir, index_path, query="solstice_v2")["matchedMeetingCount"] == 1
    assert search_history_index(rec_dir, index_path, query="aurora_v1")["matchedMeetingCount"] == 0

    # Backdate past racy window again so fingerprint stabilizes on md_v2.
    old_ts2 = time.time() - 5.0
    for item in list(rec_dir.iterdir()) + [rec_dir]:
        os.utime(item, (old_ts2, old_ts2))
    sync_history_index(rec_dir, index_path)
    assert sync_history_index(rec_dir, index_path)["syncedMeetings"] == 0

    # 2. Edit .captions.json IN PLACE to bind updated cues to md_v2 (keep rec_dir mtime identical!).
    dir_st_before2 = os.stat(rec_dir)
    cap_v2 = {
        "schemaVersion": 1,
        "sourceTranscriptHash": hash_transcript_text(md_v2),
        "engine": "parakeet",
        "timingPrecision": "word",
        "cues": [{"id": 1, "startMs": 12000, "endMs": 16000, "text": "Updated caption equinox_v3."}],
    }
    cap_path.write_text(json.dumps(cap_v2), encoding="utf-8")
    os.utime(rec_dir, ns=(dir_st_before2.st_atime_ns, dir_st_before2.st_mtime_ns))

    stats_cap = sync_history_index(rec_dir, index_path)
    assert stats_cap["syncedMeetings"] == 1
    hit = search_history_index(rec_dir, index_path, query="equinox_v3")
    assert hit["matchedMeetingCount"] == 1
    assert hit["meetings"][0]["bestPassage"]["startMs"] == 12000


def test_concurrent_delete_during_sync_refuses_stale_fingerprint_and_removes_on_next_sync(
    tmp_path, monkeypatch
):
    """H3: A delete interleaving right after list_meetings() must not survive into warm no-op sync."""
    import os
    import time
    from backend.search import index_sync as index_sync_module

    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"

    _seed_meeting(
        rec_dir,
        meeting_id="m_keep",
        title="Keeper",
        date_iso="2026-11-22T09:00:00",
        transcript_md="**[00:01 - 00:05]**\nKeeper transcript content.\n",
    )
    _seed_meeting(
        rec_dir,
        meeting_id="m_delete_me",
        title="Soon Deleted",
        date_iso="2026-11-22T10:00:00",
        transcript_md="**[00:01 - 00:05]**\nPhantom ghost_token_999 content.\n",
    )

    old_ts = time.time() - 10.0
    for item in list(rec_dir.iterdir()) + [rec_dir]:
        os.utime(item, (old_ts, old_ts))

    # Build initial index, then trigger a controlled interleaving sync where
    # m_delete_me is deleted immediately after list_meetings() returns.
    sync_history_index(rec_dir, index_path)
    # Touch meetings.json so next sync actually runs (not no-op).
    meta = json.loads((rec_dir / "meetings.json").read_text(encoding="utf-8"))
    meta[0]["title"] = "Keeper Updated"
    (rec_dir / "meetings.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    old_ts2 = time.time() - 5.0
    for item in list(rec_dir.iterdir()) + [rec_dir]:
        os.utime(item, (old_ts2, old_ts2))

    real_mm_cls = index_sync_module._get_meeting_manager_cls()
    deleted_once = {"done": False}

    class InterleavingMeetingManager(real_mm_cls):
        def list_meetings(self):
            rows = super().list_meetings()
            if not deleted_once["done"]:
                deleted_once["done"] = True
                # Concurrent delete right after snapshot is read!
                super().delete_meeting("m_delete_me")
            return rows

    monkeypatch.setattr(index_sync_module, "_get_meeting_manager_cls", lambda: InterleavingMeetingManager)
    sync_history_index(rec_dir, index_path)
    monkeypatch.undo()

    # The interleaving sync MUST NOT have published a reusable sync_fingerprint.
    with sqlite3.connect(str(index_path)) as conn:
        row = conn.execute("SELECT value FROM index_meta WHERE key = 'sync_fingerprint'").fetchone()
        assert row is not None and row[0] == ""

    # Next sync must remove m_delete_me cleanly!
    followup = sync_history_index(rec_dir, index_path)
    assert followup["removedMeetings"] == 1
    assert search_history_index(rec_dir, index_path, query="ghost_token_999")["matchedMeetingCount"] == 0


def test_per_file_shortcut_respects_summary_source_transcript_hash_mutation(tmp_path):
    """M13: Mutating ai.summary.sourceTranscriptHash without changing .md files re-evaluates summary eligibility."""
    import os
    import time
    from backend.transcription.captions import hash_transcript_text

    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"

    md_text = "**[00:01 - 00:05]**\nRegular transcript text.\n"
    md_hash = hash_transcript_text(md_text)
    summary_file = rec_dir / "m_sum_elig_summary.md"
    _seed_meeting(
        rec_dir,
        meeting_id="m_sum_elig",
        title="Summary Eligibility Test",
        date_iso="2026-11-23T09:00:00",
        transcript_md=md_text,
    )
    summary_file.write_text("# Summary\n\nSecret summary_eligibility_token_777.\n", encoding="utf-8")

    meta = json.loads((rec_dir / "meetings.json").read_text(encoding="utf-8"))
    meta[0]["ai"] = {
        "summary": {
            "status": "completed",
            "markdownPath": str(summary_file),
            "sourceTranscriptHash": md_hash,
        }
    }
    (rec_dir / "meetings.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")

    old_ts = time.time() - 10.0
    for item in list(rec_dir.iterdir()) + [rec_dir]:
        os.utime(item, (old_ts, old_ts))

    sync_history_index(rec_dir, index_path)
    assert search_history_index(rec_dir, index_path, query="summary_eligibility_token_777")["matchedMeetingCount"] == 1

    # Mutate ONLY ai.summary.sourceTranscriptHash in meetings.json (leaving .md files untouched!).
    meta[0]["ai"]["summary"]["sourceTranscriptHash"] = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
    (rec_dir / "meetings.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")

    sync_stats = sync_history_index(rec_dir, index_path)
    assert sync_stats["syncedMeetings"] == 1
    assert search_history_index(rec_dir, index_path, query="summary_eligibility_token_777")["matchedMeetingCount"] == 0

    # Restore matching sourceTranscriptHash -> summary must reappear!
    meta[0]["ai"]["summary"]["sourceTranscriptHash"] = md_hash
    (rec_dir / "meetings.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    sync_stats2 = sync_history_index(rec_dir, index_path)
    assert sync_stats2["syncedMeetings"] == 1
    assert search_history_index(rec_dir, index_path, query="summary_eligibility_token_777")["matchedMeetingCount"] == 1


def test_rebuild_history_index_retries_transient_permission_error_on_replace(tmp_path, monkeypatch):
    """Windows SQLite rebuild hardening: bounded retries handle transient NTFS PermissionError."""
    import os
    from backend.search import history_index as history_index_module

    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    _seed_meeting(
        rec_dir,
        meeting_id="m_win_rebuild",
        title="Windows Rebuild",
        date_iso="2026-11-24T09:00:00",
        transcript_md="**[00:01 - 00:05]**\nRebuild retry check.\n",
    )

    monkeypatch.setattr(history_index_module, "_REBUILD_REPLACE_BACKOFF_S", (0.001, 0.001, 0.001))
    real_replace = os.replace
    attempts = 0

    def flaky_replace(src, dst):
        nonlocal attempts
        attempts += 1
        if attempts <= 2:
            raise PermissionError("transient NTFS handle lock")
        return real_replace(src, dst)

    monkeypatch.setattr(os, "replace", flaky_replace)
    stats = rebuild_history_index(rec_dir, index_path)
    assert stats["rebuilt"] is True
    assert stats["totalMeetings"] == 1
    assert attempts == 3


def test_transient_read_error_on_transcript_summary_and_captions_self_heals_on_next_sync(
    tmp_path, monkeypatch
):
    """M1: Transient OSError during transcript/summary/captions read must not poison stat cache."""
    import os
    import time
    from contextlib import closing
    from backend.search import index_sync as index_sync_module
    from backend.transcription.captions import hash_transcript_text

    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"

    md_text = "**[00:01 - 00:05]**\nTransient recovery transcript_alpha_token.\n"
    md_hash = hash_transcript_text(md_text)
    cap_path = rec_dir / "m_err.captions.json"
    summary_path = rec_dir / "m_err_summary.md"

    entry = _seed_meeting(
        rec_dir,
        meeting_id="m_err",
        title="Transient Error Recording",
        date_iso="2026-11-25T09:00:00",
        transcript_md=md_text,
    )
    cap_payload = {
        "schemaVersion": 1,
        "sourceTranscriptHash": md_hash,
        "engine": "parakeet",
        "timingPrecision": "word",
        "cues": [{"id": 1, "startMs": 3000, "endMs": 6000, "text": "Transient caption_beta_token."}],
    }
    cap_path.write_text(json.dumps(cap_payload), encoding="utf-8")
    summary_path.write_text("# Summary\n\nTransient summary_gamma_token.\n", encoding="utf-8")

    meta = json.loads((rec_dir / "meetings.json").read_text(encoding="utf-8"))
    meta[0]["captionsPath"] = str(cap_path)
    meta[0]["ai"] = {
        "summary": {
            "status": "completed",
            "markdownPath": str(summary_path),
            "sourceTranscriptHash": md_hash,
        }
    }
    (rec_dir / "meetings.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")

    old_ts = time.time() - 10.0
    for item in list(rec_dir.iterdir()) + [rec_dir]:
        os.utime(item, (old_ts, old_ts))

    real_read = index_sync_module._read_utf8_and_hash

    for fail_label, expected_token in (
        ("transcript", "caption_beta_token"),
        ("captions", "caption_beta_token"),
        ("summary", "summary_gamma_token"),
    ):
        if index_path.exists():
            index_path.unlink()

        failed_once = {"hit": False}

        def flaky_read(file_path, label):
            if label == fail_label and not failed_once["hit"]:
                failed_once["hit"] = True
                return "", ""
            return real_read(file_path, label)

        monkeypatch.setattr(index_sync_module, "_read_utf8_and_hash", flaky_read)
        sync_history_index(rec_dir, index_path)
        assert failed_once["hit"] is True

        # Global sync_fingerprint must be empty and m_err must NOT have a cached stat row.
        # closing(): a sqlite3 connection's own context manager leaves the file open, and the next
        # pass could not unlink it on Windows.
        with closing(sqlite3.connect(str(index_path))) as conn:
            fp_row = conn.execute("SELECT value FROM index_meta WHERE key = 'sync_fingerprint'").fetchone()
            assert fp_row is not None and fp_row[0] == ""
            stat_row = conn.execute(
                "SELECT meeting_id FROM meeting_file_stats WHERE meeting_id = 'm_err'"
            ).fetchone()
            assert stat_row is None

        # Next sync without changing any files must self-heal and make the token searchable.
        healed = sync_history_index(rec_dir, index_path)
        assert healed["syncedMeetings"] == 1
        assert search_history_index(rec_dir, index_path, query=expected_token)["matchedMeetingCount"] == 1
        monkeypatch.undo()


def test_rebuild_history_index_fsyncs_temp_db_and_maps_filelock_timeout_to_busy_error(
    tmp_path, monkeypatch
):
    """L1: rebuild_history_index fsyncs temp DB before os.replace and maps FileLock Timeout."""
    import os
    from filelock import FileLock
    from backend.search import history_index as history_index_module

    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    _seed_meeting(
        rec_dir,
        meeting_id="m_l1",
        title="Durability Check",
        date_iso="2026-11-26T09:00:00",
        transcript_md="**[00:01 - 00:05]**\nDurability check content.\n",
    )

    events = []
    real_fsync_file = history_index_module._fsync_file
    real_replace = history_index_module._replace_sqlite_with_retry

    def tracked_fsync(path):
        events.append(("fsync", Path(path).name))
        return real_fsync_file(path)

    def tracked_replace(src, dst):
        events.append(("replace", Path(src).name, Path(dst).name))
        return real_replace(src, dst)

    monkeypatch.setattr(history_index_module, "_fsync_file", tracked_fsync)
    monkeypatch.setattr(history_index_module, "_replace_sqlite_with_retry", tracked_replace)

    stats = rebuild_history_index(rec_dir, index_path)
    assert stats["rebuilt"] is True
    assert len(events) == 2
    assert events[0][0] == "fsync"
    assert events[1][0] == "replace"
    assert events[0][1] == events[1][1]
    monkeypatch.undo()

    # Verify _fsync_file opens with writable mode ("r+b") required by Windows FlushFileBuffers.
    open_modes = []
    real_open = open

    def spy_open(path, mode="r", *args, **kwargs):
        if Path(path) == index_path:
            open_modes.append(mode)
        return real_open(path, mode, *args, **kwargs)

    monkeypatch.setattr("builtins.open", spy_open)
    history_index_module._fsync_file(index_path)
    monkeypatch.undo()
    assert open_modes == ["r+b"]

    # Hold the rebuild lock externally and verify Timeout maps cleanly to HistoryIndexBusyError.
    lock_path = index_path.parent / f"{index_path.name}.rebuild.lock"
    holder = FileLock(str(lock_path), timeout=1)
    holder.acquire()
    try:
        orig_filelock = FileLock

        def fast_timeout_lock(path, timeout=30, **kwargs):
            return orig_filelock(path, timeout=0.01, **kwargs)

        import filelock as filelock_mod

        monkeypatch.setattr(filelock_mod, "FileLock", fast_timeout_lock)
        with pytest.raises(HistoryIndexBusyError, match="rebuild lock is busy") as exc_info:
            rebuild_history_index(rec_dir, index_path)
        assert isinstance(exc_info.value, sqlite3.OperationalError)
        assert exc_info.value.sqlite_errorcode == sqlite3.SQLITE_BUSY
    finally:
        monkeypatch.undo()
        holder.release()


def test_l2_fingerprint_version_racy_per_meeting_dual_captions_and_zero_inode(
    tmp_path, monkeypatch
):
    """L2: version token, per-meeting racy guard, dual-caption sig parity, and st_ino==0."""
    import os
    import time
    from backend.search import history_index as history_index_module
    from backend.search import index_sync as index_sync_module
    from backend.transcription.captions import hash_transcript_text

    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"

    md_text = "**[00:01 - 00:05]**\nDual captions fast-path content.\n"
    md_hash = hash_transcript_text(md_text)
    entry = _seed_meeting(
        rec_dir,
        meeting_id="m_dual",
        title="Dual Captions",
        date_iso="2026-11-27T09:00:00",
        transcript_md=md_text,
    )
    attempt_cap = rec_dir / "m_dual.transcript-att1.captions.json"
    legacy_cap = rec_dir / "m_dual.captions.json"
    valid_cap_json = json.dumps(
        {
            "schemaVersion": 1,
            "sourceTranscriptHash": md_hash,
            "engine": "parakeet",
            "timingPrecision": "word",
            "cues": [{"id": 1, "startMs": 1000, "endMs": 4000, "text": "Dual captions fast-path content."}],
        }
    )
    attempt_cap.write_text(valid_cap_json, encoding="utf-8")
    legacy_cap.write_text(valid_cap_json, encoding="utf-8")

    meta = json.loads((rec_dir / "meetings.json").read_text(encoding="utf-8"))
    meta[0]["audioPath"] = str(rec_dir / "m_dual.opus")
    meta[0]["captionsPath"] = str(attempt_cap)
    (rec_dir / "meetings.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")

    # 1. Racy mtime (brand-new file inside 25 ms window) must NOT persist meeting_file_stats.
    # Pin the clock inside the window: a slow runner can take longer than 25 ms to reach the
    # check, and the signature is then correctly saved.
    now_s = time.time()
    os.utime(entry["transcriptPath"], (now_s, now_s))
    racy_now_ns = os.stat(entry["transcriptPath"]).st_mtime_ns + index_sync_module._RACY_MTIME_WINDOW_NS - 1
    with monkeypatch.context() as clock:
        clock.setattr(history_index_module.time, "time_ns", lambda: racy_now_ns)
        sync_history_index(rec_dir, index_path)
    with sqlite3.connect(str(index_path)) as conn:
        racy_row = conn.execute(
            "SELECT meeting_id FROM meeting_file_stats WHERE meeting_id = 'm_dual'"
        ).fetchone()
        assert racy_row is None, "racy file must not persist per-meeting stat signature"

    # 2. Backdate past racy window -> stats persist and dual-caption meeting hits fast path (0 reads)!
    old_ts = time.time() - 10.0
    for item in list(rec_dir.iterdir()) + [rec_dir]:
        os.utime(item, (old_ts, old_ts))

    sync_history_index(rec_dir, index_path)

    # Touch meetings.json (no change to m_dual) to force per-meeting sync loop.
    meta.append(
        {
            "id": "m_other",
            "title": "Other",
            "date": "2026-11-27T10:00:00",
            "duration": "00:00:10",
            "language": "en",
            "transcriptionStatus": "completed",
        }
    )
    (rec_dir / "meetings.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    old_ts2 = time.time() - 5.0
    os.utime(rec_dir / "meetings.json", (old_ts2, old_ts2))

    read_files = []
    real_read = index_sync_module._read_utf8_and_hash

    def spy_read(file_path, label):
        read_files.append(Path(file_path).name)
        return real_read(file_path, label)

    monkeypatch.setattr(index_sync_module, "_read_utf8_and_hash", spy_read)
    inc = sync_history_index(rec_dir, index_path)
    assert inc["syncedMeetings"] == 1
    assert read_files == [], f"dual-caption meeting should hit fast path with 0 file reads, got {read_files}"

    # 3. Bumping INDEX_FINGERPRINT_VERSION invalidates both global fingerprint and per-meeting stats.
    monkeypatch.setattr(index_sync_module, "INDEX_FINGERPRINT_VERSION", "fp-v999")
    sync_history_index(rec_dir, index_path)
    assert len(read_files) >= 1, "version bump must force re-reading meeting files"
    monkeypatch.undo()

    # 4. Windows st_ino == 0 still produces unique signatures by relative path + mtime + ctime + size.
    from types import SimpleNamespace

    fake_st_a = SimpleNamespace(st_mtime_ns=2_000_000_000, st_ctime_ns=3_000_000_000, st_size=120, st_ino=0)
    fake_st_b = SimpleNamespace(st_mtime_ns=2_000_000_000, st_ctime_ns=3_000_000_001, st_size=120, st_ino=0)
    sig_a = index_sync_module._format_stat_sig(rec_dir / "a.md", fake_st_a, base_dir=rec_dir)
    sig_b = index_sync_module._format_stat_sig(rec_dir / "a.md", fake_st_b, base_dir=rec_dir)
    sig_c = index_sync_module._format_stat_sig(rec_dir / "b.md", fake_st_a, base_dir=rec_dir)
    assert sig_a != sig_b, "ctime_ns change must differentiate st_ino==0 signatures"
    assert sig_a != sig_c, "relative path must differentiate st_ino==0 signatures"


@pytest.mark.parametrize("subdir", ["", "imported"])
@pytest.mark.parametrize("kind", ["transcript", "captions", "summary"])
def test_sync_finds_in_place_edit_that_keeps_size_and_modified_time(tmp_path, kind, subdir):
    """On Windows st_ctime is the creation time, so only the NTFS change time shows this edit."""
    import os
    import time

    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    files_dir = rec_dir / subdir
    cues = [{"id": 1, "startMs": 1_000, "endMs": 6_000, "speaker": "Alice", "text": "Captions say walrus today."}]
    entry = _seed_meeting(
        files_dir,
        meeting_id="m_kept",
        title="Kept Timestamps",
        date_iso="2026-12-15T09:00:00",
        transcript_md="**[00:01 - 00:05]**\nTranscript says walrus today.\n",
        cues=None if kind == "transcript" else cues,
        summary_md="# Summary\n\nSummary says walrus today.\n" if kind == "summary" else None,
    )
    if subdir:
        (files_dir / "meetings.json").replace(rec_dir / "meetings.json")
    edited = Path({
        "transcript": entry["transcriptPath"],
        "captions": entry.get("captionsPath"),
        "summary": entry.get("ai", {}).get("summary", {}).get("markdownPath"),
    }[kind])

    MeetingManager(str(rec_dir)).list_meetings()
    old_ts = time.time() - 10.0
    for item in rec_dir.rglob("*"):
        os.utime(item, (old_ts, old_ts))
    sync_history_index(rec_dir, index_path)
    sync_history_index(rec_dir, index_path)
    assert sync_history_index(rec_dir, index_path)["syncedMeetings"] == 0

    before = edited.stat()
    with open(edited, "r+b") as handle:
        data = handle.read().replace(b"walrus", b"otters")
        handle.seek(0)
        handle.write(data)
    os.utime(edited, ns=(before.st_atime_ns, before.st_mtime_ns))
    after = edited.stat()
    assert (after.st_size, after.st_mtime_ns) == (before.st_size, before.st_mtime_ns)

    assert sync_history_index(rec_dir, index_path)["syncedMeetings"] == 1
    assert search_history_index(rec_dir, index_path, query="otters")["matchedMeetingCount"] == 1
    assert sync_history_index(rec_dir, index_path)["syncedMeetings"] == 0


def test_sync_finds_meetings_json_edit_that_keeps_size_and_modified_time(tmp_path):
    import os
    import time

    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    _seed_meeting(
        rec_dir,
        meeting_id="m_title",
        title="Walrus Review",
        date_iso="2026-12-15T09:00:00",
        transcript_md="**[00:01 - 00:05]**\nTitle only.\n",
    )
    MeetingManager(str(rec_dir)).list_meetings()
    old_ts = time.time() - 10.0
    for item in rec_dir.iterdir():
        os.utime(item, (old_ts, old_ts))
    sync_history_index(rec_dir, index_path)
    assert sync_history_index(rec_dir, index_path)["syncedMeetings"] == 0

    meetings_file = rec_dir / "meetings.json"
    before = meetings_file.stat()
    data = meetings_file.read_bytes().replace(b"Walrus", b"Otters")
    with open(meetings_file, "r+b") as handle:
        handle.write(data)
    os.utime(meetings_file, ns=(before.st_atime_ns, before.st_mtime_ns))
    assert meetings_file.stat().st_size == before.st_size

    assert sync_history_index(rec_dir, index_path)["syncedMeetings"] == 1


def _hold_handle(path, share_mode):
    """Open a real Windows handle with ``share_mode`` and return a function that closes it."""
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateFileW.restype = wintypes.HANDLE
    kernel32.CreateFileW.argtypes = [
        wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
        wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
    ]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel32.CreateFileW(str(path), 0x80000000, share_mode, None, 3, 0x80, None)
    assert handle not in (None, ctypes.c_void_p(-1).value), ctypes.get_last_error()
    return lambda: kernel32.CloseHandle(handle)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows sharing modes")
@pytest.mark.parametrize("share_mode", [0, 3], ids=["exclusive", "no-delete-sharing"])
def test_rebuild_reports_busy_while_another_handle_holds_the_index(tmp_path, monkeypatch, share_mode):
    from backend.search import history_index as history_index_module

    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    rebuild_history_index(rec_dir, index_path)
    monkeypatch.setattr(history_index_module, "_REBUILD_REPLACE_BACKOFF_S", (0.001, 0.001))

    release = _hold_handle(index_path, share_mode)
    try:
        with pytest.raises(HistoryIndexBusyError, match="another program"):
            rebuild_history_index(rec_dir, index_path)
        result = subprocess.run(
            [sys.executable, "-m", "backend.search.cli", "--recordings-dir", str(rec_dir),
             "--index-path", str(index_path), "rebuild"],
            text=True, capture_output=True, cwd=ROOT,
            env={**__import__("os").environ, "PYTHONPATH": str(ROOT / "backend")},
        )
        assert result.returncode == 1
        assert result.stderr.startswith("History index is busy:"), result.stderr
    finally:
        release()

    assert not list(index_path.parent.glob("*.tmp"))
    assert rebuild_history_index(rec_dir, index_path)["rebuilt"] is True


def test_rebuild_does_not_call_denied_access_or_disk_errors_busy(tmp_path, monkeypatch):
    import os
    from backend.search import history_index as history_index_module

    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    rebuild_history_index(rec_dir, index_path)
    monkeypatch.setattr(history_index_module, "_REBUILD_REPLACE_BACKOFF_S", (0.001,))

    def denied(_src, _dst):
        raise PermissionError("access denied")

    with monkeypatch.context() as patch:
        patch.setattr(os, "replace", denied)
        with pytest.raises(PermissionError, match="access denied"):
            rebuild_history_index(rec_dir, index_path)

    real_connect = sqlite3.connect

    def failing_connect(database, *args, **kwargs):
        if str(database) == str(index_path):
            error = sqlite3.OperationalError("disk I/O error")
            error.sqlite_errorcode = sqlite3.SQLITE_IOERR
            raise error
        return real_connect(database, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", failing_connect)
        with pytest.raises(sqlite3.OperationalError, match="disk I/O error") as exc_info:
            rebuild_history_index(rec_dir, index_path)
        assert not isinstance(exc_info.value, HistoryIndexBusyError)


def test_win_files_directory_change_times_normalizes_keys_with_normcase(tmp_path, monkeypatch):
    import ctypes
    import os
    from backend.search import win_files

    def build_dir_entry(name: str, change_time: int, is_last: bool) -> bytes:
        encoded = name.encode("utf-16-le")
        header_size = win_files._DIR_INFO_HEADER.size
        entry_len = header_size + len(encoded)
        padded_len = (entry_len + 7) & ~7
        next_offset = 0 if is_last else padded_len
        header = win_files._DIR_INFO_HEADER.pack(
            next_offset, 0, 0, 0, 0, change_time, 0, 0, 0, len(encoded), 0
        )
        return header + encoded + b"\x00" * (padded_len - entry_len)

    payload = (
        build_dir_entry("MEETINGS.JSON", 111_000, False)
        + build_dir_entry("Meeting_1.MD", 222_000, True)
    )
    calls = {"count": 0, "closed": False}

    class FakeKernel32:
        def GetFileInformationByHandleEx(self, _handle, _info_class, buf, _size):
            calls["count"] += 1
            if calls["count"] == 1:
                ctypes.memmove(buf, payload, len(payload))
                return 1
            return 0

        def CloseHandle(self, _handle):
            calls["closed"] = True

    monkeypatch.setattr(win_files.sys, "platform", "win32")
    monkeypatch.setattr(win_files, "_get_kernel32", lambda: FakeKernel32())
    monkeypatch.setattr(win_files, "_open_handle", lambda *_args: (1234, 0))
    monkeypatch.setattr(ctypes, "get_last_error", lambda: win_files._ERROR_NO_MORE_FILES, raising=False)
    monkeypatch.setattr(os.path, "normcase", lambda p: str(p).lower())

    result = win_files.directory_change_times(tmp_path)
    assert calls["closed"] is True
    assert result == {"meetings.json": 111_000, "meeting_1.md": 222_000}


def test_history_index_change_time_lookups_normalize_windows_case(tmp_path, monkeypatch):
    import os
    from backend.search import index_sync as index_sync_module

    rec_dir = tmp_path / "recordings"
    sub_dir = rec_dir / "SubDir"
    sub_dir.mkdir(parents=True)
    (rec_dir / "meetings.json").write_text("[]", encoding="utf-8")
    (rec_dir / "Meeting_A.md").write_text("# Audio Transcript\n\nHello\n", encoding="utf-8")
    (sub_dir / "Extra_Note.md").write_text("# Audio Transcript\n\nWorld\n", encoding="utf-8")

    # Simulate Windows os.path.normcase (lowercasing) on any OS.
    monkeypatch.setattr(os.path, "normcase", lambda p: str(p).lower())

    change_map = {
        str(rec_dir).lower(): {"meetings.json": 1001, "meeting_a.md": 2002},
        str(sub_dir).lower(): {"extra_note.md": 3003},
    }
    monkeypatch.setattr(
        index_sync_module,
        "directory_change_times",
        lambda d: dict(change_map.get(str(d).lower(), {})),
    )

    fp1, _ = index_sync_module._compute_sync_fingerprint(rec_dir, extra_dirs=("SubDir",))
    # Bump meetings.json change time -> fingerprint must change even with identical mtime/size.
    change_map[str(rec_dir).lower()]["meetings.json"] = 1002
    fp2, _ = index_sync_module._compute_sync_fingerprint(rec_dir, extra_dirs=("SubDir",))
    assert fp1 != fp2

    # Bump mixed-case root file change time -> fingerprint must change.
    change_map[str(rec_dir).lower()]["meeting_a.md"] = 2003
    fp3, _ = index_sync_module._compute_sync_fingerprint(rec_dir, extra_dirs=("SubDir",))
    assert fp2 != fp3

    # Bump mixed-case extra_dir file change time -> fingerprint must change.
    change_map[str(sub_dir).lower()]["extra_note.md"] = 3004
    fp4, _ = index_sync_module._compute_sync_fingerprint(rec_dir, extra_dirs=("SubDir",))
    assert fp3 != fp4

    # _RecordingsScanContext._change_time must normalize both dir_path and entry name.
    scan_ctx = index_sync_module._RecordingsScanContext(rec_dir)
    assert scan_ctx._change_time(str(rec_dir), "MEETINGS.JSON") == 1002
    assert scan_ctx._change_time(str(sub_dir), "EXTRA_NOTE.MD") == 3004


# --- what Search can find ---------------------------------------------------------------------------


def _attempt_request(attempt_id):
    return {"schemaVersion": 1, "attemptId": attempt_id, "engine": "whisper", "language": "en",
            "modelSize": "small", "artifactRevision": None}


def test_a_finished_transcript_stays_searchable_while_a_new_attempt_runs_and_after_it_fails(tmp_path):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    _seed_meeting(
        rec_dir, meeting_id="again", title="Weekly", date_iso="2026-11-16T09:00:00",
        transcript_md="**[00:01 - 00:05]** **Speaker 1:**\nThe zephyrine valve leaks.\n",
        summary_md="# Summary\n\nReplace the quillon gasket.\n",
    )

    def found(query):
        return [m["meetingId"] for m in search_history_index(rec_dir, index_path, query=query)["meetings"]]

    assert found("zephyrine") == found("quillon") == ["again"]
    manager = MeetingManager(str(rec_dir))
    attempt = "11111111-1111-4111-8111-111111111111"
    assert manager.stage_transcription_request("again", _attempt_request(attempt))["transcriptionStatus"] == "pending"
    assert found("zephyrine") == found("quillon") == ["again"]
    assert manager.fail_transcription_attempt("again", attempt, "no memory")["transcriptionStatus"] == "failed"
    assert found("zephyrine") == found("quillon") == ["again"]
    rebuild_history_index(rec_dir, index_path)
    assert found("zephyrine") == ["again"]

    assert manager.delete_meeting("again") is True
    assert found("zephyrine") == found("quillon") == []
    with closing(sqlite3.connect(index_path)) as conn:
        assert conn.execute("SELECT count(*) FROM passages").fetchone() == (0,)
        assert conn.execute("SELECT count(*) FROM passages_fts WHERE passages_fts MATCH 'zephyrine'").fetchone() == (0,)


@pytest.mark.parametrize("status", ["pending", "failed", "completed"])
def test_a_recording_without_a_transcript_is_found_by_its_title_only(tmp_path, status):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    _seed_meeting(
        rec_dir, meeting_id="waiting", title="Quarry visit", date_iso="2026-11-16T09:00:00",
        transcription_status=status,
        transcript_md=("# Recording Awaiting Transcription\n\n**File:** a.opus\n\nThe recording was saved successfully, "
                       "but a transcript is not available yet.\n\n**Last error:** gimbal fault\n"),
    )
    assert search_history_index(rec_dir, index_path, query="gimbal")["meetings"] == []
    assert len(search_history_index(rec_dir, index_path, query="quarry")["meetings"]) == 1


def test_an_index_from_before_an_upgrade_is_rebuilt_and_finds_a_failed_attempt(tmp_path):
    """The old index holds such a recording without its text, and its files never change again."""
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    _seed_meeting(
        rec_dir, meeting_id="again", title="Weekly", date_iso="2026-11-16T09:00:00",
        transcript_md="The zephyrine valve leaks.\n", transcription_status="failed",
    )
    sync_history_index(rec_dir, index_path)
    with closing(sqlite3.connect(index_path)) as conn:
        conn.execute("DELETE FROM passages WHERE kind = 'transcript'")
        conn.execute("UPDATE index_meta SET value = '3' WHERE key = 'schema_version'")
        conn.commit()
    assert len(search_history_index(rec_dir, index_path, query="zephyrine")["meetings"]) == 1


@pytest.mark.parametrize(("query", "alone", "inside", "other"), [
    ("预算", "预算 通过了。", "我们讨论了项目预算和时间表。", "天气很好。"),
    ("会議", "会議 です。", "明日の会議は十時からです。", "天気がいいです。"),
    ("データ", "データ です。", "売上データを確認しました。", "天気がいいです。"),
    ("ประชุม", "ประชุม แล้ว", "การประชุมวันนี้เริ่มสาย", "อากาศดีมาก"),
    ("예산", "예산 확정", "프로젝트예산을 검토했습니다", "날씨가 좋다"),
])
def test_text_without_spaces_is_found_in_every_recording(tmp_path, query, alone, inside, other):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    for meeting_id, text in (("alone", alone), ("inside", inside), ("other", other)):
        _seed_meeting(rec_dir, meeting_id=meeting_id, title="Weekly", date_iso="2026-11-16T09:00:00",
                      transcript_md=f"**[00:01 - 00:05]**\n{text}\n")
    result = search_history_index(rec_dir, index_path, query=query)
    assert {m["meetingId"] for m in result["meetings"]} == {"alone", "inside"}
    for meeting in result["meetings"]:
        assert meeting["bestPassage"]["matchedBody"] is True
        assert {"text": query, "match": True} in meeting["bestPassage"]["snippetParts"]


def test_text_without_spaces_together_with_other_words_and_punctuation(tmp_path):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    for meeting_id, text in (
        ("both", "The budgets of 东京项目组 were approved."), ("latin", "The budget is small."), ("chinese", "东京项目很大。"),
    ):
        _seed_meeting(rec_dir, meeting_id=meeting_id, title="Weekly", date_iso="2026-11-16T09:00:00", transcript_md=text)

    def found(query, **kwargs):
        return [m["meetingId"] for m in search_history_index(rec_dir, index_path, query=query, **kwargs)["meetings"]]

    # Every word is needed when one passage has them all, and "budget" still finds "budgets".
    assert found("budget 东京项目") == ["both"]
    assert found("东京项目，budget？") == ["both"]
    # Otherwise any word counts, and the passage with the most words comes first.
    assert found("budget 东京项目 zzqqy")[0] == "both"
    assert set(found("budget 东京项目 zzqqy")) == {"both", "latin", "chinese"}
    assert found("东京", meeting_ids=["chinese"]) == ["chinese"]
    assert found("东京", date_from="2026-11-17") == found("东_京") == []


def test_a_recording_with_more_of_the_words_stands_first_in_a_mixed_search(tmp_path):
    rec_dir = tmp_path / "recordings"
    # The newest one has the fewest of the words, so the date alone gives another order.
    for day, (meeting_id, text) in enumerate((
        ("two", "东京 alpha."), ("four", "东京 alpha beta gamma."), ("three", "alpha beta gamma."), ("one", "东京."), ("none", "delta."),
    ), start=10):
        _seed_meeting(rec_dir, meeting_id=meeting_id, title="Weekly", date_iso=f"2026-11-{day}T09:00:00", transcript_md=text)

    for query in ("东京 alpha beta gamma zzqqy", "alpha beta 东京 gamma zzqqy", "zzqqy gamma beta alpha 东京"):
        result = search_history_index(rec_dir, tmp_path / "index.sqlite", query=query)
        assert [meeting["meetingId"] for meeting in result["meetings"]] == ["four", "three", "two", "one"], query


@pytest.mark.parametrize("query", [
    "“东京”", "‘东京’", "东京…", "东京——项目", "—东京–", "东京\x00项目",
])
def test_curly_quotes_dashes_and_the_ellipsis_are_no_part_of_a_word(tmp_path, query):
    rec_dir = tmp_path / "recordings"
    _seed_meeting(rec_dir, meeting_id="tokyo", title="Weekly", date_iso="2026-11-16T09:00:00", transcript_md="东京项目很大。")
    result = search_history_index(rec_dir, tmp_path / "index.sqlite", query=query)
    assert [m["meetingId"] for m in result["meetings"]] == ["tokyo"]


def test_an_apostrophe_stays_inside_its_word():
    assert extract_query_tokens("don’t ‘stop’ “now”") == ["don’t", "stop", "now"]


def test_an_underscore_in_text_without_spaces_is_only_an_underscore(tmp_path):
    rec_dir = tmp_path / "recordings"
    for meeting_id, text in (("with", "东_京很大。"), ("without", "东大京很大。")):
        _seed_meeting(rec_dir, meeting_id=meeting_id, title="Weekly", date_iso="2026-11-16T09:00:00", transcript_md=text)
    result = search_history_index(rec_dir, tmp_path / "index.sqlite", query="东_京")
    assert [m["meetingId"] for m in result["meetings"]] == ["with"]


@pytest.mark.parametrize(("said", "queries"), [
    ("قیمت کتاب", ["قیمت", "قيمت", "كتاب", "کتاب", "کِتاب", "كِتَاب", "قيم", "قيمت كتاب", "nothing قيمت"]),
    ("قيمة كتاب", ["قیمة", "قيمة", "کتاب"]),
    # With vowel signs in the text, the same signs must be typed. The letters may still differ.
    ("کِتاب", ["کِتاب", "كِتاب"]),
    ("عَلِي كِتاب", ["عَلِي", "عَلِی", "عَلِی کِتاب"]),
    ("东京 قیمت", ["东京 قيمت"]),
])
def test_a_word_in_arabic_script_is_found_in_its_other_spelling(tmp_path, said, queries):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "index.sqlite"
    for meeting_id, text in (("said", said), ("other", "باران")):
        _seed_meeting(rec_dir, meeting_id=meeting_id, title="Weekly", date_iso="2026-11-16T09:00:00", transcript_md=text)
    for query in queries:
        result = search_history_index(rec_dir, index_path, query=query)
        assert [m["meetingId"] for m in result["meetings"]] == ["said"], query
        assert result["meetings"][0]["bestPassage"]["matchedBody"] is True


@pytest.mark.parametrize("query", ["كِيَ", "كِيَ" * 200, "كِيیک" * 200])
def test_a_word_has_few_spellings_however_long_it_is(query):
    match_expr, _ = build_fts5_query(query)
    assert 8 <= match_expr.count('"') // 2 <= 9


def test_the_other_spelling_of_one_word_does_not_make_the_other_words_optional(tmp_path):
    rec_dir = tmp_path / "recordings"
    for meeting_id, text in (("both", "قیمت budget"), ("one", "قیمت")):
        _seed_meeting(rec_dir, meeting_id=meeting_id, title="Weekly", date_iso="2026-11-16T09:00:00", transcript_md=text)
    for query in ("قيمت budget", "budget قيمت", "budget قیمت"):
        result = search_history_index(rec_dir, tmp_path / "index.sqlite", query=query)
        assert [m["meetingId"] for m in result["meetings"]] == ["both"], query


@pytest.mark.parametrize("query", [
    'budgeting AND NOT OR * " () NEAR/3', '"', '"budget', "budget*", "-budget", "^budget", "title:budget", "{title} : budget",
    "NEAR(budget x, 2)", "AND", "NOT", "budget OR", "(((", ")", "budget)", "\x00", "a\x00b", "\ud800", "'", "’", "—",
    "ِ", "كِ", "ك", "ي ی ك ک", "(كي) OR \"يك", "كي*", "\u0640", "🙂 كي", "+كي", "كي AND", "%_%", "东%京 كي",
    " ".join(f"كي{number}" for number in range(400)), "كي" * 300, "كـِ" * 200,
    " ".join(f"كِي{number}" for number in range(400)), "كِي" * 300,
])
@pytest.mark.parametrize("sign", ["", " budget"])
def test_no_text_that_a_person_types_is_an_error(tmp_path, query, sign):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "index.sqlite"
    _seed_meeting(rec_dir, meeting_id="one", title="Weekly", date_iso="2026-11-16T09:00:00", transcript_md="A budget and كتاب.")
    result = search_history_index(rec_dir, index_path, query=query + sign)
    assert isinstance(result["meetings"], list)
    # The index gets every form of the query itself too: a search repairs the index after an error and hides it.
    with closing(sqlite3.connect(index_path)) as conn:
        for mode in ("and", "or"):
            for prefix_last in (True, False):
                match_expr, _ = build_fts5_query(query + sign, mode=mode, prefix_last=prefix_last)
                if match_expr:
                    conn.execute("SELECT rowid FROM passages_fts WHERE passages_fts MATCH ?", (match_expr,)).fetchall()
                    conn.execute(
                        "SELECT rowid FROM passages_fts WHERE passages_fts MATCH ?", (f"{{title text}} : ({match_expr})",),
                    ).fetchall()


def test_a_search_in_thousands_of_selected_recordings(tmp_path):
    rec_dir = tmp_path / "recordings"
    _seed_meeting(rec_dir, meeting_id="one", title="Weekly", date_iso="2026-11-16T09:00:00", transcript_md="A budget and 东京.")
    chosen = [*(f"recording_{number}" for number in range(4999)), "one"]
    for query in ("budget", "东京"):
        result = search_history_index(rec_dir, tmp_path / "index.sqlite", query=query, meeting_ids=chosen)
        assert [m["meetingId"] for m in result["meetings"]] == ["one"]


def test_a_rebuild_removes_what_stopped_builds_left_and_nothing_else(tmp_path):
    rec_dir = tmp_path / "recordings"
    search_dir = tmp_path / "search"
    index_path = search_dir / "history-index.sqlite"
    _seed_meeting(rec_dir, meeting_id="m", title="Weekly", date_iso="2026-11-16", transcript_md="Hello there.\n")
    search_dir.mkdir()
    left = [".history-index.sqlite.rebuild.ab12.sqlite.tmp", ".history-index.sqlite.rebuild.ab12.sqlite.tmp-journal"]
    kept = ["history-index.sqlite.bak", ".other.sqlite.rebuild.ab12.sqlite.tmp", ".history-index.sqlite.rebuild.notes.txt"]
    for name in left + kept:
        (search_dir / name).write_text("x", encoding="utf-8")
    folder = search_dir / ".history-index.sqlite.rebuild.dir.sqlite.tmp"
    folder.mkdir()
    sync_history_index(rec_dir, index_path)
    names = {path.name for path in search_dir.iterdir()}
    assert not names & set(left)
    assert names >= {*kept, folder.name, index_path.name}


def test_leftovers_stay_while_another_build_runs(tmp_path, monkeypatch):
    from filelock import FileLock

    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    _seed_meeting(rec_dir, meeting_id="m", title="Weekly", date_iso="2026-11-16", transcript_md="Hello there.\n")
    index_path.parent.mkdir()
    running = index_path.parent / ".history-index.sqlite.rebuild.ab12.sqlite.tmp"
    running.write_text("x", encoding="utf-8")
    real_acquire = FileLock.acquire
    with FileLock(str(index_path.parent / f"{index_path.name}.rebuild.lock")):
        monkeypatch.setattr(FileLock, "acquire", lambda self, *a, **k: real_acquire(self, timeout=0))
        with pytest.raises(HistoryIndexBusyError):
            rebuild_history_index(rec_dir, index_path)
    assert running.exists()


APP_HEADER = (
    "# Audio Transcript\n\n**File:** budget.opus\n**Date:** 2026-11-16 09:00:00\n**Duration:** 0:00:42\n"
    "**Language:** English\n**Transcribed with:** Parakeet v3\n\n---\n\n## Transcript\n\n"
)


@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_only_spoken_lines_are_indexed(tmp_path, newline):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    for meeting_id, body in (
        ("silent", "No speech transcribed.\n"),
        ("empty", ""),
        ("untimed", "**File:** is a word I said.\n\nThen we left.\n"),
        ("timed", "**[00:01 - 00:03]**  \n# one\n\n**[00:04 - 00:05]** **Speaker 1:**\n---\n\n"
                  "**[00:06 - 00:07]**  \nNo speech transcribed.\n"),
    ):
        _seed_meeting(rec_dir, meeting_id=meeting_id, title=meeting_id, date_iso="2026-11-16",
                      transcript_md=APP_HEADER + body)
        (rec_dir / f"{meeting_id}_transcript.md").write_bytes((APP_HEADER + body).replace("\n", newline).encode())
    sync_history_index(rec_dir, index_path)
    with closing(sqlite3.connect(index_path)) as conn:
        rows = conn.execute(
            "SELECT meeting_id, speaker, text FROM passages WHERE kind = 'transcript' ORDER BY meeting_id, seq_index"
        ).fetchall()
    assert rows == [
        ("timed", "", "# one"), ("timed", "Speaker 1", "---"), ("timed", "", "No speech transcribed."),
        ("untimed", "File", "is a word I said."), ("untimed", "", "Then we left."),
    ]
    for query, found in (("Transcribed", {"timed"}), ("File", {"untimed"}), ("Language", set()), ("Parakeet", set())):
        result = search_history_index(rec_dir, index_path, query=query)
        assert {m["meetingId"] for m in result["meetings"]} == found


@pytest.mark.parametrize("line", [
    "**Speaker 1:** Hello there", "**speaker 1:** Hello there", "**Speaker  01:** Hello there",
    "Speaker 1: Hello there", "- **SPEAKER 1:** Hello there", "**[00:01 - 00:03]** **speaker 01:**\nHello there",
])
def test_a_rename_is_followed_however_the_label_is_written(tmp_path, line):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    transcript = f"# Audio Transcript\n\n---\n\n## Transcript\n\n{line}\n"
    _seed_meeting(rec_dir, meeting_id="m", title="Weekly", date_iso="2026-11-16", transcript_md=transcript)
    transcript_path = rec_dir / "m_transcript.md"
    before = transcript_path.read_bytes()
    manager = MeetingManager(str(rec_dir))

    def found(query):
        return len(search_history_index(rec_dir, index_path, query=query)["meetings"])

    assert (found("Speaker"), found("Alice"), found("Bob")) == (1, 0, 0)
    manager.update_meeting("m", speaker_names={"Speaker 1": "Alice"})
    assert (found("Speaker"), found("Alice"), found("Bob")) == (0, 1, 0)
    manager.update_meeting("m", speaker_names={"Speaker 1": "Bob"})
    assert (found("Speaker"), found("Alice"), found("Bob")) == (0, 0, 1)
    manager.update_meeting("m", speaker_names={"Speaker 1": ""})
    assert (found("Speaker"), found("Alice"), found("Bob")) == (1, 0, 0)
    assert transcript_path.read_bytes() == before


@pytest.mark.parametrize("line", ["**SPEAKER_00:** Hello there", "**speaker_00:** Hello there", "speaker_00: Hello there"])
def test_a_rename_of_a_raw_label_is_followed_in_untimed_text(tmp_path, line):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    _seed_meeting(rec_dir, meeting_id="m", title="Weekly", date_iso="2026-11-16", transcript_md=line)
    MeetingManager(str(rec_dir)).update_meeting("m", speaker_names={"SPEAKER_00": "Carol"})
    result = search_history_index(rec_dir, index_path, query="Carol")
    assert [m["bestPassage"]["speaker"] for m in result["meetings"]] == ["Carol"]
    assert search_history_index(rec_dir, index_path, query="speaker_00")["meetings"] == []


def test_search_include_text_opt_out_omits_full_passage_text(tmp_path):
    rec_dir = tmp_path / "recordings"
    index_path = tmp_path / "search" / "history-index.sqlite"
    long_line = "Quarterly roadmap review with detailed budget milestones and deliverables."
    _seed_meeting(rec_dir, meeting_id="m1", title="Roadmap", date_iso="2026-11-16", transcript_md=long_line)

    with_text = search_history_index(rec_dir, index_path, query="roadmap")
    assert with_text["meetings"][0]["bestPassage"]["text"] == long_line

    without_text = search_history_index(rec_dir, index_path, query="roadmap", include_text=False)
    hit = without_text["meetings"][0]["bestPassage"]
    assert "text" not in hit
    assert hit["excerpt"]
    assert hit["snippetParts"]
    assert hit["matchedBody"] is True
    assert all("text" not in m for m in without_text["meetings"][0]["matches"])
