"""Retention clock for Recently Deleted (30 days + 24-hour second-check grace).

Rules:
- An entry is retained for 30 days from ``deletedAt`` (or from the first check if ``deletedAt`` is
  in the future, or from ``latestSeenAt`` if deleted while the clock was behind).
- ``clock.json`` in ``recently-deleted/`` records ``latestSeenAt``, optional ``earlierSince``,
  ``dueFirstSeen`` (first check that saw an entry past 30 days) and ``clockStart`` (effective start
  for entries with a future or behind-clock deletion time).
- An entry is removed only when a check at least 24 hours after ``dueFirstSeen[token]`` still finds
  it past 30 days, counted with ``latestSeenAt``.
- A clock that went backwards (``now < latestSeenAt``) removes nothing and forgets nothing. Only a
  clock that stays earlier and advances normally for 24 hours lowers ``latestSeenAt``.
- A missing or damaged ``clock.json`` starts the 24 hours again and removes nothing.
- If ``clock.json`` cannot be written, nothing is removed.
"""

from __future__ import annotations

import json
import math
import os
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from .recently_deleted_io import CLOCK_FILENAME, atomic_write_json, is_link, is_valid_token

RETENTION_DAYS = 30
RETENTION_SECONDS = RETENTION_DAYS * 86400
GRACE_SECONDS = 24 * 3600
CLOCK_SCHEMA_VERSION = 1

_MIN_YEAR = 1970
_MAX_YEAR = 9999


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def format_utc_iso(dt: datetime) -> str:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_utc_iso(value: object) -> Optional[datetime]:
    """Parse a strict UTC ISO-8601 timestamp string. Rejects naive, non-string or out-of-range values."""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return None
    dt = dt.astimezone(timezone.utc)
    if dt.year < _MIN_YEAR or dt.year > _MAX_YEAR:
        return None
    return dt


@dataclass
class ClockState:
    latest_seen_at: Optional[datetime] = None
    earlier_since: Optional[datetime] = None
    due_first_seen: Dict[str, datetime] = field(default_factory=dict)
    clock_start: Dict[str, datetime] = field(default_factory=dict)
    valid: bool = False


def read_clock_state(recently_deleted_dir: Path) -> ClockState:
    """Read ``clock.json`` without modifying disk. Returns ``ClockState(valid=False)`` if absent or damaged."""
    clock_path = recently_deleted_dir / CLOCK_FILENAME
    if not os.path.lexists(clock_path) or is_link(clock_path) or not clock_path.is_file():
        return ClockState(valid=False)
    try:
        raw = clock_path.read_bytes()
        parsed = json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError, RecursionError):
        return ClockState(valid=False)

    if not isinstance(parsed, dict):
        return ClockState(valid=False)
    version = parsed.get("schemaVersion")
    if isinstance(version, bool) or version != CLOCK_SCHEMA_VERSION:
        return ClockState(valid=False)

    latest = parse_utc_iso(parsed.get("latestSeenAt"))
    if latest is None:
        return ClockState(valid=False)

    raw_earlier = parsed.get("earlierSince")
    earlier = None
    if raw_earlier is not None:
        earlier = parse_utc_iso(raw_earlier)
        if earlier is None:
            return ClockState(valid=False)

    raw_due = parsed.get("dueFirstSeen", {})
    if not isinstance(raw_due, dict):
        return ClockState(valid=False)
    due_first_seen: Dict[str, datetime] = {}
    for token, ts in raw_due.items():
        if not is_valid_token(token):
            return ClockState(valid=False)
        dt = parse_utc_iso(ts)
        if dt is None:
            return ClockState(valid=False)
        due_first_seen[token] = dt

    raw_start = parsed.get("clockStart", {})
    if not isinstance(raw_start, dict):
        return ClockState(valid=False)
    clock_start: Dict[str, datetime] = {}
    for token, ts in raw_start.items():
        if not is_valid_token(token):
            return ClockState(valid=False)
        dt = parse_utc_iso(ts)
        if dt is None:
            return ClockState(valid=False)
        clock_start[token] = dt

    return ClockState(
        latest_seen_at=latest,
        earlier_since=earlier,
        due_first_seen=due_first_seen,
        clock_start=clock_start,
        valid=True,
    )


def _serialize_clock_state(state: ClockState) -> Dict[str, object]:
    payload: Dict[str, object] = {
        "schemaVersion": CLOCK_SCHEMA_VERSION,
        "latestSeenAt": format_utc_iso(state.latest_seen_at),
        "dueFirstSeen": {
            token: format_utc_iso(dt) for token, dt in sorted(state.due_first_seen.items())
        },
        "clockStart": {
            token: format_utc_iso(dt) for token, dt in sorted(state.clock_start.items())
        },
    }
    if state.earlier_since is not None:
        payload["earlierSince"] = format_utc_iso(state.earlier_since)
    return payload


def _write_clock_state(recently_deleted_dir: Path, state: ClockState) -> bool:
    clock_path = recently_deleted_dir / CLOCK_FILENAME
    if os.path.lexists(clock_path) and (is_link(clock_path) or clock_path.is_dir()):
        return False
    try:
        atomic_write_json(recently_deleted_dir, clock_path, _serialize_clock_state(state))
        return True
    except OSError:
        return False


