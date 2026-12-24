"""Fixed Markdown labels; JSON schema keys and sentinels remain stable."""

from __future__ import annotations

from typing import Any, Dict, List, Tuple

from .language_label_data import FIELD_KEYS, LABELS, PAGE_KEYS, PROFILE_KEYS, SECTION_KEYS, TAG_KEYS


def _group(name: str, keys: Tuple[str, ...]) -> Dict[str, Dict[str, str]]:
    """One group of labels per language, by key. A missing or extra word fails here, not on a page."""
    return {
        language: dict(zip(keys, groups[name].split(" | "), strict=True))
        for language, groups in LABELS.items()
    }


_PAGE_LABELS = _group("page", PAGE_KEYS)
TAG_META_LABELS: Dict[str, str] = {language: page["tag"] for language, page in _PAGE_LABELS.items()}
FORMAT_META_LABELS: Dict[str, str] = {language: page["format"] for language, page in _PAGE_LABELS.items()}
PROFILE_LABELS: Dict[str, Tuple[str, ...]] = {
    language: tuple(profiles.values()) for language, profiles in _group("profiles", PROFILE_KEYS).items()
}
TAG_DISPLAY_LABELS = _group("tags", TAG_KEYS)
TEMPLATE_FIELD_LABELS = _group("fields", FIELD_KEYS)
TEMPLATE_SECTION_LABELS = _group("sections", SECTION_KEYS)

_ROW_KEYS = (
    "title", "topics", "decisions", "action_items", "risks", "open_questions", "empty", "untitled",
    "profile", "model", "generated", "owner", "due", "timestamp", "timestamps",
)
# The words of the plain meeting page, in the order of `_ROW_KEYS`.
LANGUAGE_LABELS: Dict[str, List[str]] = {
    language: [
        {**page, **TEMPLATE_SECTION_LABELS[language], **TEMPLATE_FIELD_LABELS[language]}[key]
        for key in _ROW_KEYS
    ]
    for language, page in _PAGE_LABELS.items()
}


def get_localized_labels(language: str = "en") -> Dict[str, Any]:
    """Return merged localized UI/Markdown labels for ``language``, or the English ones."""
    lang = language if language in LANGUAGE_LABELS else "en"
    return {
        **dict(zip(_ROW_KEYS, LANGUAGE_LABELS[lang])),
        "tag": TAG_META_LABELS[lang],
        "format": FORMAT_META_LABELS[lang],
        "sections": dict(TEMPLATE_SECTION_LABELS[lang]),
        "fields": dict(TEMPLATE_FIELD_LABELS[lang]),
        "tag_names": dict(TAG_DISPLAY_LABELS[lang]),
    }
