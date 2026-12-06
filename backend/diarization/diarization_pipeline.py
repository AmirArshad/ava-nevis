"""Runtime speaker diarization pipeline.

Speakrs runs in an isolated native subprocess so unit tests and normal app
startup do not require model downloads or GPU-specific dependencies. Progress is
emitted as structured JSON on stderr and intentionally excludes transcript text
and tokens.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

from .audio_prep import (
    build_audio_conversion_command,
    get_audio_duration_seconds,
    prepare_diarization_audio,
)
from .speaker_segments import merge_speaker_labels
from common.sensitive_text import redact_sensitive_text


DEFAULT_MODEL_REF = "speakrs-community1-vbx"
DEFAULT_ENGINE = "speakrs"
ALLOWED_ENGINES = frozenset({"speakrs"})
UNKNOWN_PROGRESS_ERROR = "Speaker diarization failed."


def _safe_message(message: Any) -> str:
    return redact_sensitive_text(message)


def emit_progress(phase: str, message: str, *, percent: Optional[float] = None) -> None:
    payload: Dict[str, Any] = {
        "type": "progress",
        "feature": "diarization",
        "phase": re.sub(r"[^A-Za-z0-9._-]+", "-", str(phase or "status"))[:80],
        "message": _safe_message(message),
    }

    if percent is not None:
        try:
            payload["percent"] = max(0.0, min(100.0, float(percent)))
        except (TypeError, ValueError):
            pass

    print(json.dumps(payload), file=sys.stderr, flush=True)


def normalize_engine(value: Any) -> str:
    if value in (None, "", "auto"):
        return DEFAULT_ENGINE
    engine = str(value).strip().lower()
    if engine not in ALLOWED_ENGINES:
        raise ValueError("engine must be speakrs")
    return engine


def resolve_diarization_model_ref(engine: str, model_ref: Optional[str] = None) -> str:
    normalize_engine(engine)
    from .speakrs_runner import SPEAKRS_MODEL_ID

    if not model_ref or model_ref == DEFAULT_MODEL_REF:
        return SPEAKRS_MODEL_ID
    return model_ref


def normalize_required_device(value: Any) -> Optional[str]:
    if value in (None, "", "auto"):
        return None

    device = str(value).strip().lower()
    if device not in {"cuda", "mps", "coreml"}:
        raise ValueError("Speaker diarization requires either CUDA or Metal/MPS acceleration; CPU fallback is disabled.")
    return device


def run_diarization(
    audio_path: Path,
    *,
    engine: Optional[str] = None,
    model_ref: str = DEFAULT_MODEL_REF,
    required_device: Optional[str] = None,
) -> Tuple[List[Dict[str, Any]], str, str]:
    resolved_engine = normalize_engine(engine)
    from .speakrs_runner import run_speakrs_diarization

    return run_speakrs_diarization(
        audio_path,
        required_device=required_device,
        model_ref=resolve_diarization_model_ref(resolved_engine, model_ref),
    )


def load_transcript_segments(segments_json_path: str) -> List[Dict[str, Any]]:
    with open(segments_json_path, "r", encoding="utf-8") as handle:
        payload = json.load(handle)

    if isinstance(payload, dict):
        segments = payload.get("segments")
    else:
        segments = payload

    if not isinstance(segments, list):
        raise ValueError("Transcript segments JSON must be a list or an object with a segments list.")

    normalized: List[Dict[str, Any]] = []
    for item in segments:
        if isinstance(item, dict):
            normalized.append(dict(item))
    return normalized


def select_annotation(diarization_result: Any) -> Tuple[Any, str]:
    for field in ("exclusive_speaker_diarization", "speaker_diarization"):
        if isinstance(diarization_result, dict):
            candidate = diarization_result.get(field)
        else:
            candidate = getattr(diarization_result, field, None)

        if candidate is not None:
            return candidate, field

    return diarization_result, "diarization"


def _segment_from_mapping(item: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    try:
        start = float(item.get("start", 0) or 0)
        end = float(item.get("end", 0) or 0)
    except (TypeError, ValueError):
        return None

    speaker = str(item.get("speaker", "") or "").strip()
    if not speaker or end <= start:
        return None

    return {"start": start, "end": end, "speaker": speaker}


def annotation_to_speaker_segments(annotation: Any) -> List[Dict[str, Any]]:
    if isinstance(annotation, list):
        segments = [_segment_from_mapping(item) for item in annotation if isinstance(item, dict)]
        return [segment for segment in segments if segment is not None]

    if not hasattr(annotation, "itertracks"):
        raise ValueError("Unsupported diarization annotation format.")

    speaker_segments: List[Dict[str, Any]] = []
    for turn, _track, speaker in annotation.itertracks(yield_label=True):
        start = float(getattr(turn, "start", 0) or 0)
        end = float(getattr(turn, "end", 0) or 0)
        speaker_label = str(speaker or "").strip()
        if speaker_label and end > start:
            speaker_segments.append({"start": start, "end": end, "speaker": speaker_label})

    return speaker_segments


def build_diarization_result(
    *,
    audio_path: str,
    transcript_segments: Iterable[Dict[str, Any]],
    speaker_segments: Iterable[Dict[str, Any]],
    model_ref: str,
    annotation_source: str,
    device: str,
) -> Dict[str, Any]:
    speaker_turns = [dict(segment) for segment in speaker_segments]
    merged_segments = merge_speaker_labels(transcript_segments, speaker_turns)
    speaker_count = len({segment.get("speaker") for segment in speaker_turns if segment.get("speaker")})

    return {
        "status": "completed",
        "model": model_ref,
        "completedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "audioPath": str(audio_path),
        "speakerCount": speaker_count,
        "annotationSource": annotation_source,
        "device": device,
        "speakerSegments": speaker_turns,
        "segments": merged_segments,
    }


def save_diarization_result(output_json: str, result: Dict[str, Any]) -> None:
    output_path = Path(output_json)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    temp_path = output_path.with_name(f".{output_path.name}.tmp")
    with open(temp_path, "w", encoding="utf-8") as handle:
        json.dump(result, handle, indent=2, ensure_ascii=False)
        handle.write("\n")
    temp_path.replace(output_path)


def diarize_transcript(
    *,
    audio_path: str,
    segments_json_path: str,
    output_json: str,
    model_ref: str = DEFAULT_MODEL_REF,
    ffmpeg_path: str = "ffmpeg",
    required_device: Optional[str] = None,
    engine: Optional[str] = None,
) -> Dict[str, Any]:
    emit_progress("loading-transcript", "Loading transcript segments.", percent=5)
    transcript_segments = load_transcript_segments(segments_json_path)
    resolved_engine = normalize_engine(engine)
    effective_model_ref = resolve_diarization_model_ref(resolved_engine, model_ref)

    with tempfile.TemporaryDirectory(prefix="avanevis-diarization-") as work_dir:
        emit_progress("preparing-audio", "Preparing audio for speaker diarization.", percent=15)
        prepared_audio = prepare_diarization_audio(audio_path, work_dir, ffmpeg_path=ffmpeg_path)
        speaker_segments, annotation_source, device = run_diarization(
            prepared_audio,
            engine=resolved_engine,
            model_ref=effective_model_ref,
            required_device=required_device,
        )

    result = build_diarization_result(
        audio_path=audio_path,
        transcript_segments=transcript_segments,
        speaker_segments=speaker_segments,
        model_ref=effective_model_ref,
        annotation_source=annotation_source,
        device=device,
    )
    save_diarization_result(output_json, result)
    emit_progress("completed", "Speaker diarization completed.", percent=100)
    return result


def main() -> None:
    from common.process_priority import lower_process_priority
    lower_process_priority()

    parser = argparse.ArgumentParser(description="Run local speaker diarization for an AvaNevis transcript")
    parser.add_argument("--validate-setup", action="store_true", help="Validate Speakrs runtime and model access without diarizing audio")
    parser.add_argument(
        "--engine",
        choices=["speakrs"],
        default=DEFAULT_ENGINE,
        help="Diarization engine (default: speakrs)",
    )
    parser.add_argument("--audio", help="Source audio file path")
    parser.add_argument("--segments-json", help="Transcript segments JSON path")
    parser.add_argument("--output-json", help="Output speakers JSON path")
    parser.add_argument("--model-ref", default=DEFAULT_MODEL_REF, help="Speakrs model reference")
    parser.add_argument("--require-device", default=None, help="Require accelerated device: cuda, mps, or coreml")
    parser.add_argument("--ffmpeg", default="ffmpeg", help="ffmpeg executable path")
    args = parser.parse_args()

    try:
        if args.validate_setup:
            engine = normalize_engine(args.engine)
            from .speakrs_runner import validate_speakrs_setup

            result = validate_speakrs_setup(
                model_ref=resolve_diarization_model_ref(engine, args.model_ref),
                required_device=args.require_device,
            )
            emit_progress("ready", "Speaker diarization setup is ready.", percent=100)
            print(json.dumps(result, ensure_ascii=True))
            return

        if not args.audio or not args.segments_json or not args.output_json:
            raise ValueError("--audio, --segments-json, and --output-json are required unless --validate-setup is used.")

        result = diarize_transcript(
            audio_path=args.audio,
            segments_json_path=args.segments_json,
            output_json=args.output_json,
            model_ref=args.model_ref,
            ffmpeg_path=args.ffmpeg,
            required_device=args.require_device,
            engine=args.engine,
        )
        print(json.dumps({**result, "segmentsPath": args.output_json}, ensure_ascii=True))
    except Exception as exc:
        emit_progress("error", UNKNOWN_PROGRESS_ERROR)
        print(f"ERROR: {_safe_message(exc)}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
