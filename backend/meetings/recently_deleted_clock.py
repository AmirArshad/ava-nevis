"""Retention clock for Recently Deleted (30 days + 24-hour second-check grace).

Rules:
- An entry stays for 30 days from ``clockStart[token]``, which the delete writes: the time of the delete,
  or ``latestSeenAt`` when the clock is behind that.
- It is removed only when a check at least 24 hours after ``dueFirstSeen[token]`` finds it past 30 days again.
- **One step of the clock counts at most 7 days.** The app cannot tell a clock that jumped from an app that
  was closed. So what lies between two looks beyond 7 days is not counted, and the start of each entry moves by
  it. A wrong clock takes at most 7 days from an entry, and an entry stays longer when the app was not opened
  for more than a week.
- A clock that went backwards (``now < latestSeenAt``) removes nothing. When it stays earlier and advances
  for 24 hours, ``latestSeenAt`` was wrong and is lowered, and no start stays in the future.
- An entry that is not past its time loses its ``dueFirstSeen``, also while the clock is behind.
- An entry that a look could not judge, because its file was in use or its restore was cut off, has no start
  then. A look that finds none counts at most 7 days since the delete, whichever way the clock went.
- A missing or damaged ``clock.json`` starts the 24 hours again and counts at most 7 days since the delete.
- If ``clock.json`` cannot be written, nothing is removed.
"""

from __future__ import annotations

import copy
import json
import math
import os
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from .recently_deleted_io import CLOCK_FILENAME, atomic_write_json, is_link, is_valid_token

RETENTION_DAYS = 30
RETENTION_SECONDS = RETENTION_DAYS * 86400
GRACE_SECONDS = 24 * 3600
LONGEST_STEP = timedelta(days=7)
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
    if isinstance(version, bool) or not isinstance(version, int) or version != CLOCK_SCHEMA_VERSION:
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


def record_delete(recently_deleted_dir: Path, token: str, now: datetime) -> None:
    """Note when the 30 days of an entry begin. Best-effort: without it they begin at ``deletedAt``."""
    state = read_clock_state(recently_deleted_dir)
    if not state.valid or state.latest_seen_at is None:
        state = ClockState(latest_seen_at=now, valid=True)
    # ``latestSeenAt`` stays: only a check may move it, because it knows the other entries.
    state.clock_start[token] = max(now, state.latest_seen_at)
    _write_clock_state(recently_deleted_dir, state)


def _is_due(start: datetime, now: datetime) -> bool:
    return (now - start).total_seconds() >= RETENTION_SECONDS


def _look(state: ClockState, entries: Dict[str, datetime], now: datetime) -> Tuple[ClockState, List[str]]:
    """What the state is after a look at ``now``, and which entries may go. Changes neither argument."""
    state = copy.deepcopy(state)
    known = state.valid and state.latest_seen_at is not None
    if not known:
        state = ClockState(latest_seen_at=now, valid=True)
    # What has no start of its own was not seen by the last look: one step, from the delete.
    starts = {
        token: state.clock_start.get(token, max(min(deleted_at, now), now - LONGEST_STEP))
        for token, deleted_at in entries.items()
    }

    if now < state.latest_seen_at:
        # The clock went backwards. Nothing goes, whatever is decided about the later time.
        if state.earlier_since is None or now < state.earlier_since:
            state.earlier_since = now
        elif (now - state.earlier_since).total_seconds() >= GRACE_SECONDS:
            # It stayed earlier and advanced normally: the later time was the wrong one.
            state.latest_seen_at = now
            state.earlier_since = None
            state.clock_start = {token: min(start, now) for token, start in starts.items()}
        state.due_first_seen = {
            token: min(seen, now) if state.earlier_since is None else seen
            for token, seen in state.due_first_seen.items() if token in entries and _is_due(starts[token], now)
        }
        return state, []

    for token, start in starts.items():
        if token in state.clock_start:
            last_look = max(start, state.latest_seen_at)
            starts[token] = min(now, start + max(now - last_look - LONGEST_STEP, timedelta(0)))
    state.latest_seen_at = now
    state.earlier_since = None
    state.clock_start = starts
    removable = []
    due_first_seen = {}
    for token, start in starts.items():
        if not _is_due(start, now):
            continue
        seen = state.due_first_seen.get(token)
        due_first_seen[token] = seen if seen is not None and seen <= now else now
        if (now - due_first_seen[token]).total_seconds() >= GRACE_SECONDS:
            removable.append(token)
    state.due_first_seen = due_first_seen
    return state, removable


def compute_retention(
    deleted_at: datetime,
    now: datetime,
    state: ClockState,
    token: str,
) -> Tuple[int, bool]:
    """Compute ``(daysLeft, due)`` as a check at this moment would. Read-only.

    ``daysLeft`` rounds UP and is 0 only when ``due``.
    """
    # The look copies the state. The other entries have no say in this one, and the list asks for each.
    own = ClockState(
        latest_seen_at=state.latest_seen_at,
        earlier_since=state.earlier_since,
        due_first_seen={token: state.due_first_seen[token]} if token in state.due_first_seen else {},
        clock_start={token: state.clock_start[token]} if token in state.clock_start else {},
        valid=state.valid,
    )
    after, _removable = _look(own, {token: deleted_at}, now)
    effective_now = max(now, after.latest_seen_at)
    start = min(after.clock_start.get(token, min(deleted_at, effective_now)), effective_now)
    remaining = RETENTION_SECONDS - (effective_now - start).total_seconds()
    if remaining <= 0:
        return 0, True
    return max(1, min(RETENTION_DAYS, math.ceil(remaining / 86400.0))), False


def evaluate_purge_clock(
    recently_deleted_dir: Path,
    entries: Dict[str, datetime],
    now: datetime,
) -> Tuple[List[str], bool]:
    """Advance the retention clock and return ``(tokens_to_remove, state_written)``.

    Never returns any token unless ``clock.json`` was successfully written first.
    """
    state, removable = _look(read_clock_state(recently_deleted_dir), entries, now)
    if not _write_clock_state(recently_deleted_dir, state):
        return [], False
    return removable, True
