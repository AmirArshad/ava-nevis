"""What the library accepts and shows of a TinyASR request and result."""

from __future__ import annotations

import pytest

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
