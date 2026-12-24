"""Numbers about one summary run, kept beside the summary in its JSON sidecar.

The block holds numbers and the fixed names below, never text from the
transcript, a prompt or a reply. Collecting it must not be able to fail a
summary: whatever goes wrong here leaves a number out, or the whole block.
Blocks written before the check of the transcript's language was removed start
with a prompt of the kind `transcript-check`.
"""

from __future__ import annotations

import functools
import hashlib
import json
import re
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from .llama_runtime import LlamaServerHttpError, SUMMARY_ERROR_CONTEXT_OVERFLOW, load_summary_prompt_messages

RUN_STATS_VERSION = 1
# A run that sends more prompts keeps the first ones; `promptCount` still counts all.
MAX_LISTED_PROMPTS = 500
MAX_TOKENS = 1_000_000
MAX_COUNT = 1_000_000
MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000

_AGAIN_KINDS = ("chunk-retry", "chunk-repair", "merge-retry", "merge-repair")


def _never_raises(method):
    @functools.wraps(method)
    def guarded(*args, **kwargs):
        try:
            return method(*args, **kwargs)
        except Exception:  # noqa: BLE001 - a number is never worth a summary
            return None
    return guarded


def _bounded_int(value: Any, low: int, high: int) -> Optional[int]:
    return value if type(value) is int and low <= value <= high else None


def _messages_key(messages: List[Dict[str, str]]) -> str:
    pairs = [[message["role"], message["content"]] for message in messages]
    return hashlib.sha256(json.dumps(pairs).encode("ascii")).hexdigest()


def _prompt_kind(prompt_path: str) -> str:
    """The kind of a prompt, from the file name the runner gives it."""
    name = Path(prompt_path).name.removesuffix(".prompt.txt")
    if name.endswith("-language"):
        return "summary-check"
    match = re.fullmatch(r"(?:(chunk)-\d+|(?:final-merge|merge-\d+))(?:-(retry|repair)-\d+)?", name)
    if match is None:
        return "other"
    base = match.group(1) or "merge"
    return f"{base}-{match.group(2)}" if match.group(2) else base


class SummaryRunStats:
    def __init__(self) -> None:
        self._started = time.monotonic()
        self._context_tokens: Any = None
        self._build: Any = None
        self._measured: Dict[str, int] = {}
        self._sent: set = set()
        self._prompts: List[Dict[str, Any]] = []
        self._prompt_count = 0
        self._again_count = 0
        self._counts = {"chunks": 0, "merges": 0, "splits": 0}

    @_never_raises
    def set_runtime(self, *, build: Any = None, context_tokens: Any = None) -> None:
        """What the runtime reports about itself. None leaves an earlier value alone."""
        self._build = self._build if build is None else build
        self._context_tokens = self._context_tokens if context_tokens is None else context_tokens

    @_never_raises
    def add(self, name: str) -> None:
        """Count one finished chunk or merge, or one chunk or merge that was split."""
        self._counts[name] += 1

    @_never_raises
    def remember_tokens(self, messages: List[Dict[str, str]], tokens: int) -> None:
        """Keep the exact size of a prompt. It is only reported if that prompt is sent."""
        self._measured[_messages_key(messages)] = tokens

    def watch(self, run_prompt: Callable[..., str]) -> Callable[..., str]:
        """`run_prompt`, with every prompt it sends written down in order."""
        def watched(runtime: Dict[str, Any], prompt_path: str, max_tokens: int) -> str:
            entry = self._record_sent(prompt_path)
            try:
                return run_prompt(runtime, prompt_path, max_tokens)
            except LlamaServerHttpError as exc:
                self._record_refused(entry, exc)
                raise
        return watched

    @_never_raises
    def _record_sent(self, prompt_path: str) -> Dict[str, Any]:
        self._prompt_count += 1
        entry: Dict[str, Any] = {"kind": _prompt_kind(prompt_path)}
        # Listed before it is measured, so an unreadable prompt file still counts as sent.
        if len(self._prompts) < MAX_LISTED_PROMPTS:
            self._prompts.append(entry)
        try:
            key = _messages_key(load_summary_prompt_messages(prompt_path))
            tokens = _bounded_int(self._measured.get(key), 1, MAX_TOKENS)
            if tokens is not None:
                entry["tokens"] = tokens
            # The runner asks the same thing again when the first reply was not
            # usable. A split chunk keeps the file name but has another prompt.
            if entry["kind"] in ("chunk", "merge"):
                sent = f"{Path(prompt_path).name}:{key}"
                if sent in self._sent:
                    entry["kind"] += "-retry"
                self._sent.add(sent)
        finally:
            self._again_count += entry["kind"] in _AGAIN_KINDS
        return entry

    @_never_raises
    def _record_refused(self, entry: Dict[str, Any], error: LlamaServerHttpError) -> None:
        if error.code != SUMMARY_ERROR_CONTEXT_OVERFLOW:
            return
        entry["refused"] = True
        # The server names the size of a prompt it refuses, also when nobody measured it first.
        tokens = _bounded_int((error.details or {}).get("promptTokens"), 1, MAX_TOKENS)
        if "tokens" not in entry and tokens is not None:
            entry["tokens"] = tokens

    @_never_raises
    def to_block(self) -> Dict[str, Any]:
        """The block for the sidecar. A number that is missing or out of range is left out."""
        numbers = {
            "runtimeBuild": _bounded_int(self._build, 1, MAX_COUNT),
            "contextTokens": _bounded_int(self._context_tokens, 1, MAX_TOKENS),
            "durationMs": _bounded_int(round((time.monotonic() - self._started) * 1000), 0, MAX_DURATION_MS),
            **{name: _bounded_int(count, 0, MAX_COUNT) for name, count in self._counts.items()},
            "retries": _bounded_int(self._again_count, 0, MAX_COUNT),
            "promptCount": _bounded_int(self._prompt_count, 0, MAX_COUNT),
        }
        return {
            "version": RUN_STATS_VERSION,
            **{name: number for name, number in numbers.items() if number is not None},
            "prompts": [dict(entry) for entry in self._prompts],
        }
