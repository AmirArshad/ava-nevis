"""Constants and text helpers shared by the History search index modules."""

from __future__ import annotations

import re
from typing import Any

INDEX_SCHEMA_VERSION = "6"
# Its value equals `last_synced_at` while every write since the build has erased what it deleted. v0.5.4 opens
# the same index, does not erase, and moves only `last_synced_at`.
ERASED_AS_OF_KEY = "erased_as_of"
SNIPPET_START = "\x01"
SNIPPET_END = "\x02"

_HSPACE_RE = re.compile(r"[ \t]+")

_MEETING_NORM_CACHE = None


def _get_meeting_norm():
    global _MEETING_NORM_CACHE
    if _MEETING_NORM_CACHE is None:
        from meetings import normalization as meeting_norm
        _MEETING_NORM_CACHE = meeting_norm
    return _MEETING_NORM_CACHE


def _strip_sentinels(value: Any) -> str:
    cleaned = value if type(value) is str else str(value or "")
    if SNIPPET_START in cleaned:
        cleaned = cleaned.replace(SNIPPET_START, "")
    if SNIPPET_END in cleaned:
        cleaned = cleaned.replace(SNIPPET_END, "")
    if "\t" in cleaned or "  " in cleaned:
        cleaned = _HSPACE_RE.sub(" ", cleaned)
    return cleaned.strip()


def _clean_inline(value: Any) -> str:
    cleaned = value if type(value) is str else str(value or "")
    if SNIPPET_START in cleaned:
        cleaned = cleaned.replace(SNIPPET_START, "")
    if SNIPPET_END in cleaned:
        cleaned = cleaned.replace(SNIPPET_END, "")
    return " ".join(cleaned.split())
