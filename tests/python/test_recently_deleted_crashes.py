"""Cut-off (power-cut) tests after every step of move, restore, permanent delete and settle."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from backend.meeting_manager import MeetingManager
from meetings import recently_deleted as rd
from meetings.recently_deleted import MOVE_STEPS, REMOVE_STEPS, RESTORE_STEPS, SETTLE_STEPS

BASE_TIME = datetime(2026, 7, 1, 12, 0, 0, tzinfo=timezone.utc)
ID_A = "20260701_100000"
ID_B = "20260701_110000"
STEM_A = f"meeting_{ID_A}"
STEM_B = f"meeting_{ID_B}"


class PowerCut(BaseException):
    """Simulates a process kill / power cut: bypasses ``except Exception`` rollback handlers."""


def make_clock(dt: datetime):
    return lambda: dt


def make_row(rec_dir: Path, meeting_id: str, stem: str, **fields) -> dict:
    audio = rec_dir / f"{stem}.opus"
    transcript = rec_dir / f"{stem}.md"
    captions = rec_dir / f"{stem}.captions.json"
    if not audio.exists():
        audio.write_bytes(f"audio-{meeting_id}".encode())
    if not transcript.exists():
        transcript.write_text(f"# Transcript {meeting_id}\n", encoding="utf-8")
    if not captions.exists():
        captions.write_text('{"schemaVersion":1}', encoding="utf-8")
    row = {
        "id": meeting_id,
        "title": f"Title {meeting_id}",
        "date": "2026-07-01T10:00:00",
        "duration": 30.0,
        "audioPath": str(audio),
        "transcriptPath": str(transcript),
        "captionsPath": str(captions),
        "transcriptionStatus": "completed",
    }
    row.update(fields)
    return row


def make_manager(rec_dir: Path, *rows: dict) -> MeetingManager:
    rec_dir.mkdir(parents=True, exist_ok=True)
    (rec_dir / "meetings.json").write_text(json.dumps(list(rows), indent=2), encoding="utf-8")
    return MeetingManager(str(rec_dir))


def crash_on(target_step: str, *, occurrence: int = 1):
    hits = 0

    def hook(step: str):
        nonlocal hits
        if step == target_step:
            hits += 1
            if hits == occurrence:
                raise PowerCut(f"crash at {step} #{hits}")

    return hook


def assert_whole_in_exactly_one_place(mgr: MeetingManager, rec: Path, trash: Path, meeting_id: str, stem: str):
    """Invariant: the recording is whole in History OR whole in Recently Deleted, never both or split."""
    listed_ids = [m["id"] for m in mgr.list_meetings()]
    trash_entries = rd.list_recently_deleted(trash, clock=make_clock(BASE_TIME))["entries"]
    trash_ids = [e["recordingId"] for e in trash_entries]

    in_history = meeting_id in listed_ids
    in_trash = meeting_id in trash_ids
    assert in_history != in_trash, f"Expected exactly one place: history={in_history}, trash={in_trash}"

    if in_history:
        row = next(m for m in mgr.list_meetings() if m["id"] == meeting_id)
        assert Path(row["audioPath"]).is_file()
        assert Path(row["transcriptPath"]).is_file()
        assert Path(row["captionsPath"]).is_file()
    else:
        assert not (rec / f"{stem}.opus").exists()
        assert not (rec / f"{stem}.md").exists()
        assert not (rec / f"{stem}.captions.json").exists()
        entry = next(e for e in trash_entries if e["recordingId"] == meeting_id)
        assert entry["fileCount"] == 3


@pytest.mark.parametrize("step", MOVE_STEPS)
@pytest.mark.parametrize("with_others", [True, False])
def test_cut_off_during_move_settles_to_whole_in_one_place(tmp_path, step, with_others):
    rec = tmp_path / "recordings"
    trash = tmp_path / "recently-deleted"
    rec.mkdir()
    row_a = make_row(rec, ID_A, STEM_A)
    rows = [row_a, make_row(rec, ID_B, STEM_B)] if with_others else [row_a]
    mgr = make_manager(rec, *rows)

    if step == "shared_copied":
        # Add a shared file so the step actually fires.
        shared = rec / "shared.opus"
        shared.write_bytes(b"shared")
        row_a["audioPath"] = str(shared)
        if not with_others:
            rows.append(make_row(rec, ID_B, STEM_B, audioPath=str(shared)))
        else:
            rows[1]["audioPath"] = str(shared)
        mgr = make_manager(rec, *rows)

    with pytest.raises(PowerCut):
        rd.move_recording_to_recently_deleted(
            mgr, trash, ID_A, clock=make_clock(BASE_TIME), on_step=crash_on(step)
        )

    # Settle once and then a second time (idempotence).
    rd.settle_recently_deleted(mgr, trash)
    rd.settle_recently_deleted(mgr, trash)

    if step == "shared_copied":
        # Shared file stayed intact for B and A is whole in History.
        assert (rec / "shared.opus").read_bytes() == b"shared"
        assert ID_A in [m["id"] for m in mgr.list_meetings()]
        assert rd.list_recently_deleted(trash)["entries"] == []
    else:
        assert_whole_in_exactly_one_place(mgr, rec, trash, ID_A, STEM_A)
        if step == "metadata_saved":
            assert ID_A not in [m["id"] for m in mgr.list_meetings()]
        else:
            assert ID_A in [m["id"] for m in mgr.list_meetings()]

    if with_others:
        assert ID_B in [m["id"] for m in mgr.list_meetings()]
        assert (rec / f"{STEM_B}.md").is_file()


@pytest.mark.parametrize("step", RESTORE_STEPS)
@pytest.mark.parametrize("with_others", [True, False])
def test_cut_off_during_restore_settles_to_whole_in_one_place(tmp_path, step, with_others):
    rec = tmp_path / "recordings"
    trash = tmp_path / "recently-deleted"
    rec.mkdir()
    row_a = make_row(rec, ID_A, STEM_A)
    rows = [row_a, make_row(rec, ID_B, STEM_B)] if with_others else [row_a]
    mgr = make_manager(rec, *rows)

    tok = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))["token"]

    with pytest.raises(PowerCut):
        rd.restore_recently_deleted(mgr, trash, tok, on_step=crash_on(step))

    rd.settle_recently_deleted(mgr, trash)
    rd.settle_recently_deleted(mgr, trash)

    if not with_others and step in ("restore_planned", "file_restored", "files_restored"):
        # meetings.json is empty [], so settle conservatively decides nothing;
        # a subsequent restore settles the uncommitted restore.json and succeeds!
        res = rd.restore_recently_deleted(mgr, trash, tok)
        assert res["success"] is True
        assert_whole_in_exactly_one_place(mgr, rec, trash, ID_A, STEM_A)
    else:
        assert_whole_in_exactly_one_place(mgr, rec, trash, ID_A, STEM_A)
        if step in ("metadata_saved", "entry_marked_removing", "entry_removed"):
            assert ID_A in [m["id"] for m in mgr.list_meetings()]
            assert rd.list_recently_deleted(trash)["entries"] == []
        else:
            assert ID_A not in [m["id"] for m in mgr.list_meetings()]
            assert len(rd.list_recently_deleted(trash)["entries"]) == 1


@pytest.mark.parametrize("step", RESTORE_STEPS)
def test_cut_off_during_restore_under_new_id(tmp_path, step):
    rec = tmp_path / "recordings"
    trash = tmp_path / "recently-deleted"
    rec.mkdir()
    row_a = make_row(rec, ID_A, STEM_A)
    mgr = make_manager(rec, row_a)
    tok = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))["token"]

    # Another recording took ID_A.
    other = make_row(rec, ID_A, STEM_A, date="2026-07-02T10:00:00")
    (rec / f"{STEM_A}.opus").write_bytes(b"other-audio")
    mgr = make_manager(rec, other)

    with pytest.raises(PowerCut):
        rd.restore_recently_deleted(mgr, trash, tok, on_step=crash_on(step))

    rd.settle_recently_deleted(mgr, trash)
    rd.settle_recently_deleted(mgr, trash)

    # The other recording was never harmed.
    assert (rec / f"{STEM_A}.opus").read_bytes() == b"other-audio"
    listed_ids = [m["id"] for m in mgr.list_meetings()]
    trash_entries = rd.list_recently_deleted(trash)["entries"]
    if step in ("metadata_saved", "entry_marked_removing", "entry_removed"):
        assert f"{ID_A}_1" in listed_ids
        assert trash_entries == []
    else:
        assert f"{ID_A}_1" not in listed_ids
        assert len(trash_entries) == 1
        assert not (rec / f"meeting_{ID_A}_1.opus").exists()


@pytest.mark.parametrize("step", REMOVE_STEPS)
@pytest.mark.parametrize("how", ["one", "many", "purge"])
def test_cut_off_during_permanent_removal_never_relists_and_finishes_on_settle(tmp_path, step, how):
    rec = tmp_path / "recordings"
    trash = tmp_path / "recently-deleted"
    rec.mkdir()
    row_a = make_row(rec, ID_A, STEM_A)
    row_b = make_row(rec, ID_B, STEM_B)
    mgr = make_manager(rec, row_a, row_b)
    tok = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))["token"]

    with pytest.raises(PowerCut):
        if how == "one":
            rd.delete_permanently(mgr, trash, tok, on_step=crash_on(step))
        elif how == "many":
            rd.delete_many_permanently(mgr, trash, [tok], on_step=crash_on(step))
        else:
            # Prime 24-hour grace first, then crash during second check purge.
            for day in range(0, 30, 6):
                rd.purge_due_entries(mgr, trash, clock=make_clock(BASE_TIME + timedelta(days=day)))
            t1 = BASE_TIME + timedelta(days=31)
            t2 = t1 + timedelta(hours=25)
            rd.purge_due_entries(mgr, trash, clock=make_clock(t1))
            rd.purge_due_entries(mgr, trash, clock=make_clock(t2), on_step=crash_on(step))

    # Immediately after crash: never listed again!
    assert rd.list_recently_deleted(trash)["entries"] == []

    # Settle cleans up any leftover .removing files.
    rd.settle_recently_deleted(mgr, trash)
    rd.settle_recently_deleted(mgr, trash)
    assert rd.list_recently_deleted(trash)["totalBytes"] == 0
    assert [m["id"] for m in mgr.list_meetings()] == [ID_B]


@pytest.mark.parametrize("settle_step", ("put_back_file", "entry_marked_removing", "entry_removed"))
def test_cut_off_during_settle_of_cut_off_delete(tmp_path, settle_step):
    rec = tmp_path / "recordings"
    trash = tmp_path / "recently-deleted"
    rec.mkdir()
    row_a = make_row(rec, ID_A, STEM_A)
    row_b = make_row(rec, ID_B, STEM_B)
    mgr = make_manager(rec, row_a, row_b)

    with pytest.raises(PowerCut):
        rd.move_recording_to_recently_deleted(
            mgr, trash, ID_A, clock=make_clock(BASE_TIME), on_step=crash_on("files_moved")
        )

    # Crash during settle itself!
    with pytest.raises(PowerCut):
        rd.settle_recently_deleted(mgr, trash, on_step=crash_on(settle_step))

    # Next settle finishes cleanly.
    rd.settle_recently_deleted(mgr, trash)
    rd.settle_recently_deleted(mgr, trash)
    assert_whole_in_exactly_one_place(mgr, rec, trash, ID_A, STEM_A)
    assert ID_A in [m["id"] for m in mgr.list_meetings()]


def test_cut_off_during_settle_of_cut_off_restore(tmp_path):
    rec = tmp_path / "recordings"
    trash = tmp_path / "recently-deleted"
    rec.mkdir()
    row_a = make_row(rec, ID_A, STEM_A)
    row_b = make_row(rec, ID_B, STEM_B)
    mgr = make_manager(rec, row_a, row_b)
    tok = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))["token"]

    with pytest.raises(PowerCut):
        rd.restore_recently_deleted(mgr, trash, tok, on_step=crash_on("files_restored"))

    with pytest.raises(PowerCut):
        rd.settle_recently_deleted(mgr, trash, on_step=crash_on("undo_restore_file"))

    rd.settle_recently_deleted(mgr, trash)
    rd.settle_recently_deleted(mgr, trash)
    assert_whole_in_exactly_one_place(mgr, rec, trash, ID_A, STEM_A)
    assert ID_A not in [m["id"] for m in mgr.list_meetings()]


@pytest.mark.parametrize("list_state", ["missing", "damaged", "empty"])
def test_lost_or_damaged_list_decides_nothing_during_settle(tmp_path, list_state):
    rec = tmp_path / "recordings"
    trash = tmp_path / "recently-deleted"
    rec.mkdir()
    row_a = make_row(rec, ID_A, STEM_A)
    row_b = make_row(rec, ID_B, STEM_B)
    mgr = make_manager(rec, row_a, row_b)

    # Cut off a delete after moving files, before saving meetings.json.
    with pytest.raises(PowerCut):
        rd.move_recording_to_recently_deleted(
            mgr, trash, ID_A, clock=make_clock(BASE_TIME), on_step=crash_on("files_moved")
        )

    meta = rec / "meetings.json"
    if list_state == "missing":
        meta.unlink()
    elif list_state == "damaged":
        meta.write_text("{corrupt json", encoding="utf-8")
    else:
        meta.write_text("[]", encoding="utf-8")

    before_entries = rd.list_recently_deleted(trash)["entries"]
    counts = rd.settle_recently_deleted(mgr, trash)
    assert counts["undoneDeletes"] == 0
    assert counts["finishedRestores"] == 0
    assert counts["undoneRestores"] == 0
    # Entry stayed completely untouched!
    assert rd.list_recently_deleted(trash)["entries"] == before_entries
    assert not (rec / f"{STEM_A}.opus").exists()
