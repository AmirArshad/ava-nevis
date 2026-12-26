"""Real Python persistence tests for Qwen3-ASR normalization, capture manifest, and MeetingManager."""

from __future__ import annotations

import json
import sys
import uuid
from pathlib import Path

import pytest

_BACKEND_DIR = str(Path(__file__).resolve().parents[2] / "backend")
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

from audio.capture_manifest import (
    CaptureManifestCoordinator,
    CaptureManifestError,
    parse_transcription_selection_argument,
)
from meeting_manager import MeetingManager
from meetings.normalization import (
    build_pending_transcript_placeholder,
    QWEN3_ASR_BOUNDARY_POLICY,
    QWEN3_ASR_MAX_CONTEXT_CHARS,
    QWEN3_ASR_SUPPORTED_LANGUAGES,
    REQUEST_ENGINES,
    RESULT_ENGINES,
    TranscriptionMetadataError,
    normalize_transcription_request,
    normalize_transcription_result,
    public_transcription_provenance,
)
from transcription.captions import (
    build_caption_cues,
    build_captions_payload,
    hash_transcript_text,
    write_captions_sidecar_atomic,
)


VALID_REV = "a" * 40
VALID_RUNTIME_ID = "crispasr-win-x64-cpu-v0.8.60"


def _make_qwen3_request(attempt_id: str | None = None, **overrides) -> dict:
    payload = {
        "schemaVersion": 1,
        "attemptId": attempt_id or str(uuid.uuid4()),
        "engine": "qwen3-asr",
        "modelId": "qwen3-asr-0.6b",
        "variant": "0.6b",
        "artifactRevision": VALID_REV,
        "runtimeId": VALID_RUNTIME_ID,
        "device": "cpu",
        "language": "fa",
        "boundaryPolicy": QWEN3_ASR_BOUNDARY_POLICY,
        "contextTerms": "hypertension, metformin 500mg، می\u200cشود",
    }
    payload.update(overrides)
    return payload


def _make_qwen3_result(attempt_id: str, **overrides) -> dict:
    payload = {
        "schemaVersion": 1,
        "attemptId": attempt_id,
        "engine": "qwen3-asr",
        "transcriptionEngine": "qwen3-asr",
        "modelId": "qwen3-asr-0.6b",
        "transcriptionModelId": "qwen3-asr-0.6b",
        "variant": "0.6b",
        "artifactRevision": VALID_REV,
        "runtimeId": VALID_RUNTIME_ID,
        "boundaryPolicy": QWEN3_ASR_BOUNDARY_POLICY,
        "language": "fa",
        "detectedLanguage": "fa",
        "languageSource": "qwen3-asr-detected",
        "device": "cpu",
        "transcriptionDevice": "cpu",
        "computeType": "Q4_K",
        "transcriptionComputeType": "Q4_K",
    }
    payload.update(overrides)
    return payload


def test_qwen3_asr_in_request_and_result_engines():
    assert "qwen3-asr" in REQUEST_ENGINES
    assert "qwen3-asr" in RESULT_ENGINES
    assert len(QWEN3_ASR_SUPPORTED_LANGUAGES) == 30
    assert "fa" in QWEN3_ASR_SUPPORTED_LANGUAGES


def test_normalize_qwen3_asr_request_accepts_valid_shapes_and_bounds_context():
    req = normalize_transcription_request(_make_qwen3_request(), require_explicit=True)
    assert req["engine"] == "qwen3-asr"
    assert req["modelId"] == "qwen3-asr-0.6b"
    assert req["variant"] == "0.6b"
    assert req["artifactRevision"] == VALID_REV
    assert req["runtimeId"] == VALID_RUNTIME_ID
    assert req["device"] == "cpu"
    assert req["language"] == "fa"
    assert req["boundaryPolicy"] == QWEN3_ASR_BOUNDARY_POLICY
    assert "\u200c" in req["contextTerms"]

    # 1.7b without optional fields + metal device + long context capped at 1000 chars.
    long_ctx = ("metformin " * 200).strip()
    req_17 = normalize_transcription_request(
        {
            "schemaVersion": 1,
            "attemptId": str(uuid.uuid4()),
            "engine": "qwen3-asr",
            "modelId": "qwen3-asr-1.7b",
            "artifactRevision": VALID_REV,
            "runtimeId": "crispasr-mac-arm64-metal-v0.8.60",
            "device": "metal",
            "language": "auto",
            "boundaryPolicy": QWEN3_ASR_BOUNDARY_POLICY,
            "contextTerms": long_ctx,
        },
        require_explicit=True,
    )
    assert req_17["modelId"] == "qwen3-asr-1.7b"
    assert req_17["device"] == "metal"
    assert req_17["language"] == "auto"
    assert "variant" not in req_17
    assert len(req_17["contextTerms"]) <= QWEN3_ASR_MAX_CONTEXT_CHARS