def record_delete_clock_start(recently_deleted_dir: Path, token: str, now: datetime) -> None:
    """If ``now`` is behind ``latestSeenAt``, record ``clockStart[token] = latestSeenAt`` so the
    deleted recording still gets its full 30 days once the clock returns to normal. Best-effort."""
    state = read_clock_state(recently_deleted_dir)
    if not state.valid or state.latest_seen_at is None:
        return
    if now < state.latest_seen_at:
        state.clock_start[token] = state.latest_seen_at
        _write_clock_state(recently_deleted_dir, state)


def compute_retention(
    deleted_at: datetime,
    now: datetime,
    state: ClockState,
    token: str,
) -> Tuple[int, bool]:
    """Compute ``(daysLeft, due)`` read-only. ``daysLeft`` rounds UP and is 0 only when ``due``."""
    effective_now = now
    if state.valid and state.latest_seen_at is not None and state.latest_seen_at > effective_now:
        effective_now = state.latest_seen_at

    start = state.clock_start.get(token) if state.valid else None
    if start is None:
        start = deleted_at if deleted_at <= effective_now else effective_now
    elif start > effective_now:
        start = effective_now

    elapsed = (effective_now - start).total_seconds()
    remaining = RETENTION_SECONDS - elapsed
    if remaining <= 0:
        return 0, True
    days_left = max(1, min(RETENTION_DAYS, math.ceil(remaining / 86400.0)))
    return days_left, False


def evaluate_purge_clock(
    recently_deleted_dir: Path,
    entries: Dict[str, datetime],
    now: datetime,
) -> Tuple[List[str], bool]:
    """Advance the retention clock and return ``(tokens_to_remove, state_written)``.

    Never returns any token unless ``clock.json`` was successfully written first.
    """
    state = read_clock_state(recently_deleted_dir)
    tokens_to_remove: List[str] = []

    if not state.valid or state.latest_seen_at is None:
        new_state = ClockState(
            latest_seen_at=now,
            earlier_since=None,
            due_first_seen={},
            clock_start={},
            valid=True,
        )
        for token, deleted_at in entries.items():
            if deleted_at > now:
                new_state.clock_start[token] = now
            elif (now - deleted_at).total_seconds() >= RETENTION_SECONDS:
                new_state.due_first_seen[token] = now
        written = _write_clock_state(recently_deleted_dir, new_state)
        return [], written

    if now < state.latest_seen_at:
        # Clock went backwards: remove nothing and forget nothing.
        if state.earlier_since is None or now < state.earlier_since:
            state.earlier_since = now
            written = _write_clock_state(recently_deleted_dir, state)
            return [], written
        if (now - state.earlier_since).total_seconds() >= GRACE_SECONDS:
            # Clock has stayed earlier and advanced normally for at least 24 hours:
            # the previous latestSeenAt was a bogus future jump. Reset to now and drop future sightings.
            state.latest_seen_at = now
            state.earlier_since = None
            state.due_first_seen = {
                token: dt for token, dt in state.due_first_seen.items()
                if token in entries and dt <= now
            }
            for token, start_dt in list(state.clock_start.items()):
                if token not in entries:
                    del state.clock_start[token]
                elif start_dt > now:
                    state.clock_start[token] = now
            for token, deleted_at in entries.items():
                start = state.clock_start.get(token)
                if start is None:
                    if deleted_at > now:
                        state.clock_start[token] = now
                        start = now
                    else:
                        start = deleted_at
                if (now - start).total_seconds() >= RETENTION_SECONDS:
                    if token not in state.due_first_seen:
                        state.due_first_seen[token] = now
                else:
                    state.due_first_seen.pop(token, None)
            written = _write_clock_state(recently_deleted_dir, state)
            return [], written
        # Still inside the 24-hour earlier-clock window: keep everything as is.
        return [], True

    # Normal forward time: now >= state.latest_seen_at.
    state.latest_seen_at = now
    state.earlier_since = None
    state.due_first_seen = {t: dt for t, dt in state.due_first_seen.items() if t in entries}
    state.clock_start = {t: dt for t, dt in state.clock_start.items() if t in entries}

    for token, deleted_at in entries.items():
        start = state.clock_start.get(token)
        if start is not None:
            if deleted_at <= now and deleted_at < start and start > now:
                state.clock_start[token] = deleted_at
                start = deleted_at
        elif deleted_at > now:
            state.clock_start[token] = now
            start = now
        else:
            start = deleted_at

        if (now - start).total_seconds() < RETENTION_SECONDS:
            state.due_first_seen.pop(token, None)
            continue

        first_seen = state.due_first_seen.get(token)
        if first_seen is None or first_seen > now:
            state.due_first_seen[token] = now
            continue

        if (now - first_seen).total_seconds() >= GRACE_SECONDS:
            tokens_to_remove.append(token)

    written = _write_clock_state(recently_deleted_dir, state)
    if not written:
        return [], False
    return tokens_to_remove, True
