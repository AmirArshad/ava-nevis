"""Core tests for Recently Deleted: format, move, restore, shared files, permanent delete, list, locks, security."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from backend.meeting_manager import MeetingManager
from meetings import recently_deleted as rd
from meetings.recently_deleted_io import CLOCK_FILENAME, ENTRY_FILENAME, ENTRY_SCHEMA_VERSION
from no_waits import skip_waits

BASE_TIME = datetime(2026, 7, 1, 12, 0, 0, tzinfo=timezone.utc)
ID_A = "20260701_100000"
ID_B = "20260701_110000"
STEM_A = f"meeting_{ID_A}"
STEM_B = f"meeting_{ID_B}"


def make_clock(dt: datetime):
    return lambda: dt


def make_row(
    rec_dir: Path,
    meeting_id: str = ID_A,
    stem: str = STEM_A,
    *,
    audio_bytes: bytes = b"opus-audio-data",
    transcript_text: str = "# Audio Transcript\n\nHello world.\n",
    extra_files: dict[str, bytes] | None = None,
    **fields,
) -> dict:
    audio = Path(fields["audioPath"]) if "audioPath" in fields else rec_dir / f"{stem}.opus"
    transcript = Path(fields["transcriptPath"]) if "transcriptPath" in fields else rec_dir / f"{stem}.md"
    if not audio.exists():
        audio.write_bytes(audio_bytes)
    if not transcript.exists():
        transcript.write_text(transcript_text, encoding="utf-8")
    for name, data in (extra_files or {}).items():
        (rec_dir / name).write_bytes(data)
    row = {
        "id": meeting_id,
        "title": f"Recording {meeting_id}",
        "date": "2026-07-01T10:00:00",
        "duration": 42.5,
        "audioPath": str(audio),
        "transcriptPath": str(transcript),
        "transcriptionStatus": "completed",
    }
    row.update(fields)
    return row


def make_manager(rec_dir: Path, *rows: dict) -> MeetingManager:
    rec_dir.mkdir(parents=True, exist_ok=True)
    (rec_dir / "meetings.json").write_text(json.dumps(list(rows), indent=2), encoding="utf-8")
    return MeetingManager(str(rec_dir))


@pytest.fixture
def dirs(tmp_path: Path):
    rec = tmp_path / "recordings"
    rec.mkdir()
    trash = tmp_path / "recently-deleted"
    return rec, trash


def test_entry_format_on_disk_and_unknown_keys_preserved(dirs):
    rec, trash = dirs
    unknown_payload = {"futureFlag": True, "nested": [1, "x"]}
    row = make_row(
        rec,
        customFutureKey=unknown_payload,
        extra_files={f"{STEM_A}.captions.json": b'{"schemaVersion":1}'},
    )
    mgr = make_manager(rec, row)

    res = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))
    assert res is not None
    token = res["token"]
    assert re.fullmatch(r"[a-z0-9]{8,12}", token)
    assert ID_A not in token

    entry_dir = trash / token
    entry = json.loads((entry_dir / ENTRY_FILENAME).read_text(encoding="utf-8"))
    assert entry["schemaVersion"] == ENTRY_SCHEMA_VERSION
    assert entry["token"] == token
    assert entry["recordingId"] == ID_A
    assert entry["deletedAt"] == "2026-07-01T12:00:00.000Z"
    assert entry["row"]["customFutureKey"] == unknown_payload
    assert entry["rowFingerprint"].startswith("sha256:")
    # Stored file names are short (MAX_PATH safety) and real names are recorded in entry.json.
    for f in entry["files"]:
        assert len(f["storedName"]) <= 16
        assert (entry_dir / f["storedName"]).is_file()
    assert mgr.list_meetings() == []


@pytest.mark.parametrize("with_others", [True, False])
def test_move_and_restore_round_trip(dirs, with_others):
    rec, trash = dirs
    row_a = make_row(
        rec,
        ID_A,
        STEM_A,
        customUnknown={"keep": "me"},
        ai={"summary": {"status": "completed", "jsonPath": str(rec / f"{STEM_A}.summary.json")}},
        extra_files={f"{STEM_A}.summary.json": b'{"summary":"ok"}'},
    )
    rows = [row_a]
    if with_others:
        rows.append(make_row(rec, ID_B, STEM_B))
    mgr = make_manager(rec, *rows)

    moved = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))
    token = moved["token"]
    assert not (rec / f"{STEM_A}.opus").exists()
    assert not (rec / f"{STEM_A}.md").exists()
    assert not (rec / f"{STEM_A}.summary.json").exists()
    if with_others:
        assert (rec / f"{STEM_B}.opus").is_file()

    restored = rd.restore_recently_deleted(mgr, trash, token)
    assert restored == {
        "success": True,
        "token": token,
        "meetingId": ID_A,
        "idChanged": False,
        "filesRenamed": False,
        "title": f"Recording {ID_A}",
    }
    assert not (trash / token).exists()
    assert (rec / f"{STEM_A}.opus").is_file()
    assert (rec / f"{STEM_A}.md").is_file()
    assert (rec / f"{STEM_A}.summary.json").is_file()
    meetings = mgr.list_meetings()
    restored_row = next(m for m in meetings if m["id"] == ID_A)
    assert restored_row["customUnknown"] == {"keep": "me"}


def test_pending_request_comes_back_on_restore(dirs):
    rec, trash = dirs
    pending_req = {
        "engine": "parakeet",
        "model": "parakeet-tdt-0.6b-v3",
        "language": "auto",
        "device": "cpu",
        "computeType": "int8",
        "attemptId": "11111111-1111-1111-1111-111111111111",
    }
    row_a = make_row(rec, ID_A, STEM_A, transcriptionStatus="pending", transcriptionRequest=pending_req)
    mgr = make_manager(rec, row_a)

    token = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))["token"]
    listed = rd.list_recently_deleted(trash, clock=make_clock(BASE_TIME))
    assert listed["entries"][0]["hasTranscript"] is False

    res = rd.restore_recently_deleted(mgr, trash, token)
    assert res["success"] is True
    raw_rows = json.loads((rec / "meetings.json").read_text(encoding="utf-8"))
    assert raw_rows[0]["transcriptionStatus"] == "pending"
    assert raw_rows[0]["transcriptionRequest"] == pending_req


def test_shared_files_copied_and_reused_only_when_bytes_match(dirs):
    rec, trash = dirs
    shared_audio = rec / "shared.opus"
    shared_audio.write_bytes(b"shared-audio-v1")
    row_a = make_row(rec, ID_A, STEM_A, audioPath=str(shared_audio))
    row_b = make_row(rec, ID_B, STEM_B, audioPath=str(shared_audio))
    mgr = make_manager(rec, row_a, row_b)

    res_a = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))
    assert shared_audio.is_file()  # Still there for B.

    # Case 1: bytes unchanged -> restore reuses shared file in place.
    restore_a = rd.restore_recently_deleted(mgr, trash, res_a["token"])
    assert restore_a["success"] is True
    assert restore_a["filesRenamed"] is False
    assert shared_audio.read_bytes() == b"shared-audio-v1"

    # Case 2: delete again, modify shared file on disk -> restore does NOT overwrite or share changed bytes.
    res_a2 = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))
    shared_audio.write_bytes(b"shared-audio-v2-changed")
    restore_a2 = rd.restore_recently_deleted(mgr, trash, res_a2["token"])
    assert restore_a2["success"] is True
    assert restore_a2["filesRenamed"] is True
    assert shared_audio.read_bytes() == b"shared-audio-v2-changed"
    restored_a = next(m for m in mgr.list_meetings() if m["id"] == ID_A)
    assert Path(restored_a["audioPath"]).read_bytes() == b"shared-audio-v1"


def test_removing_one_shared_recording_for_good_leaves_other_whole(dirs):
    rec, trash = dirs
    shared_audio = rec / "shared.opus"
    shared_audio.write_bytes(b"shared-bytes")
    row_a = make_row(rec, ID_A, STEM_A, audioPath=str(shared_audio))
    row_b = make_row(rec, ID_B, STEM_B, audioPath=str(shared_audio))
    mgr = make_manager(rec, row_a, row_b)

    tok_a = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))["token"]
    del_res = rd.delete_permanently(mgr, trash, tok_a)
    assert del_res == {"success": True, "token": tok_a, "filesLeft": 0}
    assert shared_audio.read_bytes() == b"shared-bytes"
    assert [m["id"] for m in mgr.list_meetings()] == [ID_B]


def test_restore_with_taken_id_gets_next_free_id_and_rewrites_all_paths(dirs):
    rec, trash = dirs
    row_a = make_row(
        rec,
        ID_A,
        STEM_A,
        audio_bytes=b"old-audio",
        customKey="preserve-me",
        ai={
            "diarization": {"segmentsPath": str(rec / f"{STEM_A}.speakers.json")},
            "summary": {
                "status": "completed",
                "jsonPath": str(rec / f"{STEM_A}.summary.json"),
                "markdownPath": str(rec / f"{STEM_A}.summary.md"),
            },
        },
        extra_files={
            f"{STEM_A}.speakers.json": b"[]",
            f"{STEM_A}.summary.json": b"{}",
            f"{STEM_A}.summary.md": b"# Summary",
        },
    )
    mgr = make_manager(rec, row_a)
    tok = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))["token"]

    # A new recording reuses ID_A (e.g. after a downgrade to v0.5.4).
    new_row = make_row(rec, ID_A, STEM_A, audio_bytes=b"new-audio-after-downgrade", date="2026-07-02T10:00:00")
    mgr = make_manager(rec, new_row)

    # Settle must NOT confuse the new recording with the deleted entry!
    settled = rd.settle_recently_deleted(mgr, trash)
    assert settled["undoneDeletes"] == 0
    assert (trash / tok / ENTRY_FILENAME).is_file()
    assert (rec / f"{STEM_A}.opus").read_bytes() == b"new-audio-after-downgrade"

    # Restore assigns next free ID and rewrites every path without touching new_row's files.
    res = rd.restore_recently_deleted(mgr, trash, tok)
    assert res["success"] is True
    assert res["idChanged"] is True
    assert res["filesRenamed"] is True
    new_id = res["meetingId"]
    assert new_id == f"{ID_A}_1"
    assert (rec / f"{STEM_A}.opus").read_bytes() == b"new-audio-after-downgrade"
    restored = next(m for m in mgr.list_meetings() if m["id"] == new_id)
    assert restored["customKey"] == "preserve-me"
    assert Path(restored["audioPath"]).read_bytes() == b"old-audio"
    assert Path(restored["transcriptPath"]).is_file()
    assert Path(restored["ai"]["diarization"]["segmentsPath"]).is_file()
    assert Path(restored["ai"]["summary"]["jsonPath"]).is_file()
    assert Path(restored["ai"]["summary"]["markdownPath"]).is_file()


def test_restore_with_taken_file_name_keeps_id_and_never_overwrites(dirs):
    rec, trash = dirs
    row_a = make_row(rec, ID_A, STEM_A, audio_bytes=b"original-audio")
    mgr = make_manager(rec, row_a)
    tok = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))["token"]

    # Stray file with the same name appears while ID_A is free.
    (rec / f"{STEM_A}.opus").write_bytes(b"stray-file-must-survive")

    res = rd.restore_recently_deleted(mgr, trash, tok)
    assert res["success"] is True
    assert res["filesRenamed"] is True
    assert (rec / f"{STEM_A}.opus").read_bytes() == b"stray-file-must-survive"
    restored = next(m for m in mgr.list_meetings() if m["id"] == res["meetingId"])
    assert Path(restored["audioPath"]).read_bytes() == b"original-audio"


def test_older_meetings_json_put_back_restores_files_without_overwriting(dirs):
    rec, trash = dirs
    row_a = make_row(rec, ID_A, STEM_A, audio_bytes=b"audio-a", transcript_text="transcript-a")
    row_b = make_row(rec, ID_B, STEM_B)
    mgr = make_manager(rec, row_a, row_b)
    backup_json = (rec / "meetings.json").read_bytes()

    tok = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))["token"]
    # Put back the older meetings.json, with a conflicting transcript file already in recordings/.
    (rec / "meetings.json").write_bytes(backup_json)
    (rec / f"{STEM_A}.md").write_text("do-not-overwrite", encoding="utf-8")

    rd.settle_recently_deleted(mgr, trash)
    # Audio came back, conflicting transcript was NOT overwritten, entry kept safely for the conflict.
    assert (rec / f"{STEM_A}.opus").read_bytes() == b"audio-a"
    assert (rec / f"{STEM_A}.md").read_text(encoding="utf-8") == "do-not-overwrite"
    assert (trash / tok).is_dir()


def test_list_reply_shape_ordering_unreadable_and_missing_folder(dirs):
    rec, trash = dirs
    # Non-existent folder: read-only, creates nothing.
    empty = rd.list_recently_deleted(trash, clock=make_clock(BASE_TIME))
    assert empty == {
        "success": True,
        "retentionDays": 30,
        "totalBytes": 0,
        "entries": [],
        "unreadable": [],
    }
    assert not trash.exists()

    row_a = make_row(rec, ID_A, STEM_A)
    row_b = make_row(rec, ID_B, STEM_B)
    mgr = make_manager(rec, row_a, row_b)

    tok_a = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))["token"]
    tok_b = rd.move_recording_to_recently_deleted(
        mgr, trash, ID_B, clock=make_clock(BASE_TIME + timedelta(hours=2))
    )["token"]

    # Add a newer-version entry and a damaged entry.
    newer_dir = trash / "newer0000001"
    newer_dir.mkdir()
    (newer_dir / ENTRY_FILENAME).write_text(json.dumps({"schemaVersion": 99}), encoding="utf-8")
    damaged_dir = trash / "bad000000001"
    damaged_dir.mkdir()
    (damaged_dir / ENTRY_FILENAME).write_text("{not json", encoding="utf-8")

    listed = rd.list_recently_deleted(trash, clock=make_clock(BASE_TIME + timedelta(days=5)))
    assert listed["success"] is True
    assert [e["token"] for e in listed["entries"]] == [tok_b, tok_a]  # Newest first.
    assert listed["entries"][0]["daysLeft"] == 26  # 25d 2h left -> rounded UP to 26.
    assert listed["entries"][0]["due"] is False
    assert listed["entries"][1]["daysLeft"] == 25
    assert listed["entries"][0]["hasTranscript"] is True
    assert listed["entries"][0]["hasSummary"] is False
    unreadable_map = {u["token"]: u["reason"] for u in listed["unreadable"]}
    assert unreadable_map == {"newer0000001": "newer-version", "bad000000001": "damaged"}
    expected_total = sum(e["sizeBytes"] for e in listed["entries"]) + sum(
        u["sizeBytes"] for u in listed["unreadable"]
    )
    assert listed["totalBytes"] == expected_total


def test_entry_with_missing_file_is_listed_and_restorable(dirs):
    rec, trash = dirs
    row_a = make_row(rec, ID_A, STEM_A)
    mgr = make_manager(rec, row_a)
    tok = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))["token"]

    # Remove the transcript file from inside the entry.
    entry = json.loads((trash / tok / ENTRY_FILENAME).read_text(encoding="utf-8"))
    tr_stored = next(f["storedName"] for f in entry["files"] if f["kind"] == "transcript")
    (trash / tok / tr_stored).unlink()

    listed = rd.list_recently_deleted(trash, clock=make_clock(BASE_TIME))
    assert listed["entries"][0]["fileCount"] == 1

    res = rd.restore_recently_deleted(mgr, trash, tok)
    assert res["success"] is True
    assert (rec / f"{STEM_A}.opus").is_file()


def test_delete_many_touches_only_named_tokens_and_reports_missing_and_unreadable(dirs):
    rec, trash = dirs
    row_a = make_row(rec, ID_A, STEM_A)
    row_b = make_row(rec, ID_B, STEM_B)
    mgr = make_manager(rec, row_a, row_b)

    tok_a = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))["token"]
    tok_b = rd.move_recording_to_recently_deleted(mgr, trash, ID_B, clock=make_clock(BASE_TIME))["token"]

    bad_tok = "bad000000002"
    (trash / bad_tok).mkdir()
    (trash / bad_tok / ENTRY_FILENAME).write_text("broken", encoding="utf-8")

    # Delete only tok_a, bad_tok, and a missing token — tok_b must remain untouched!
    res = rd.delete_many_permanently(mgr, trash, [tok_a, bad_tok, "missing00001"])
    assert res["success"] is True
    assert res["deleted"] == [tok_a]
    assert res["missing"] == ["missing00001"]
    assert len(res["failed"]) == 1
    assert res["failed"][0]["token"] == bad_tok
    assert res["failed"][0]["code"] == "ENTRY_UNREADABLE"
    assert (trash / tok_b).is_dir()
    assert (trash / bad_tok).is_dir()

    # Invalid token lists are rejected.
    assert rd.delete_many_permanently(mgr, trash, [])["code"] == "INVALID_REQUEST"
    assert rd.delete_many_permanently(mgr, trash, [tok_b, tok_b])["code"] == "INVALID_REQUEST"
    assert rd.delete_many_permanently(mgr, trash, ["../escape"])["code"] == "INVALID_REQUEST"


def test_listed_recording_is_never_permanently_deleted(dirs):
    rec, trash = dirs
    row_a = make_row(rec, ID_A, STEM_A)
    mgr = make_manager(rec, row_a)

    # Simulate a cut-off delete (entry exists while row_a is still in meetings.json).
    prepared = rd.prepare_move_to_recently_deleted(
        rec, trash, row_a, [("audio", rec / f"{STEM_A}.opus")], [], clock=make_clock(BASE_TIME)
    )
    res = rd.delete_permanently(mgr, trash, prepared.token)
    assert res["success"] is False
    assert res["code"] == "DELETE_FAILED"
    assert (trash / prepared.token).is_dir()


def test_locked_file_rolls_back_move_and_restore_and_counts_files_left_on_remove(dirs, monkeypatch):
    skip_waits(monkeypatch)
    rec, trash = dirs
    row_a = make_row(rec, ID_A, STEM_A)
    mgr = make_manager(rec, row_a)

    if sys.platform == "win32":
        # Real Windows open file handle blocks rename/unlink.
        with open(rec / f"{STEM_A}.opus", "rb"):
            with pytest.raises(PermissionError):
                rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))
        # Whole recording stayed in History and no half-entry was left.
        assert (rec / f"{STEM_A}.opus").is_file()
        assert (rec / f"{STEM_A}.md").is_file()
        assert [m["id"] for m in mgr.list_meetings()] == [ID_A]
        assert rd.list_recently_deleted(trash)["entries"] == []

        # Now move succeeds, then hold a stored file open during permanent delete after mark_dir_removing.
        tok = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))["token"]
        entry = json.loads((trash / tok / ENTRY_FILENAME).read_text(encoding="utf-8"))
        audio_stored = next(f["storedName"] for f in entry["files"] if f["kind"] == "audio")

        held_handle = []

        def hold_after_mark(step: str):
            if step == "entry_marked_removing":
                removing = next(p for p in trash.iterdir() if p.name.startswith(f".{tok}.removing"))
                held_handle.append(open(removing / audio_stored, "rb"))

        try:
            del_res = rd.delete_permanently(mgr, trash, tok, on_step=hold_after_mark)
            assert del_res == {"success": True, "token": tok, "filesLeft": 1}
            listed = rd.list_recently_deleted(trash)
            assert listed["entries"] == []
            assert listed["totalBytes"] > 0  # Cut-off/locked removal still counts in storage!
        finally:
            for h in held_handle:
                h.close()

        # Next settle removes the leftover and storage drops to 0.
        rd.settle_recently_deleted(mgr, trash)
        assert rd.list_recently_deleted(trash)["totalBytes"] == 0
    else:
        # On POSIX, open handles don't block rename; verify rollback via simulated PermissionError.
        from meetings import recently_deleted as rd_mod

        orig_rename = rd_mod.rename_with_retry

        def fail_second(src, dst, **kw):
            if src.name.endswith(".md"):
                raise PermissionError("simulated lock")
            return orig_rename(src, dst, **kw)

        monkeypatch.setattr(rd_mod, "rename_with_retry", fail_second)
        with pytest.raises(PermissionError):
            rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))
        assert (rec / f"{STEM_A}.opus").is_file()
        assert (rec / f"{STEM_A}.md").is_file()
        assert [m["id"] for m in mgr.list_meetings()] == [ID_A]


def test_path_guard_rejects_traversal_and_never_follows_links(dirs, tmp_path):
    rec, trash = dirs
    outside = tmp_path / "outside"
    outside.mkdir()
    secret = outside / "secret.txt"
    secret.write_text("do-not-touch", encoding="utf-8")

    mgr = make_manager(rec)
    assert rd.restore_recently_deleted(mgr, trash, "../outside")["code"] == "INVALID_REQUEST"
    assert rd.delete_permanently(mgr, trash, "bad/token")["code"] == "INVALID_REQUEST"

    trash.mkdir(exist_ok=True)
    link_path = trash / "link00000001"
    if sys.platform == "win32":
        # Windows directory junctions work without elevation.
        cp = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link_path), str(outside)],
            capture_output=True,
            text=True,
        )
        if cp.returncode != 0:
            pytest.skip(f"Junction creation unavailable: {cp.stderr}")
    else:
        os.symlink(outside, link_path, target_is_directory=True)

    listed = rd.list_recently_deleted(trash)
    assert listed["entries"] == []
    assert any(u["token"] == "link00000001" and u["reason"] == "damaged" for u in listed["unreadable"])
    # Restore and delete refuse to follow the link and leave outside/ untouched.
    assert rd.restore_recently_deleted(mgr, trash, "link00000001")["code"] == "ENTRY_NOT_FOUND"
    assert rd.delete_permanently(mgr, trash, "link00000001")["code"] == "ENTRY_NOT_FOUND"
    assert secret.read_text(encoding="utf-8") == "do-not-touch"


def test_copy_failure_for_shared_file_changes_nothing(dirs, monkeypatch):
    rec, trash = dirs
    shared_audio = rec / "shared.opus"
    shared_audio.write_bytes(b"shared-bytes")
    row_a = make_row(rec, ID_A, STEM_A, audioPath=str(shared_audio))
    row_b = make_row(rec, ID_B, STEM_B, audioPath=str(shared_audio))
    mgr = make_manager(rec, row_a, row_b)

    def boom(_src, _dst):
        raise OSError("disk full during copy")

    monkeypatch.setattr(rd, "copy_file_durable", boom)
    with pytest.raises(OSError, match="disk full"):
        rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))

    assert sorted(m["id"] for m in mgr.list_meetings()) == [ID_A, ID_B]
    assert shared_audio.read_bytes() == b"shared-bytes"
    assert (rec / f"{STEM_A}.md").is_file()
    assert rd.list_recently_deleted(trash)["entries"] == []


@pytest.mark.parametrize("first_deleted_first", [True, False])
def test_two_recordings_sharing_audio_both_come_back(dirs, first_deleted_first):
    rec, trash = dirs
    shared_audio = rec / f"{STEM_A}.opus"
    shared_audio.write_bytes(b"shared-audio")
    row_a = make_row(rec, ID_A, STEM_A, audioPath=str(shared_audio))
    row_b = make_row(rec, ID_B, STEM_B, audioPath=str(shared_audio))
    mgr = make_manager(rec, row_a, row_b)

    order = (ID_A, ID_B) if first_deleted_first else (ID_B, ID_A)
    tok1 = rd.move_recording_to_recently_deleted(mgr, trash, order[0], clock=make_clock(BASE_TIME))["token"]
    tok2 = rd.move_recording_to_recently_deleted(mgr, trash, order[1], clock=make_clock(BASE_TIME))["token"]
    assert not shared_audio.exists()

    r1 = rd.restore_recently_deleted(mgr, trash, tok1)
    r2 = rd.restore_recently_deleted(mgr, trash, tok2)
    assert r1["success"] and r2["success"]
    assert shared_audio.read_bytes() == b"shared-audio"
    assert sorted(m["id"] for m in mgr.list_meetings()) == [ID_A, ID_B]


def test_two_processes_concurrent_delete_and_restore(dirs):
    """Two real Python subprocesses racing on the same library lock keep data consistent."""
    rec, trash = dirs
    row_a = make_row(rec, ID_A, STEM_A)
    mgr = make_manager(rec, row_a)
    backend_dir = str(Path(__file__).resolve().parents[2] / "backend")

    # Race 1: two processes deleting the same recording at once.
    script = (
        "import json, sys; from pathlib import Path; "
        f"sys.path.insert(0, {backend_dir!r}); "
        "from meeting_manager import MeetingManager; "
        "from meetings import recently_deleted as rd; "
        f"mgr = MeetingManager({str(rec)!r}); "
        f"res = rd.move_recording_to_recently_deleted(mgr, Path({str(trash)!r}), {ID_A!r}); "
        "print(json.dumps(res))"
    )
    p1 = subprocess.Popen([sys.executable, "-c", script], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    p2 = subprocess.Popen([sys.executable, "-c", script], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    out1, err1 = p1.communicate(timeout=30)
    out2, err2 = p2.communicate(timeout=30)
    assert p1.returncode == 0, err1
    assert p2.returncode == 0, err2
    results = [json.loads(out1), json.loads(out2)]
    winners = [r for r in results if r is not None]
    assert len(winners) == 1
    tok = winners[0]["token"]
    assert mgr.list_meetings() == []
    assert len(rd.list_recently_deleted(trash)["entries"]) == 1

    # Race 2: one process restores while another permanently deletes the same token.
    restore_script = (
        "import json, sys; from pathlib import Path; "
        f"sys.path.insert(0, {backend_dir!r}); "
        "from meeting_manager import MeetingManager; "
        "from meetings import recently_deleted as rd; "
        f"mgr = MeetingManager({str(rec)!r}); "
        f"print(json.dumps(rd.restore_recently_deleted(mgr, Path({str(trash)!r}), {tok!r})))"
    )
    delete_script = (
        "import json, sys; from pathlib import Path; "
        f"sys.path.insert(0, {backend_dir!r}); "
        "from meeting_manager import MeetingManager; "
        "from meetings import recently_deleted as rd; "
        f"mgr = MeetingManager({str(rec)!r}); "
        f"print(json.dumps(rd.delete_permanently(mgr, Path({str(trash)!r}), {tok!r})))"
    )
    pr = subprocess.Popen([sys.executable, "-c", restore_script], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    pd = subprocess.Popen([sys.executable, "-c", delete_script], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    outr, errr = pr.communicate(timeout=30)
    outd, errd = pd.communicate(timeout=30)
    assert pr.returncode == 0, errr
    assert pd.returncode == 0, errd
    rr = json.loads(outr)
    rd_res = json.loads(outd)
    # Exactly one succeeded; the other got ENTRY_NOT_FOUND.
    assert rr["success"] != rd_res["success"]
    if rr["success"]:
        assert rd_res["code"] == "ENTRY_NOT_FOUND"
        assert [m["id"] for m in mgr.list_meetings()] == [ID_A]
        assert (rec / f"{STEM_A}.opus").is_file()
    else:
        assert rr["code"] == "ENTRY_NOT_FOUND"
        assert mgr.list_meetings() == []
    assert rd.list_recently_deleted(trash)["entries"] == []


def test_two_processes_purge_racing_with_restore(dirs):
    """A due purge and a restore racing across two processes keep the recording in one valid state."""
    rec, trash = dirs
    row_a = make_row(rec, ID_A, STEM_A)
    mgr = make_manager(rec, row_a)
    tok = rd.move_recording_to_recently_deleted(mgr, trash, ID_A, clock=make_clock(BASE_TIME))["token"]

    # One look counts at most a week. The look at t1 is the first after 30 days, so the purge at t2 can remove tok.
    for days in (6, 12, 18, 24):
        assert rd.purge_due_entries(mgr, trash, clock=make_clock(BASE_TIME + timedelta(days=days)))["purged"] == []
    t1 = BASE_TIME + timedelta(days=31)
    t2 = t1 + timedelta(hours=25)
    assert rd.purge_due_entries(mgr, trash, clock=make_clock(t1))["purged"] == []

    backend_dir = str(Path(__file__).resolve().parents[2] / "backend")
    restore_script = (
        "import json, sys; from pathlib import Path; "
        f"sys.path.insert(0, {backend_dir!r}); "
        "from meeting_manager import MeetingManager; "
        "from meetings import recently_deleted as rd; "
        f"mgr = MeetingManager({str(rec)!r}); "
        f"print(json.dumps(rd.restore_recently_deleted(mgr, Path({str(trash)!r}), {tok!r})))"
    )
    purge_script = (
        "import json, sys; from datetime import datetime, timezone; from pathlib import Path; "
        f"sys.path.insert(0, {backend_dir!r}); "
        "from meeting_manager import MeetingManager; "
        "from meetings import recently_deleted as rd; "
        f"mgr = MeetingManager({str(rec)!r}); "
        f"t = datetime.fromisoformat({t2.isoformat()!r}); "
        f"print(json.dumps(rd.purge_due_entries(mgr, Path({str(trash)!r}), clock=lambda: t)))"
    )
    pr = subprocess.Popen([sys.executable, "-c", restore_script], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    pp = subprocess.Popen([sys.executable, "-c", purge_script], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    outr, errr = pr.communicate(timeout=30)
    outp, errp = pp.communicate(timeout=30)
    assert pr.returncode == 0, errr
    assert pp.returncode == 0, errp
    rr = json.loads(outr)
    rp = json.loads(outp)

    # Either restore won (and purge removed nothing), or purge won (and restore got ENTRY_NOT_FOUND).
    if rr["success"]:
        assert rp["purged"] == []
        assert [m["id"] for m in mgr.list_meetings()] == [ID_A]
        assert (rec / f"{STEM_A}.opus").is_file()
    else:
        assert rr["code"] == "ENTRY_NOT_FOUND"
        assert rp["purged"] == [tok]
        assert mgr.list_meetings() == []
    assert rd.list_recently_deleted(trash)["entries"] == []