@pytest.mark.parametrize(
    "bad_override",
    [
        {"modelId": "qwen3-asr-99b"},
        {"variant": "1.7b"},  # mismatches qwen3-asr-0.6b
        {"artifactRevision": "not-a-40-hex-hash"},
        {"runtimeId": "../escape"},
        {"language": "xx"},
        {"device": "tpu"},
        {"boundaryPolicy": "parakeet-boundaries-v1"},
        {"contextTerms": ["not", "a", "string"]},
    ],
)
def test_normalize_qwen3_asr_request_rejects_invalid_fields(bad_override):
    with pytest.raises(TranscriptionMetadataError) as exc_info:
        normalize_transcription_request(_make_qwen3_request(**bad_override), require_explicit=True)
    assert exc_info.value.code == "INVALID_TRANSCRIPTION_REQUEST"


@pytest.mark.parametrize("compute_type", ["Q4_K", "Q8_0"])
def test_normalize_qwen3_asr_result_normalizes_metal_and_compute_type(compute_type):
    attempt_id = str(uuid.uuid4())
    res = normalize_transcription_result(
        _make_qwen3_result(attempt_id, device="metal", transcriptionDevice="metal",
                           computeType=compute_type, transcriptionComputeType=compute_type),
        attempt_id=attempt_id,
    )
    assert res["engine"] == "qwen3-asr"
    assert res["modelId"] == "qwen3-asr-0.6b"
    assert res["device"] == "mps"
    assert res["computeType"] == compute_type.lower()
    assert res["detectedLanguage"] == "fa"
    assert res["languageSource"] == "qwen3-asr-detected"

    # Public provenance preserves valid Qwen3-ASR request and result.
    meeting = public_transcription_provenance({
        "id": "20261217_120000",
        "transcriptionRequest": _make_qwen3_request(attempt_id),
        "transcriptionResult": _make_qwen3_result(attempt_id, device="metal"),
    })
    assert meeting["transcriptionRequest"]["engine"] == "qwen3-asr"
    assert meeting["transcriptionResult"]["engine"] == "qwen3-asr"
    assert meeting["transcriptionResult"]["device"] == "mps"


def test_normalize_qwen3_asr_result_rejects_invalid_detected_language():
    attempt_id = str(uuid.uuid4())
    with pytest.raises(TranscriptionMetadataError) as exc_info:
        normalize_transcription_result(
            _make_qwen3_result(attempt_id, detectedLanguage="zz"),
            attempt_id=attempt_id,
        )
    assert exc_info.value.code == "INVALID_TRANSCRIPTION_RESULT"


def test_capture_manifest_persists_and_reloads_qwen3_asr_selection(tmp_path):
    output_audio = tmp_path / "meeting_20261217_120000.opus"
    req = _make_qwen3_request()

    parsed = parse_transcription_selection_argument(json.dumps(req))
    assert parsed["engine"] == "qwen3-asr"
    assert parsed["modelId"] == "qwen3-asr-0.6b"

    coord = CaptureManifestCoordinator.create(
        output_audio,
        started_at_ns=123456,
        started_at_iso="2026-12-17T12:00:00Z",
        transcription_selection=req,
    )
    session_dir = coord.session_dir
    coord.close()

    reopened = CaptureManifestCoordinator.open_existing(session_dir, lock_timeout=1.0)
    try:
        data = reopened.to_dict()
        assert data["transcriptionSelection"]["engine"] == "qwen3-asr"
        assert data["transcriptionSelection"]["modelId"] == "qwen3-asr-0.6b"
        assert data["transcriptionSelection"]["attemptId"] == req["attemptId"]
    finally:
        reopened.close()

    with pytest.raises(CaptureManifestError, match="UNKNOWN_ENGINE"):
        parse_transcription_selection_argument(json.dumps({**req, "engine": "bogus-asr"}))


