"""What the library accepts and shows of a TinyASR request and result."""

from __future__ import annotations

import json

import pytest

from backend.meeting_manager import MeetingManager

from meetings.normalization import (
    TranscriptionMetadataError,
    normalize_transcription_request,
    normalize_transcription_result,
    public_transcription_provenance,
)

ATTEMPT = "11111111-1111-4111-8111-111111111111"
REQUEST = {
    "schemaVersion": 1, "attemptId": ATTEMPT, "engine": "tinyasr", "modelId": "tinyasr-fa", "variant": "fa, beam 1",
    "artifactRevision": "a" * 40, "language": "fa",
}
RESULT = {**REQUEST, "device": "cpu", "computeType": "int4"}


@pytest.mark.parametrize(("model", "variant", "language"), [
    ("tinyasr-fa", "fa, beam 1", "fa"), ("tinyasr-nl-sv-no-da-is-af", "no-Bokmål, beam 1", "nb"),
    ("tinyasr-bg-sr-hr-bs-sl-mk", "sr_latn, beam 1", "sr-Latn"), ("tinyasr-later", "later, beam 4", "xx"),
    ("tinyasr-fa-v2", "fa, beam 1, evened out", "fa"),
])
def test_a_request_and_its_result_stay_as_they_are(model, variant, language):
    fields = {"modelId": model, "variant": variant, "language": language}
    assert normalize_transcription_request({**REQUEST, **fields}, require_explicit=True) == {**REQUEST, **fields}
    assert normalize_transcription_result({**RESULT, **fields}) == {**RESULT, **fields, "transcriptHash": None}
    shown = public_transcription_provenance({"transcriptionRequest": {**REQUEST, **fields}, "transcriptionResult": {**RESULT, **fields}})
    assert shown["transcriptionResult"]["variant"] == variant


@pytest.mark.parametrize("fields", [
    {"language": "auto"}, {"language": ""}, {"language": "fa/../x"}, {"language": "sr-latn"}, {"modelId": "parakeet"}, {"modelId": "tinyasr-../x"},
    {"modelId": None}, {"variant": ""}, {"variant": "fa, beam x"}, {"variant": "<b>, beam 1"}, {"artifactRevision": None}, {"artifactRevision": "main"},
])
def test_anything_else_is_refused(fields):
    for normalize, value in ((normalize_transcription_request, REQUEST), (normalize_transcription_result, RESULT)):
        with pytest.raises(TranscriptionMetadataError):
            normalize({**value, **fields})


@pytest.mark.parametrize(("request_", "is_unreadable"), [
    ({**REQUEST, "schemaVersion": 2}, True), ({**REQUEST, "engine": "later"}, True), ("text", True), (REQUEST, False), (None, False),
    # An older version of the app saved these two fields and no engine.
    ({"language": "fa", "modelSize": "tiny"}, False),
])
def test_a_request_that_cannot_be_read_is_not_taken_for_none(request_, is_unreadable):
    shown = public_transcription_provenance({"transcriptionRequest": request_, "transcriptionRequestUnreadable": True})
    assert shown.get("transcriptionRequestUnreadable", False) is is_unreadable
    assert ("transcriptionRequest" in shown) is (request_ is REQUEST)


@pytest.mark.parametrize("field", ["languageDoubt", "partlyReadable"])
@pytest.mark.parametrize("engine", ["tinyasr", "whisper", "unknown"])
def test_what_is_said_about_a_transcript_is_true_or_nothing(engine, field):
    result = {
        "tinyasr": RESULT, "unknown": {"schemaVersion": 1, "engine": "unknown"},
        "whisper": {"schemaVersion": 1, "attemptId": ATTEMPT, "engine": "whisper", "language": "en", "modelSize": "small", "device": "cpu", "computeType": "int8"},
    }[engine]
    for value, kept in ((True, engine != "unknown"), (False, False), ("yes", False), (1, False), (None, False), ({}, False)):
        assert normalize_transcription_result({**result, field: value}).get(field, False) is kept
    assert field not in normalize_transcription_result(result)


@pytest.mark.parametrize(("fields", "kept"), [
    ({"partlyReadable": True, "unreadableSeconds": 12.5}, 12.5), ({"partlyReadable": True, "unreadableSeconds": 3}, 3),
    ({"partlyReadable": True}, None), ({"unreadableSeconds": 12.5}, None), ({"partlyReadable": False, "unreadableSeconds": 12.5}, None),
    *(({"partlyReadable": True, "unreadableSeconds": value}, None) for value in (0, -1, True, "12", None, float("nan"), float("inf"), [])),
])
def test_the_time_that_could_not_be_read_is_a_number_beside_the_fact(fields, kept):
    result = normalize_transcription_result({**RESULT, **fields})
    assert result.get("unreadableSeconds") == kept and ("unreadableSeconds" in result) is (kept is not None)


def test_only_the_transcript_that_was_checked_gets_or_loses_the_doubt(tmp_path):
    (tmp_path / "meeting_20261230_120000.wav").write_bytes(b"audio")
    (tmp_path / "meeting_20261230_120000.md").write_text("# Audio Transcript\n\nHello.\n", encoding="utf-8")
    library = tmp_path / "meetings.json"
    row = {
        "id": "20261230_120000", "title": "Talk", "date": "2026-12-30T12:00:00", "duration": "1:05", "language": "fa", "model": "tinyasr-fa",
        "audioPath": str(tmp_path / "meeting_20261230_120000.wav"), "transcriptPath": str(tmp_path / "meeting_20261230_120000.md"),
        "transcriptionStatus": "completed", "transcriptionResult": {**RESULT, "madeUpFact": 1},
    }
    library.write_text(json.dumps([row]), encoding="utf-8")
    manager = MeetingManager(recordings_dir=str(tmp_path))

    def stored():
        return json.loads(library.read_text(encoding="utf-8"))[0]["transcriptionResult"]

    for attempt in (None, "", "22222222-2222-4222-8222-222222222222"):
        with pytest.raises(ValueError, match="STALE_TRANSCRIPTION_ATTEMPT"):
            manager.update_meeting(row["id"], language_doubt=True, expected_transcription_attempt_id=attempt)
    assert "languageDoubt" not in stored()
    shown = manager.update_meeting(row["id"], language_doubt=True, expected_transcription_attempt_id=ATTEMPT)
    assert shown["transcriptionResult"]["languageDoubt"] is True
    assert stored() == {**RESULT, "madeUpFact": 1, "languageDoubt": True}
    manager.update_meeting(row["id"], title="Other")
    assert stored()["languageDoubt"] is True
    manager.update_meeting(row["id"], language_doubt=False, expected_transcription_attempt_id=ATTEMPT)
    assert stored() == {**RESULT, "madeUpFact": 1}
