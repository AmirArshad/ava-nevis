"""Summary sidecar path helpers and the writer of a summary, one flushed file after the other."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Dict, Optional

from transcription.captions import write_text_atomic

from .summary_pipeline import render_summary_markdown, validate_summary_json


def sidecar_paths(transcript_path: str) -> Dict[str, str]:
    source = Path(transcript_path)
    base = source.with_suffix("")
    return {
        "jsonPath": str(base.with_suffix(".summary.json")),
        "markdownPath": str(base.with_suffix(".summary.md")),
    }


def save_summary_outputs(
    *,
    summary: Dict[str, Any],
    metadata: Dict[str, Any],
    json_path: str,
    markdown_path: str,
    run_stats: Optional[Dict[str, Any]] = None,
) -> Dict[str, str]:
    json_target = Path(json_path)
    markdown_target = Path(markdown_path)

    metadata_copy = dict(metadata)
    template_tag = metadata_copy.get("template") or metadata_copy.get("tag") or (
        summary.get("template") if isinstance(summary, dict) else None
    )
    validated_summary = validate_summary_json(summary, tag=template_tag)
    json_payload = {"summary": validated_summary, "metadata": metadata_copy}
    if run_stats:
        json_payload["runStats"] = run_stats
    write_text_atomic(json_target, json.dumps(json_payload, ensure_ascii=False, indent=2) + "\n")
    write_text_atomic(markdown_target, render_summary_markdown(validated_summary, metadata_copy))
    return {"jsonPath": str(json_target), "markdownPath": str(markdown_target)}
