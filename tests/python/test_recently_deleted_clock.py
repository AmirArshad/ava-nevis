"""Retention clock tests for Recently Deleted (30 days + 24-hour second-check grace)."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from backend.meeting_manager import MeetingManager
from meetings import recently_deleted as rd
from meetings.recently_deleted_clock import CLOCK_SCHEMA_VERSION, format_utc_iso
from meetings.recently_deleted_io import CLOCK_FILENAME, ENTRY_FILENAME

T0 = datetime(2026, 7, 1, 12, 0, 0, tzinfo=timezone.utc)
ID_A = "20260701_100000"
ID_B = "20260701_110000"
STEM_A = f"meeting_{ID_A}"
STEM_B = f"meeting_{ID_B}"


def clock_at(dt: datetime):
    return lambda: dt


def make_row(rec: Path, meeting_id: str, stem: str) -> dict:
    audio = rec / f"{stem}.opus"
    md = rec / f"{stem}.md"
    audio.write_bytes(b"audio")
    md.write_text("text", encoding="utf-8")
    return {
        "id": meeting_id,
        "title": f"Title {meeting_id}",
        "date": "2026-07-01T10:00:00",
        "duration": 10.0,
        "audioPath": str(audio),
        "transcriptPath": str(md),
        "transcriptionStatus": "completed",
    }


def setup_deleted(tmp_path: Path, *, with_b: bool = False):
    rec = tmp_path / "recordings"
    trash = tmp_path / "recently-deleted"
    rec.mkdir()
    rows = [make_row(rec, ID_A, STEM_A)]
    if with_b:
        rows.append(make_row(rec, ID_B, STEM_B))
    (rec / "meetings.json").write_text(json.dumps(rows), encoding="utf-8")
    mgr = MeetingManager(str(rec))
    tok_a = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=clock_at(T0))["token"]
    return mgr, rec, trash, tok_a


def test_days_left_rounds_up_and_zero_only_when_due(tmp_path):
    _mgr, _rec, trash, _tok = setup_deleted(tmp_path)

    for delta, exp_days, exp_due in (
        (timedelta(seconds=0), 30, False),
        (timedelta(seconds=1), 30, False),
        (timedelta(days=1), 29, False),
        (timedelta(days=29, hours=23, minutes=59), 1, False),
        (timedelta(days=30), 0, True),
        (timedelta(days=40), 0, True),
    ):
        listed = rd.list_recently_deleted(trash, clock=clock_at(T0 + delta))
        e = listed["entries"][0]
        assert (e["daysLeft"], e["due"]) == (exp_days, exp_due), f"at +{delta}"


def test_removed_only_after_30_days_and_second_check_24h_later(tmp_path):
    mgr, _rec, trash, tok = setup_deleted(tmp_path, with_b=True)

    # First check past 30 days: records sighting, removes nothing.
    t1 = T0 + timedelta(days=30, seconds=1)
    r1 = rd.purge_due_entries(mgr, trash, clock=clock_at(t1))
    assert r1 == {"ran": True, "purged": [], "filesLeft": 0}
    assert len(rd.list_recently_deleted(trash, clock=clock_at(t1))["entries"]) == 1

    # Check 23 hours later: still inside 24h grace, removes nothing.
    t2 = t1 + timedelta(hours=23)
    r2 = rd.purge_due_entries(mgr, trash, clock=clock_at(t2))
    assert r2["purged"] == []

    # Check 24 hours after first sighting: now removed!
    t3 = t1 + timedelta(hours=24)
    r3 = rd.purge_due_entries(mgr, trash, clock=clock_at(t3))
    assert r3 == {"ran": True, "purged": [tok], "filesLeft": 0}
    assert rd.list_recently_deleted(trash, clock=clock_at(t3))["entries"] == []
    assert rd.list_recently_deleted(trash, clock=clock_at(t3))["totalBytes"] == 0


def test_purge_does_nothing_while_recording_is_active(tmp_path):
    mgr, _rec, trash, _tok = setup_deleted(tmp_path)
    t1 = T0 + timedelta(days=35)
    rd.purge_due_entries(mgr, trash, clock=clock_at(t1))
    t2 = t1 + timedelta(hours=30)

    res = rd.purge_due_entries(mgr, trash, clock=clock_at(t2), recording_active=True)
    assert res == {"ran": False, "purged": [], "filesLeft": 0}
    assert len(rd.list_recently_deleted(trash, clock=clock_at(t2))["entries"]) == 1


def test_clock_set_back_removes_nothing_and_forgets_nothing(tmp_path):
    mgr, _rec, trash, tok = setup_deleted(tmp_path)

    # First sighting past 30 days.
    t1 = T0 + timedelta(days=31)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t1))["purged"] == []

    # Clock jumps backwards to day 10: removes nothing, forgets nothing, list still uses latestSeenAt.
    t_back = T0 + timedelta(days=10)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t_back))["purged"] == []
    listed = rd.list_recently_deleted(trash, clock=clock_at(t_back))
    assert listed["entries"][0]["due"] is True
    assert listed["entries"][0]["daysLeft"] == 0

    # Clock returns to t1 + 24h: sighting was NOT forgotten, so it purges now.
    t2 = t1 + timedelta(hours=24)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t2))["purged"] == [tok]


def test_clock_far_ahead_for_a_moment_or_a_day_then_fixed_destroys_nothing(tmp_path):
    mgr, _rec, trash, tok = setup_deleted(tmp_path)

    # Day 1: clock jumps +45 days for a check.
    t_bogus = T0 + timedelta(days=45)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t_bogus))["purged"] == []

    # User fixes clock back to real time (Day 2): earlier_since recorded, nothing removed.
    t_real_1 = T0 + timedelta(days=2)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t_real_1))["purged"] == []

    # Real time advances 24 hours (Day 3): latestSeenAt lowers to real time, future sighting dropped!
    t_real_2 = T0 + timedelta(days=3)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t_real_2))["purged"] == []

    # Even on Day 20, entry is still safe.
    t_real_20 = T0 + timedelta(days=20)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t_real_20))["purged"] == []
    listed = rd.list_recently_deleted(trash, clock=clock_at(t_real_20))
    assert listed["entries"][0]["token"] == tok
    assert listed["entries"][0]["due"] is False
    assert listed["entries"][0]["daysLeft"] == 10


def test_delete_with_clock_far_behind_still_gets_thirty_days(tmp_path):
    mgr, rec, trash, _tok_a = setup_deleted(tmp_path, with_b=True)
    # Advance latestSeenAt to T0 + 10 days.
    rd.purge_due_entries(mgr, trash, clock=clock_at(T0 + timedelta(days=10)))

    # Clock is set 60 days behind when B is deleted.
    tok_b = rd.move_recording_to_recently_deleted(
        mgr, trash, ID_B, clock=clock_at(T0 - timedelta(days=60))
    )["token"]

    # Clock returns to T0 + 10 days (+1 hour): B must still have ~30 days, NOT be due!
    t_now = T0 + timedelta(days=10, hours=1)
    rd.purge_due_entries(mgr, trash, clock=clock_at(t_now))
    rd.purge_due_entries(mgr, trash, clock=clock_at(t_now + timedelta(hours=25)))
    listed = rd.list_recently_deleted(trash, clock=clock_at(t_now + timedelta(hours=25)))
    entry_b = next(e for e in listed["entries"] if e["token"] == tok_b)
    assert entry_b["due"] is False
    assert entry_b["daysLeft"] >= 28


def test_future_deleted_at_counts_from_first_check(tmp_path):
    mgr, _rec, trash, tok = setup_deleted(tmp_path)
    # Rewrite entry's deletedAt to 10 years in the future.
    entry_file = trash / tok / ENTRY_FILENAME
    data = json.loads(entry_file.read_text(encoding="utf-8"))
    data["deletedAt"] = format_utc_iso(T0 + timedelta(days=3650))
    entry_file.write_text(json.dumps(data), encoding="utf-8")

    # First check at T0 + 1d establishes start = T0 + 1d.
    t_first = T0 + timedelta(days=1)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t_first))["purged"] == []
    listed = rd.list_recently_deleted(trash, clock=clock_at(t_first))
    assert listed["entries"][0]["daysLeft"] == 30

    # 30 days after t_first: first due sighting; 24h later: purged!
    t_due = t_first + timedelta(days=30, seconds=1)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t_due))["purged"] == []
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t_due + timedelta(hours=24)))["purged"] == [tok]


@pytest.mark.parametrize(
    "bad_clock",
    [
        "",
        "[1",
        "{}",
        json.dumps({"schemaVersion": 1, "latestSeenAt": "not-a-date"}),
        json.dumps({"schemaVersion": 2, "latestSeenAt": "2026-07-01T12:00:00.000Z"}),
        json.dumps({"schemaVersion": 1, "latestSeenAt": "99999-01-01T00:00:00Z"}),
        "DIRECTORY",
    ],
)
def test_damaged_clock_state_restarts_grace_and_leaves_entries_readable(tmp_path, bad_clock):
    mgr, _rec, trash, tok = setup_deleted(tmp_path)
    t1 = T0 + timedelta(days=35)
    rd.purge_due_entries(mgr, trash, clock=clock_at(t1))

    clock_path = trash / CLOCK_FILENAME
    clock_path.unlink(missing_ok=True)
    if bad_clock == "DIRECTORY":
        clock_path.mkdir()
    else:
        clock_path.write_text(bad_clock, encoding="utf-8")

    # Listing still works cleanly.
    listed = rd.list_recently_deleted(trash, clock=clock_at(t1 + timedelta(hours=30)))
    assert len(listed["entries"]) == 1
    assert listed["entries"][0]["token"] == tok

    # Purge removes nothing when clock state was damaged (or unwritable directory).
    r = rd.purge_due_entries(mgr, trash, clock=clock_at(t1 + timedelta(hours=30)))
    assert r["purged"] == []
    assert len(rd.list_recently_deleted(trash, clock=clock_at(t1 + timedelta(hours=30)))["entries"]) == 1


def test_only_entries_past_their_time_are_purged_and_unreadable_never_purged(tmp_path):
    mgr, _rec, trash, tok_a = setup_deleted(tmp_path, with_b=True)
    # Delete B 15 days later.
    tok_b = rd.move_recording_to_recently_deleted(
        mgr, trash, ID_B, clock=clock_at(T0 + timedelta(days=15))
    )["token"]

    # Add an unreadable entry and a newer-version entry.
    (trash / "bad000000009").mkdir()
    (trash / "bad000000009" / ENTRY_FILENAME).write_text("broken", encoding="utf-8")
    (trash / "new000000009").mkdir()
    (trash / "new000000009" / ENTRY_FILENAME).write_text('{"schemaVersion": 2}', encoding="utf-8")

    t1 = T0 + timedelta(days=31)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t1))["purged"] == []
    t2 = t1 + timedelta(hours=25)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t2))["purged"] == [tok_a]

    # B and both unreadable entries remain untouched.
    listed = rd.list_recently_deleted(trash, clock=clock_at(t2))
    assert [e["token"] for e in listed["entries"]] == [tok_b]
    assert {u["token"] for u in listed["unreadable"]} == {"bad000000009", "new000000009"}

    # Even 100 days later, unreadable entries are still never purged.
    t3 = T0 + timedelta(days=120)
    rd.purge_due_entries(mgr, trash, clock=clock_at(t3))
    rd.purge_due_entries(mgr, trash, clock=clock_at(t3 + timedelta(hours=25)))
    listed_final = rd.list_recently_deleted(trash, clock=clock_at(t3 + timedelta(hours=25)))
    assert listed_final["entries"] == []
    assert {u["token"] for u in listed_final["unreadable"]} == {"bad000000009", "new000000009"}


def test_thirty_days_never_remove_entry_whose_recording_is_still_listed(tmp_path):
    rec = tmp_path / "recordings"
    trash = tmp_path / "recently-deleted"
    rec.mkdir()
    row_a = make_row(rec, ID_A, STEM_A)
    (rec / "meetings.json").write_text(json.dumps([row_a]), encoding="utf-8")
    mgr = MeetingManager(str(rec))

    # Cut-off delete: entry exists while row_a is still listed in History.
    prepared = rd.prepare_move_to_recently_deleted(
        rec, trash, row_a, [("audio", rec / f"{STEM_A}.opus")], [], clock=clock_at(T0)
    )
    t1 = T0 + timedelta(days=40)
    rd.purge_due_entries(mgr, trash, clock=clock_at(t1))
    res = rd.purge_due_entries(mgr, trash, clock=clock_at(t1 + timedelta(hours=25)))
    assert res["purged"] == []
    assert (trash / prepared.token / ENTRY_FILENAME).is_file()
