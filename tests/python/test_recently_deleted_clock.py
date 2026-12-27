"""Retention clock tests for Recently Deleted (30 days + 24-hour second-check grace)."""

from __future__ import annotations

import json
import random
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from backend.meeting_manager import MeetingManager
from meetings import recently_deleted as rd
from meetings import recently_deleted_clock as rd_clock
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


def look_each_week(mgr, trash, start: datetime, end: datetime):
    """The checks of an app that is opened at least once a week, up to ``end`` and without it."""
    while start < end:
        assert rd.purge_due_entries(mgr, trash, clock=clock_at(start))["purged"] == []
        start += timedelta(days=6)


def test_days_left_rounds_up_and_zero_only_when_due(tmp_path):
    mgr, _rec, trash, _tok = setup_deleted(tmp_path)
    look_each_week(mgr, trash, T0, T0 + timedelta(days=25))

    for delta, exp_days, exp_due in (
        (timedelta(days=24), 6, False),
        (timedelta(days=24, seconds=1), 6, False),
        (timedelta(days=25), 5, False),
        (timedelta(days=29, hours=23, minutes=59), 1, False),
        (timedelta(days=30), 0, True),
        (timedelta(days=31), 0, True),
    ):
        listed = rd.list_recently_deleted(trash, clock=clock_at(T0 + delta))
        e = listed["entries"][0]
        assert (e["daysLeft"], e["due"]) == (exp_days, exp_due), f"at +{delta}"


def test_removed_only_after_30_days_and_second_check_24h_later(tmp_path):
    mgr, _rec, trash, tok = setup_deleted(tmp_path, with_b=True)

    look_each_week(mgr, trash, T0, T0 + timedelta(days=30))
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


def test_clock_set_back_removes_nothing_and_begins_the_24_hours_again(tmp_path):
    mgr, _rec, trash, tok = setup_deleted(tmp_path)

    look_each_week(mgr, trash, T0, T0 + timedelta(days=30))
    # First sighting past 30 days.
    t1 = T0 + timedelta(days=31)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t1))["purged"] == []

    # Clock jumps backwards to day 10: removes nothing, list still uses latestSeenAt.
    t_back = T0 + timedelta(days=10)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t_back))["purged"] == []
    listed = rd.list_recently_deleted(trash, clock=clock_at(t_back))
    assert listed["entries"][0]["due"] is True
    assert listed["entries"][0]["daysLeft"] == 0

    # By that clock the entry was not due, so the clock needs two looks again.
    t2 = t1 + timedelta(hours=24)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t2))["purged"] == []
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t2 + timedelta(hours=24)))["purged"] == [tok]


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

    look_each_week(mgr, trash, t_real_2, T0 + timedelta(days=20))
    # Even on Day 20, entry is still safe.
    t_real_20 = T0 + timedelta(days=20)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t_real_20))["purged"] == []
    listed = rd.list_recently_deleted(trash, clock=clock_at(t_real_20))
    assert listed["entries"][0]["token"] == tok
    assert listed["entries"][0]["due"] is False
    assert listed["entries"][0]["daysLeft"] == 13, "counted again from the day the clock was believed"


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
    (trash / CLOCK_FILENAME).unlink()

    # First check at T0 + 1d establishes start = T0 + 1d.
    t_first = T0 + timedelta(days=1)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t_first))["purged"] == []
    listed = rd.list_recently_deleted(trash, clock=clock_at(t_first))
    assert listed["entries"][0]["daysLeft"] == 30

    look_each_week(mgr, trash, t_first, t_first + timedelta(days=30))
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
    look_each_week(mgr, trash, T0, T0 + timedelta(days=15))
    # Delete B 15 days later.
    tok_b = rd.move_recording_to_recently_deleted(
        mgr, trash, ID_B, clock=clock_at(T0 + timedelta(days=15))
    )["token"]

    # Add an unreadable entry and a newer-version entry.
    (trash / "bad000000009").mkdir()
    (trash / "bad000000009" / ENTRY_FILENAME).write_text("broken", encoding="utf-8")
    (trash / "new000000009").mkdir()
    (trash / "new000000009" / ENTRY_FILENAME).write_text('{"schemaVersion": 2}', encoding="utf-8")

    look_each_week(mgr, trash, T0 + timedelta(days=16), T0 + timedelta(days=30))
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
    for day in range(33, 121):
        rd.purge_due_entries(mgr, trash, clock=clock_at(T0 + timedelta(days=day)))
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
    look_each_week(mgr, trash, T0, t1)
    rd.purge_due_entries(mgr, trash, clock=clock_at(t1))
    res = rd.purge_due_entries(mgr, trash, clock=clock_at(t1 + timedelta(hours=25)))
    assert res["purged"] == []
    assert (trash / prepared.token / ENTRY_FILENAME).is_file()


