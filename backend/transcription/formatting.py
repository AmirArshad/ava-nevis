"""Shared transcript timestamp and Markdown helpers."""

from __future__ import annotations

from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional


def format_timestamp(seconds: Any) -> str:
    """Format seconds as HH:MM:SS or MM:SS."""
    total_seconds = max(0, int(float(seconds or 0)))
    hours = total_seconds // 3600
    minutes = (total_seconds % 3600) // 60
    secs = total_seconds % 60
    if hours > 0:
        return f"{hours:02d}:{minutes:02d}:{secs:02d}"
    return f"{minutes:02d}:{secs:02d}"


def read_recorded_at(value: Any) -> Optional[datetime]:
    """The date the library has for a recording, as local time. None when it has none or it cannot be read."""
    try:
        recorded_at = datetime.fromisoformat(value)
        # The library stores local time without a zone. A date with one is shown there in local time too.
        return recorded_at.astimezone().replace(tzinfo=None) if recorded_at.tzinfo else recorded_at
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def build_transcript_markdown(
    *,
    audio_path: str,
    language_label: str,
    duration: float,
    segments: List[Dict[str, Any]],
    engine_label: Optional[str] = None,
    include_speakers: bool = False,
    dated_at: Optional[datetime] = None,
) -> str:
    """Build AvaNevis transcript Markdown content."""
    audio_file = Path(audio_path)
    stamp = dated_at or datetime.now()
    duration_text = str(timedelta(seconds=max(0, int(duration))))
    lines = [
        "# Audio Transcript",
        "",
        f"**File:** {audio_file.name}",
        f"**Date:** {stamp.strftime('%Y-%m-%d %H:%M:%S')}",
        f"**Duration:** {duration_text}",
        f"**Language:** {language_label}",
    ]
    if engine_label:
        lines.append(f"**Transcribed with:** {engine_label}")
    lines.extend([
        "",
        "---",
        "",
        "## Transcript",
        "",
    ])

    for segment in segments:
        start_time = format_timestamp(segment.get("start", 0))
        end_time = format_timestamp(segment.get("end", 0))
        text = str(segment.get("text", "") or "")
        if include_speakers:
            # Preserve guided-transcript spacing: "**[t - t]** **Speaker:**"
            speaker = f" **{segment.get('speaker')}:**" if segment.get("speaker") else ""
            lines.append(f"**[{start_time} - {end_time}]**{speaker}")
            lines.append(text)
        else:
            lines.append(f"**[{start_time} - {end_time}]**  ")
            lines.append(text)
        lines.append("")

    return "\n".join(lines)
