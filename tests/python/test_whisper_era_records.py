"""A recording stored by a Whisper-era release stays usable after H-3.

Whisper code and packages left the app in v0.5.0. The stored record below has
the shape earlier releases wrote to meetings.json (Whisper request and result
provenance, a faster-whisper caption sidecar). It must stay readable,
searchable and exportable, and reading it must never rewrite meetings.json.
"""

import json
from pathlib import Path

from backend.meeting_manager import MeetingManager
from backend.search.history_index import search_history_index, sync_history_index
from backend.transcription import captions as transcript_captions


ATTEMPT_ID = "33333333-3333-4333-8333-333333333333"
TRANSCRIPT = (
    "# Meeting Transcription\n\n"
    "**Date:** 2026-03-02\n\n"
    "## Transcript\n\n"
    "**[00:00] SPEAKER_00:** We agreed to ship the quarterly roadmap on Friday.\n\n"
    "**[00:06] SPEAKER_01:** Then the onboarding checklist moves to next sprint.\n"
)
CUES = [
    {"startMs": 0, "endMs": 5_500, "speaker": "SPEAKER_00",
     "text": "We agreed to ship the quarterly roadmap on Friday."},
    {"startMs": 6_000, "endMs": 11_000, "speaker": "SPEAKER_01",
     "text": "Then the onboarding checklist moves to next sprint."},
]


def _seed_whisper_era_recording(recordings: Path) -> tuple[Path, dict]:
    recordings.mkdir(parents=True)
    meeting_id = "20260302_101500"
    audio = recordings / f"meeting_{meeting_id}.opus"
    transcript = recordings / f"meeting_{meeting_id}.md"
    captions = recordings / f"meeting_{meeting_id}.captions.json"
    audio.write_bytes(b"OggS-whisper-era-audio")
    transcript.write_text(TRANSCRIPT, encoding="utf-8")
    captions.write_text(json.dumps(transcript_captions.build_captions_payload(
        cues=CUES,
        source_transcript_hash=transcript_captions.hash_transcript_text(TRANSCRIPT),
        engine="faster-whisper",
        timing_precision="segment",
    ), indent=2), encoding="utf-8")
    record = {
        "id": meeting_id,
        "title": "Roadmap sync",
        "date": "2026-03-02T10:15:00",
        "duration": "00:11",
        "durationSeconds": 11.0,
        "language": "en",
        "model": "small",
        "transcriptionDevice": "cuda",
        "transcriptionComputeType": "float16",
        "audioPath": str(audio),
        "transcriptPath": str(transcript),
        "captionsPath": str(captions),
        "transcriptionStatus": "completed",
        "transcriptionRequest": {
            "schemaVersion": 1, "attemptId": ATTEMPT_ID, "engine": "whisper",
            "language": "en", "modelSize": "small", "artifactRevision": None,
        },
        "transcriptionResult": {
            "schemaVersion": 1, "attemptId": ATTEMPT_ID, "engine": "whisper",
            "language": "en", "modelSize": "small", "device": "cuda", "computeType": "float16",
        },
        "speakerNames": {"SPEAKER_00": "Dana"},
        "tags": ["roadmap"],
    }
    meetings_file = recordings / "meetings.json"
    meetings_file.write_text(json.dumps([record], indent=2), encoding="utf-8")
    return meetings_file, record


def test_whisper_era_record_reads_searches_and_exports_without_rewrite(tmp_path):
    recordings = tmp_path / "recordings"
    meetings_file, record = _seed_whisper_era_recording(recordings)
    stored_bytes = meetings_file.read_bytes()

    manager = MeetingManager(recordings_dir=str(recordings))
    listed = manager.list_meetings()
    meeting = manager.get_meeting(record["id"])

    assert [item["id"] for item in listed] == [record["id"]]
    for key in ("language", "model", "transcriptionDevice", "transcriptionComputeType",
                "speakerNames", "tags", "captionsPath"):
        assert meeting[key] == record[key], key
    assert meeting["transcriptionRequest"]["engine"] == "whisper"
    assert meeting["transcriptionRequest"]["modelSize"] == "small"
    assert meeting["transcriptionResult"]["engine"] == "whisper"
    assert meeting["transcriptionResult"]["device"] == "cuda"

    # Search indexes the old transcript and its caption timing.
    index_path = tmp_path / "search" / "history-index.sqlite"
    stats = sync_history_index(recordings, index_path)
    assert stats["syncedMeetings"] == 1
    hits = search_history_index(recordings, index_path, query="onboarding checklist")
    assert hits["matchedMeetingCount"] == 1
    assert hits["meetings"][0]["meetingId"] == record["id"]
    assert hits["meetings"][0]["bestPassage"]["startSec"] == 6.0

    # The stored faster-whisper caption sidecar still validates for export.
    payload = json.loads(Path(record["captionsPath"]).read_text(encoding="utf-8"))
    assert payload["engine"] == "faster-whisper"
    assert transcript_captions.validate_captions_payload(
        payload,
        expected_transcript_hash=transcript_captions.hash_transcript_text(TRANSCRIPT),
        require_non_empty=True,
    ) == (True, None)

    # Reading, listing and indexing never migrate or rewrite meetings.json.
    assert meetings_file.read_bytes() == stored_bytes