# --- A wrong clock ----------------------------------------------------------------------------------

YEAR = timedelta(days=365)
HOUR = timedelta(hours=1)


def looks(mgr, trash, *times):
    """The tokens that these checks removed."""
    return [token for when in times for token in rd.purge_due_entries(mgr, trash, clock=clock_at(when))["purged"]]


def days_left(trash, when):
    return {item["token"]: item["daysLeft"] for item in rd.list_recently_deleted(trash, clock=clock_at(when))["entries"]}


@pytest.mark.parametrize("clock_file", ["written", "lost"])
def test_the_first_delete_under_a_clock_five_years_behind_keeps_its_time(tmp_path, clock_file):
    mgr, _rec, trash, tok = setup_deleted(tmp_path)  # At T0, which was five years too early.
    if clock_file == "lost":
        (trash / CLOCK_FILENAME).unlink()
    real = T0 + 5 * YEAR
    assert looks(mgr, trash, *(real + day * timedelta(days=1) for day in range(23))) == []
    assert days_left(trash, real + timedelta(days=22)) == {tok: 1}


def test_a_clock_a_year_behind_for_three_days_removes_nothing(tmp_path):
    mgr, _rec, trash, tok_y = setup_deleted(tmp_path, with_b=True)
    looks(mgr, trash, T0 + HOUR)
    wrong = T0 + timedelta(days=1) - YEAR
    tok_x = rd.move_recording_to_recently_deleted(mgr, trash, ID_B, clock=clock_at(wrong))["token"]
    assert looks(mgr, trash, *(wrong + hours * HOUR for hours in range(1, 72, 12))) == []
    real = T0 + timedelta(days=4)
    assert looks(mgr, trash, *(real + day * timedelta(days=1) for day in range(22))) == []
    assert set(days_left(trash, real + timedelta(days=21))) == {tok_x, tok_y}


def test_two_wrong_jumps_in_one_afternoon_remove_nothing(tmp_path):
    mgr, _rec, trash, tok = setup_deleted(tmp_path)
    assert looks(mgr, trash, T0 + timedelta(days=40), T0 + 2 * HOUR, T0 + timedelta(days=42)) == []
    # The right clock is believed after 24 hours, and the entry has its time again.
    assert looks(mgr, trash, T0 + 3 * HOUR, T0 + 28 * HOUR) == []
    assert days_left(trash, T0 + 28 * HOUR) == {tok: 30}


def test_a_second_jump_does_not_use_the_sighting_of_the_first(tmp_path):
    mgr, _rec, trash, _tok = setup_deleted(tmp_path)
    look_each_week(mgr, trash, T0, T0 + timedelta(days=26))
    # Day 26: a jump makes the entry due, the right clock says it is not, and a second jump looks again.
    assert looks(mgr, trash, T0 + timedelta(days=60), T0 + timedelta(days=26, hours=1), T0 + timedelta(days=62)) == []


def test_a_clock_a_year_ahead_for_a_day_removes_nothing(tmp_path):
    mgr, _rec, trash, _tok = setup_deleted(tmp_path)
    ahead = T0 + YEAR
    assert looks(mgr, trash, *(ahead + hours * HOUR for hours in range(0, 73, 6))) == []


def test_an_app_that_was_closed_for_weeks_keeps_the_entry_longer_and_removes_it_in_the_end(tmp_path):
    mgr, _rec, trash, tok = setup_deleted(tmp_path)
    back = T0 + timedelta(days=50)
    assert days_left(trash, back) == {tok: 23}, "the list says what the check will do"
    assert looks(mgr, trash, back) == []
    assert days_left(trash, back) == {tok: 23}
    assert looks(mgr, trash, *(back + day * timedelta(days=1) for day in range(1, 26))) == [tok]


def test_a_delete_under_a_clock_that_is_ahead_does_not_age_the_others(tmp_path):
    mgr, _rec, trash, tok_a = setup_deleted(tmp_path, with_b=True)
    ahead = T0 + timedelta(days=45)
    tok_b = rd.move_recording_to_recently_deleted(mgr, trash, ID_B, clock=clock_at(ahead))["token"]
    assert looks(mgr, trash, T0 + HOUR, T0 + 2 * HOUR) == []
    assert days_left(trash, T0 + 2 * HOUR) == {tok_a: 30, tok_b: 30}


def test_nothing_goes_when_the_clock_file_cannot_be_written(tmp_path, monkeypatch):
    mgr, _rec, trash, tok = setup_deleted(tmp_path)
    look_each_week(mgr, trash, T0, T0 + timedelta(days=30))
    due = T0 + timedelta(days=31)
    looks(mgr, trash, due)
    with monkeypatch.context() as patch:
        patch.setattr("meetings.recently_deleted_clock._write_clock_state", lambda *_args: False)
        assert looks(mgr, trash, due + timedelta(days=2)) == []
    assert looks(mgr, trash, due + timedelta(days=2)) == [tok]


