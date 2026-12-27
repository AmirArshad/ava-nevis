"""The last checks before a new transcript replaces the old one, which the commit deletes."""

import json
from pathlib import Path

import pytest

from backend.meeting_manager import MeetingManager
from backend.transcription import captions as transcript_captions
from meetings.normalization import TranscriptionMetadataError, expected_attempt_captions_name
from test_transcription_engine_metadata import ATTEMPT_ID, _agreed, _request, _result, _seed_meeting, _write_candidate

NEW_TEXT = "# Transcript\n\nnew"


def _staged(tmp_path):
    manager, meeting = _seed_meeting(tmp_path)
    manager.stage_transcription_request(meeting["id"], _request("parakeet"), cancel_generation=1, delete_generation=1)
    return manager, meeting


def _commit(manager, meeting, candidate, *, cancel=1, delete=1, engine="parakeet", captions=None):
    return manager.commit_transcription_attempt(
        meeting["id"], attempt_id=ATTEMPT_ID, candidate_path=str(candidate), result=_result(engine),
        cancel_generation=cancel, delete_generation=delete, captions_candidate_path=captions,
        replacement_stamp=_agreed(manager, meeting),
    )


def _assert_refused(manager, meeting, code, candidate, **options):
    with pytest.raises(TranscriptionMetadataError) as error:
        _commit(manager, meeting, candidate, **options)
    assert error.value.code == code
    saved = manager.get_meeting(meeting["id"])
    assert saved["transcriptPath"] == meeting["transcriptPath"]
    assert Path(saved["transcriptPath"]).read_text(encoding="utf-8") == "# Transcript\n\nhello"


def _captions(meeting, candidate, *, name=None, payload=None):
    path = candidate.with_name(name or expected_attempt_captions_name(meeting["audioPath"], ATTEMPT_ID))
    payload = payload or transcript_captions.build_captions_payload(
        source_transcript_hash=transcript_captions.hash_transcript_text(NEW_TEXT),
        engine="parakeet",
        cues=[{"startMs": 0, "endMs": 1200, "text": "new"}],
        timing_precision="word",
    )
    path.write_text(json.dumps(payload), encoding="utf-8")
    return str(path)


@pytest.mark.parametrize("cancel, delete", [(2, 1), (1, 2), (0, 1), (1, 0)])
def test_an_attempt_that_was_cancelled_or_deleted_meanwhile_cannot_commit(tmp_path, cancel, delete):
    manager, meeting = _staged(tmp_path)
    candidate = _write_candidate(meeting, ATTEMPT_ID, NEW_TEXT)
    _assert_refused(manager, meeting, "TRANSCRIPTION_ATTEMPT_SUPERSEDED", candidate, cancel=cancel, delete=delete)


@pytest.mark.parametrize("case", ["another file", "empty", "another engine"])
def test_a_wrong_result_cannot_replace_the_transcript(tmp_path, case):
    manager, meeting = _staged(tmp_path)
    candidate = _write_candidate(meeting, ATTEMPT_ID, " \n" if case == "empty" else NEW_TEXT)
    if case == "another file":
        candidate = candidate.rename(candidate.with_name("another-recording.md"))
    engine = "whisper" if case == "another engine" else "parakeet"
    _assert_refused(manager, meeting, "INVALID_TRANSCRIPTION_RESULT", candidate, engine=engine)


@pytest.mark.parametrize("wrong", [{"name": "another-recording.captions.json"}, {"payload": {"words": "damaged"}}])
def test_wrong_captions_stop_the_commit(tmp_path, wrong):
    manager, meeting = _staged(tmp_path)
    candidate = _write_candidate(meeting, ATTEMPT_ID, NEW_TEXT)
    _assert_refused(manager, meeting, "INVALID_TRANSCRIPTION_RESULT", candidate,
                    captions=_captions(meeting, candidate, **wrong))


def test_the_same_attempt_without_a_fault_is_saved(tmp_path):
    manager, meeting = _staged(tmp_path)
    candidate = _write_candidate(meeting, ATTEMPT_ID, NEW_TEXT)
    saved = _commit(manager, meeting, candidate, captions=_captions(meeting, candidate))
    assert Path(saved["transcriptPath"]).read_text(encoding="utf-8") == NEW_TEXT


def test_one_new_speaker_name_keeps_the_others(tmp_path):
    manager, meeting = _seed_meeting(tmp_path)
    manager.update_meeting_ai(meeting["id"], diarization={
        "status": "completed", "speakerNames": {"SPEAKER_00": "First", "SPEAKER_01": "Second"}})
    manager.update_meeting_ai(meeting["id"], diarization={"speakerNames": {"SPEAKER_01": "Changed"}})
    names = manager.get_meeting(meeting["id"])["ai"]["diarization"]["speakerNames"]
    assert names == {"SPEAKER_00": "First", "SPEAKER_01": "Changed"}


def test_a_saved_request_ends_the_exclusion_from_resume(tmp_path):
    manager, meeting = _seed_meeting(tmp_path)
    assert manager.exclude_incomplete_transcription(meeting["id"])["transcriptionResumeExcluded"] is True
    staged = manager.stage_transcription_request(meeting["id"], _request("parakeet"))
    assert staged["transcriptionStatus"] == "pending"
    listed = MeetingManager(recordings_dir=str(tmp_path / "recordings")).list_meetings()[0]
    assert "transcriptionResumeExcluded" not in listed