def test_meeting_manager_add_stage_retry_and_commit_qwen3_asr(tmp_path):
    recordings_dir = tmp_path / "recordings"
    recordings_dir.mkdir()
    manager = MeetingManager(str(recordings_dir))

    src_audio = recordings_dir / "temp_recording.opus"
    src_audio.write_bytes(b"OggS-fake-opus-payload")
    src_md = recordings_dir / "temp_recording.md"
    src_md.write_text(build_pending_transcript_placeholder(src_audio.name), encoding="utf-8")

    # 1. Add meeting with a Qwen3-ASR transcriptionRequest (initial capture).
    attempt1 = str(uuid.uuid4())
    req1 = _make_qwen3_request(attempt1, language="fa", device="cpu")
    added = manager.add_meeting(
        str(src_audio),
        str(src_md),
        duration=45.0,
        language="fa",
        model="qwen3-asr-0.6b",
        title="Persian Clinic Note",
        transcription_status="pending",
        transcription_request=req1,
    )
    assert added["transcriptionStatus"] == "pending"
    assert added["transcriptionRequest"]["engine"] == "qwen3-asr"
    assert added["transcriptionRequest"]["attemptId"] == attempt1

    # 2. Stage a retry request for Qwen3-ASR 1.7B on metal.
    attempt2 = str(uuid.uuid4())
    req2 = _make_qwen3_request(
        attempt2,
        modelId="qwen3-asr-1.7b",
        variant="1.7b",
        device="metal",
        language="auto",
    )
    staged = manager.stage_transcription_request(added["id"], req2)
    assert staged["transcriptionStatus"] == "pending"
    assert staged["transcriptionRequest"]["engine"] == "qwen3-asr"
    assert staged["transcriptionRequest"]["modelId"] == "qwen3-asr-1.7b"
    assert staged["transcriptionRequest"]["attemptId"] == attempt2

    # 3. Commit the Qwen3-ASR attempt with candidate transcript + captions sidecar.
    audio_path = Path(staged["audioPath"])
    candidate_md = audio_path.parent / f"{audio_path.stem}.transcript-{attempt2}.md"
    transcript_body = "# Transcript\n\nبیمار با تشخیص hypertension مراجعه کرد.\n"
    candidate_md.write_text(transcript_body, encoding="utf-8")

    candidate_captions = audio_path.parent / f"{audio_path.stem}.captions-{attempt2}.json"
    cues, precision = build_caption_cues(
        [{"start": 0.0, "end": 4.0, "text": "بیمار با تشخیص hypertension مراجعه کرد."}],
        audio_duration=45.0,
    )
    captions_payload = build_captions_payload(
        source_transcript_hash=hash_transcript_text(transcript_body),
        engine="qwen3-asr",
        cues=cues,
        timing_precision=precision,
    )
    write_captions_sidecar_atomic(candidate_captions, captions_payload)

    committed = manager.commit_transcription_attempt(
        added["id"],
        attempt_id=attempt2,
        candidate_path=str(candidate_md),
        captions_candidate_path=str(candidate_captions),
        result=_make_qwen3_result(
            attempt2,
            modelId="qwen3-asr-1.7b",
            transcriptionModelId="qwen3-asr-1.7b",
            variant="1.7b",
            device="metal",
            transcriptionDevice="metal",
        ),
        cancel_generation=0,
        delete_generation=0,
    )
    assert committed is not None
    assert committed["transcriptionStatus"] == "completed"
    assert committed["transcriptionEngine"] == "qwen3-asr"
    assert committed["transcriptionModelId"] == "qwen3-asr-1.7b"
    assert committed["model"] == "qwen3-asr-1.7b"
    assert committed["transcriptionDevice"] == "mps"
    assert committed["transcriptionComputeType"] == "q4_k"
    assert committed["detectedLanguage"] == "fa"
    assert committed["languageSource"] == "qwen3-asr-detected"
    assert committed["transcriptionResult"]["engine"] == "qwen3-asr"
    assert committed["transcriptionResult"]["modelId"] == "qwen3-asr-1.7b"
    assert committed["transcriptionResult"]["device"] == "mps"

    # Reload from disk and verify provenance survives cleanly.
    reloaded = manager.get_meeting(added["id"])
    assert reloaded["transcriptionEngine"] == "qwen3-asr"
    assert reloaded["transcriptionModelId"] == "qwen3-asr-1.7b"
    assert reloaded["transcriptionResult"]["engine"] == "qwen3-asr"
    assert reloaded["transcriptionRequest"]["engine"] == "qwen3-asr"