def test_one_entry_is_judged_alone_exactly_as_among_all_others(monkeypatch):
    """The list asks for each entry, so its cost must not grow with the others, and its answer must not change."""
    copied = []
    real_copy = rd_clock.copy.deepcopy

    def counting_copy(state):
        copied.append(len(state.clock_start) + len(state.due_first_seen))
        return real_copy(state)

    monkeypatch.setattr(rd_clock.copy, "deepcopy", counting_copy)
    rng = random.Random(8)
    tokens = [f"token{index:03d}" for index in range(12)]

    def moment(spread_days):
        # Whole hours, so that times are also exactly the same or exactly on a limit.
        return T0 + timedelta(hours=rng.randint(-24 * spread_days, 24 * spread_days))

    def maybe(value, chance=0.8):
        return value if rng.random() < chance else None

    def times(spread):
        return {token: moment(spread) for token in tokens if rng.random() < 0.7}

    seen = set()
    for _ in range(4000):
        spread = rng.choice([1, 8, 40, 800])
        now = moment(spread)
        state = rd_clock.ClockState(
            latest_seen_at=maybe(rng.choice([now, moment(spread)]), 0.95),
            earlier_since=maybe(moment(spread), 0.4),
            due_first_seen=times(spread),
            clock_start=times(spread),
            valid=rng.random() < 0.9,
        )
        before = real_copy(state)
        deleted = {token: moment(spread) for token in tokens}
        for token in rng.sample(tokens, 3):
            answer = rd_clock.compute_retention(deleted[token], now, state, token)
            # What a check at this moment makes of the whole folder says the same about the entry.
            after, _removable = rd_clock._look(state, deleted, now)
            shown_at = max(now, after.latest_seen_at)
            start = min(after.clock_start.get(token, min(deleted[token], shown_at)), shown_at)
            left = timedelta(days=30) - (shown_at - start)
            assert answer == ((0, True) if left <= timedelta(0) else (max(1, min(30, -(-left // timedelta(days=1)))), False))
            seen.add(answer)
        assert state == before
    assert len(seen) == 31, "every number of days was seen"

    state = rd_clock.ClockState(latest_seen_at=T0, clock_start={f"entry{index:04d}": T0 for index in range(500)}, valid=True)
    copied.clear()
    rd_clock.compute_retention(T0, T0, state, "entry0001")
    assert copied and max(copied) <= 2


def test_a_step_back_of_an_hour_when_the_time_is_up_removes_nothing(tmp_path):
    """Summer time, or a clock that a server corrects, between the two looks that a removal needs."""
    mgr, _rec, trash, tok = setup_deleted(tmp_path)
    look_each_week(mgr, trash, T0, T0 + timedelta(days=30))
    t1 = T0 + timedelta(days=31)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t1))["purged"] == []
    before = {path.name: path.read_bytes() for path in (trash / tok).iterdir()}
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t1 - timedelta(hours=1)))["purged"] == []
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t1 - timedelta(minutes=30)))["purged"] == []
    assert {path.name: path.read_bytes() for path in (trash / tok).iterdir()} == before


@pytest.mark.parametrize("library", [None, b"", b"{ not json", b"[{\"id\": \"a\"}, 5]"], ids=["missing", "empty", "damaged", "one bad row"])
def test_nothing_goes_by_age_while_the_list_is_missing_or_damaged(tmp_path, library):
    mgr, rec, trash, tok = setup_deleted(tmp_path, with_b=True)
    look_each_week(mgr, trash, T0, T0 + timedelta(days=30))
    t1 = T0 + timedelta(days=31)
    assert rd.purge_due_entries(mgr, trash, clock=clock_at(t1))["purged"] == []
    whole = (rec / "meetings.json").read_bytes()
    before = {path.name: path.read_bytes() for path in (trash / tok).iterdir()}
    if library is None:
        (rec / "meetings.json").unlink()
    else:
        (rec / "meetings.json").write_bytes(library)
    for hours in (24, 48, 72):
        look = rd.purge_due_entries(mgr, trash, clock=clock_at(t1 + timedelta(hours=hours)))
        assert look["purged"] == [] and look["ran"] is False
    assert {path.name: path.read_bytes() for path in (trash / tok).iterdir()} == before
    (rec / "meetings.json").write_bytes(whole)
    looks = [rd.purge_due_entries(mgr, trash, clock=clock_at(t1 + timedelta(hours=hours)))["purged"] for hours in (96, 121)]
    assert [tok] in looks
