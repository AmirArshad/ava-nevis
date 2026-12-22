"""How one sync of the History index runs: the order of its reads, its transactions and its row choices.

The order matters. The first fingerprint is taken before the recordings are listed and the second
after the files are read, so a change in between is never hidden by a stored fingerprint.
"""

from __future__ import annotations

import json
import os
import sqlite3

import pytest

from backend.search import index_sync
from backend.search.history_index import _connect_sqlite, _create_schema, rebuild_history_index, sync_history_index

ROW_TABLES = ("indexed_meetings", "meeting_file_stats", "passages", "index_meta")
OLD_NS = 1_700_000_000_000_000_000
GOOD = ("fp", False)  # a fingerprint, and whether a file is too new to trust it


def _write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="\n")
    os.utime(path, ns=(OLD_NS, OLD_NS))
    return str(path)


def _meeting(recordings, meeting_id, *, text="The harbor wall needs repair.", folder="", **changes):
    path = recordings / folder / f"{meeting_id}_transcript.md"
    return {
        "id": meeting_id, "title": f"Title {meeting_id}", "date": "2026-01-02T03:04:05", "tag": "",
        "durationSeconds": 60, "language": "en", "transcriptPath": _write(path, text + "\n"),
        "transcriptionStatus": "completed", **changes,
    }


class _World:
    """A recordings folder, an index, and what the sync asked for in order."""

    def __init__(self, tmp_path, monkeypatch):
        self.recordings = tmp_path / "recordings"
        self.recordings.mkdir()
        self.index = tmp_path / "search" / "index.sqlite"
        self.meetings = []
        self.events = []
        self.fingerprints = []
        world = self

        class Manager(index_sync._get_meeting_manager_cls()):
            def __init__(self, recordings_dir):
                world.events.append("manager")
                super().__init__(recordings_dir=recordings_dir)

            def list_meetings(self):
                world.events.append("list")
                return [dict(meeting) for meeting in world.meetings]

        monkeypatch.setattr(index_sync, "_get_meeting_manager_cls", lambda: Manager)
        fingerprint = index_sync._compute_sync_fingerprint

        def compute(recordings, extra_dirs):
            world.events.append(("fingerprint", list(extra_dirs)))
            real = fingerprint(recordings, extra_dirs)
            return world.fingerprints.pop(0) if world.fingerprints else real

        monkeypatch.setattr(index_sync, "_compute_sync_fingerprint", compute)
        snapshot = index_sync._extract_meeting_snapshot

        def extract(manager, meeting, **kwargs):
            world.events.append(("read", meeting["id"]))
            return snapshot(manager, meeting, **kwargs)

        monkeypatch.setattr(index_sync, "_extract_meeting_snapshot", extract)
        self.conn = None

    def add(self, meeting_id, **changes):
        self.meetings.append(_meeting(self.recordings, meeting_id, **changes))

    def open(self):
        self.index.parent.mkdir(parents=True, exist_ok=True)
        self.conn = _connect_sqlite(self.index)
        with self.conn:
            _create_schema(self.conn)

    def fresh(self):
        self.open()
        return self.sync(fresh_build=True)

    def sync(self, **kwargs):
        self.events.clear()
        return index_sync._sync_connection(self.conn, self.recordings, **kwargs)

    def sync_without_shortcut(self):
        """An index that has no stored fingerprint takes the full way through."""
        self.set_meta("sync_fingerprint", "")
        return self.sync()

    def set_meta(self, key, value):
        with self.conn:
            self.conn.execute("INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)", (key, value))

    def meta(self, key):
        row = self.conn.execute("SELECT value FROM index_meta WHERE key = ?", (key,)).fetchone()
        return row and row["value"]

    def rows(self):
        return {
            table: sorted(tuple(map(str, row)) for row in self.conn.execute(f"SELECT * FROM {table}"))
            for table in ROW_TABLES
        }

    def stat_ids(self):
        return [row[0] for row in self.conn.execute("SELECT meeting_id FROM meeting_file_stats ORDER BY 1")]

    def texts(self):
        return [tuple(row) for row in self.conn.execute(
            "SELECT meeting_id, text FROM passages WHERE kind = 'transcript' ORDER BY meeting_id, seq_index"
        )]

    def reads(self):
        return [event[1] for event in self.events if event[0] == "read"]


@pytest.fixture
def world(tmp_path, monkeypatch):
    made = _World(tmp_path, monkeypatch)
    yield made
    if made.conn is not None:
        made.conn.close()


# --- order of the reads -----------------------------------------------------------------------------


def test_a_fresh_build_fingerprints_before_the_list_and_after_the_reads(world):
    world.add("a", folder="imported")
    world.add("b")
    stats = world.fresh()
    assert world.events == [
        ("fingerprint", []), "manager", "list", ("read", "a"), ("read", "b"), ("fingerprint", ["imported"]),
    ]
    assert stats == {
        "schemaVersion": index_sync.INDEX_SCHEMA_VERSION, "syncedMeetings": 2, "removedMeetings": 0,
        "totalMeetings": 2, "totalPassages": world.conn.execute("SELECT COUNT(*) FROM passages").fetchone()[0],
        "lastSyncedAt": world.meta("last_synced_at"),
    }


def test_a_later_sync_starts_from_the_folders_it_already_knows(world):
    world.add("a", folder="imported")
    world.fresh()
    assert world.meta("sync_extra_dirs") == "imported"
    world.fingerprints = [GOOD, GOOD]
    world.sync_without_shortcut()
    assert world.events == [("fingerprint", ["imported"]), "manager", "list", ("fingerprint", ["imported"])]
    assert world.meta("sync_fingerprint") == "fp"


def test_a_fresh_build_does_not_use_the_shortcut_or_the_known_folders(world):
    world.add("a")
    world.open()
    world.set_meta("sync_extra_dirs", "elsewhere")
    world.set_meta("sync_fingerprint", "stored")
    world.set_meta("total_meetings", "7")
    world.set_meta("total_passages", "7")
    world.fingerprints = [("stored", False), ("stored", False)]
    assert world.sync(fresh_build=True)["totalMeetings"] == 1
    assert world.events[0] == ("fingerprint", [])


@pytest.mark.parametrize("stored", [None, "", "\n\n", "one\n\ntwo"])
def test_the_stored_folder_list_may_be_missing_empty_or_have_gaps(world, stored):
    world.fresh()
    if stored is None:
        with world.conn:
            world.conn.execute("DELETE FROM index_meta WHERE key = 'sync_extra_dirs'")
    else:
        world.set_meta("sync_extra_dirs", stored)
    world.sync_without_shortcut()
    assert world.events[0] == ("fingerprint", ["one", "two"] if stored and "one" in stored else [])
    assert world.meta("sync_extra_dirs") == ""


def test_an_unchanged_index_is_answered_from_the_stored_counts(world):
    world.add("a")
    world.fingerprints = [GOOD, GOOD]
    first = world.fresh()
    world.fingerprints = [GOOD]
    assert world.sync() == {**first, "syncedMeetings": 0}
    assert world.events == [("fingerprint", [])]


# --- which recordings are read ----------------------------------------------------------------------


@pytest.mark.parametrize("fresh", [True, False])
def test_records_without_an_id_and_repeated_ids_are_skipped(world, fresh):
    if not fresh:
        world.fresh()
    world.add("nameless", id="")
    world.add("a", text="first text")
    world.add("a2", text="second text", id=" a ")
    world.add("b", id=None)
    stats = world.fresh() if fresh else world.sync_without_shortcut()
    assert world.reads() == ["a"]
    assert (stats["syncedMeetings"], stats["totalMeetings"]) == (1, 1)
    assert world.texts() == [("a", "first text")]


def test_a_recording_without_a_snapshot_is_left_as_it_was(world, monkeypatch):
    world.add("a")
    world.add("b")
    world.fresh()
    before = world.texts()
    world.meetings[0]["title"] = "Renamed"
    monkeypatch.setattr(index_sync, "_extract_meeting_snapshot", lambda *_args, **_kwargs: None)
    stats = world.sync_without_shortcut()
    assert (stats["syncedMeetings"], stats["removedMeetings"], stats["totalMeetings"]) == (0, 0, 2)
    assert world.texts() == before


@pytest.mark.parametrize("change", [
    {"title": "New title"},
    {"tag": "interview"},
    {"ai": {"diarization": {"speakerNames": {"SPEAKER_00": "Alice"}}}},
], ids=["title", "tag", "speaker names"])
def test_a_change_in_the_record_alone_reads_and_writes_that_recording(world, change):
    world.add("a")
    world.add("b")
    world.fresh()
    world.meetings[1].update(change)
    stats = world.sync_without_shortcut()
    assert world.reads() == ["b"]
    assert (stats["syncedMeetings"], stats["totalMeetings"]) == (1, 2)


@pytest.mark.parametrize("column", [
    "title_hash", "tag", "speaker_names_hash", "transcript_hash", "summary_hash", "captions_hash",
])
def test_each_stored_value_alone_makes_a_row_outdated(world, column):
    world.add("a")
    world.fresh()
    good = world.rows()["indexed_meetings"]
    with world.conn:
        world.conn.execute(f"UPDATE indexed_meetings SET {column} = 'other'")
        world.conn.execute("UPDATE meeting_file_stats SET transcript_sig = 'other'")
    stats = world.sync_without_shortcut()
    assert world.reads() == ["a"]
    assert stats["syncedMeetings"] == 1
    assert [row[:-1] for row in world.rows()["indexed_meetings"]] == [row[:-1] for row in good]


@pytest.mark.parametrize("column", ["title_hash", "tag", "speaker_names_hash"])
def test_an_outdated_record_value_is_read_even_when_its_files_look_unchanged(world, column):
    world.add("a")
    world.fresh()
    with world.conn:
        world.conn.execute(f"UPDATE indexed_meetings SET {column} = 'other'")
    world.sync_without_shortcut()
    assert world.reads() == ["a"]


@pytest.mark.parametrize("damage", ["missing row", "other signature", "table missing"])
def test_a_recording_that_reads_the_same_only_gets_its_file_signature_back(world, damage):
    world.add("a")
    world.fresh()
    good = world.rows()
    with world.conn:
        world.conn.execute({
            "missing row": "DELETE FROM meeting_file_stats",
            "other signature": "UPDATE meeting_file_stats SET transcript_sig = 'other'",
            "table missing": "DROP TABLE meeting_file_stats",
        }[damage])
    stats = world.sync_without_shortcut()
    assert world.reads() == ["a"]
    assert stats["syncedMeetings"] == 0
    after = world.rows()
    assert {name: after[name] for name in ROW_TABLES[:3]} == {name: good[name] for name in ROW_TABLES[:3]}


def _unreadable(monkeypatch):
    monkeypatch.setattr(index_sync, "_read_utf8_and_hash", lambda *_args: ("", ""))


def _just_written(monkeypatch):
    monkeypatch.setattr(index_sync.time, "time_ns", lambda: OLD_NS + 1)


@pytest.mark.parametrize("fault", [_unreadable, _just_written])
@pytest.mark.parametrize("way", ["fresh", "changed", "same"])
def test_a_file_that_could_not_be_trusted_keeps_no_signature(world, monkeypatch, fault, way):
    world.add("a")
    if way != "fresh":
        if way == "same" and fault is _unreadable:
            with monkeypatch.context() as patch:
                fault(patch)
                world.fresh()
        else:
            world.fresh()
        with world.conn:
            world.conn.execute("INSERT OR REPLACE INTO meeting_file_stats VALUES ('a', 'x', 'x', 'x')")
        if way == "changed":
            world.meetings[0]["title"] = "Renamed"
    fault(monkeypatch)
    stats = world.fresh() if way == "fresh" else world.sync_without_shortcut()
    assert world.reads() == ["a"]
    assert stats["syncedMeetings"] == (0 if way == "same" else 1)
    assert world.stat_ids() == []
    assert world.meta("sync_fingerprint") == ""


def test_a_removed_recording_leaves_every_table(world):
    world.add("a")
    world.add("b")
    world.fresh()
    world.meetings.pop(0)
    stats = world.sync_without_shortcut()
    assert (stats["syncedMeetings"], stats["removedMeetings"], stats["totalMeetings"]) == (0, 1, 1)
    assert {row[0] for row in world.conn.execute("SELECT meeting_id FROM indexed_meetings")} == {"b"}
    assert world.stat_ids() == ["b"]
    assert {meeting for meeting, _text in world.texts()} == {"b"}


def test_a_later_sync_writes_the_same_rows_as_a_fresh_build(world, tmp_path):
    world.add("a", text="**[00:01 - 00:04]** **Alice:**\nHarbor.\n\n**[00:09 - 00:12]** **Bob:**\nPilings.")
    world.fresh()
    world.meetings[0].update(title="Renamed", tag="interview", durationSeconds=90, language="de")
    _write(world.recordings / "a_transcript.md", "Untimed text.\n\nMore of it.\n")
    world.add("b", folder="imported")
    world.sync_without_shortcut()
    synced = world.rows()
    world.conn.close()
    world.index = tmp_path / "second" / "index.sqlite"
    world.fresh()
    built = world.rows()

    def shape(rows):
        return {
            # Leave out the time of the sync and the row numbers.
            "indexed_meetings": [row[:-1] for row in rows["indexed_meetings"]],
            "meeting_file_stats": rows["meeting_file_stats"],
            "passages": sorted(row[1:] for row in rows["passages"]),
        }

    assert shape(synced) == shape(built)
    assert ("Renamed", "de", "interview") == (synced["indexed_meetings"][0][1],) + tuple(
        world.conn.execute("SELECT language, tag FROM indexed_meetings WHERE meeting_id = 'a'").fetchone()
    )


# --- the stored fingerprint -------------------------------------------------------------------------


@pytest.mark.parametrize(("before", "after", "stored"), [
    (GOOD, GOOD, "fp"),
    (("fp", True), GOOD, ""),
    (GOOD, ("fp", True), ""),
    (("", False), ("", False), ""),
    ((None, False), (None, False), ""),
    (GOOD, ("", False), ""),
    (GOOD, ("other", False), ""),
], ids=["stable", "first too new", "second too new", "both empty", "both missing", "second empty", "changed"])
@pytest.mark.parametrize("fresh", [True, False])
def test_the_fingerprint_is_only_stored_when_nothing_moved(world, before, after, stored, fresh):
    world.add("a")
    if not fresh:
        world.fresh()
    world.fingerprints = [before, after]
    if fresh:
        world.fresh()
    else:
        world.sync_without_shortcut()
    assert world.fingerprints == []
    assert world.meta("sync_fingerprint") == stored


def test_the_fingerprint_is_not_stored_while_a_folder_is_new(world):
    world.add("a", folder="imported")
    world.fingerprints = [GOOD, GOOD]
    world.fresh()
    assert (world.meta("sync_fingerprint"), world.meta("sync_extra_dirs")) == ("", "imported")
    world.fingerprints = [GOOD, GOOD]
    world.sync()
    assert (world.meta("sync_fingerprint"), world.meta("sync_extra_dirs")) == ("fp", "imported")


@pytest.mark.parametrize("flag", ["had_read_error", "has_racy_stat"])
def test_one_untrusted_file_alone_stops_the_fingerprint(world, monkeypatch, flag):
    world.add("a")
    world.add("b")
    real = index_sync._extract_meeting_snapshot
    monkeypatch.setattr(
        index_sync, "_extract_meeting_snapshot",
        lambda manager, meeting, **kwargs: {**real(manager, meeting, **kwargs), flag: meeting["id"] == "a"},
    )
    world.fingerprints = [GOOD, GOOD]
    world.fresh()
    assert world.meta("sync_fingerprint") == ""
    assert world.stat_ids() == ["b"]


# --- transactions -----------------------------------------------------------------------------------


class _LoggedConnection:
    """Passes everything on and notes each call that the sync makes itself."""

    def __init__(self, conn):
        self.conn, self.calls = conn, []

    def _note(self, sql):
        words = sql.split()
        if words[0] in ("INSERT", "DELETE"):
            self.calls.append(f"{words[0]} {words[4 if words[1] == 'OR' else 2].partition('(')[0]}")

    def execute(self, sql, *args):
        self._note(sql)
        return self.conn.execute(sql, *args)

    def executemany(self, sql, *args):
        self._note(sql)
        return self.conn.executemany(sql, *args)

    def commit(self):
        self.calls.append("commit")
        self.conn.commit()

    def __enter__(self):
        self.calls.append("begin")
        return self.conn.__enter__()

    def __exit__(self, *error):
        self.calls.append("end")
        return self.conn.__exit__(*error)


@pytest.mark.parametrize("fresh", [True, False])
def test_every_row_is_written_in_one_transaction(world, fresh):
    world.add("a")
    world.add("b")
    if fresh:
        world.open()
    else:
        world.fresh()
        world.meetings.pop(0)
        world.meetings[0]["title"] = "Renamed"
        world.add("c")
        world.set_meta("sync_fingerprint", "")
    logged = _LoggedConnection(world.conn)
    index_sync._sync_connection(logged, world.recordings, fresh_build=fresh)
    written = ["INSERT indexed_meetings", "INSERT meeting_file_stats"]
    assert logged.calls == ["begin", *(
        [*written, "INSERT passages"] if fresh else [
            "DELETE passages", "DELETE indexed_meetings", "DELETE meeting_file_stats",
            "DELETE passages", *written, "INSERT passages",
            "DELETE passages", *written, "INSERT passages",
        ]
    ), "INSERT index_meta", "end"]
    assert world.conn.in_transaction is False


@pytest.mark.parametrize("fresh", [True, False])
def test_a_failure_at_the_last_write_takes_everything_back(world, fresh):
    world.add("a")
    world.add("b")
    if fresh:
        world.open()
    else:
        world.fresh()
        world.meetings.pop(0)
        world.meetings[0]["title"] = "Renamed"
        world.add("c")
        world.set_meta("sync_fingerprint", "")
    before = world.rows()
    world.conn.execute(
        "CREATE TEMP TRIGGER late BEFORE INSERT ON index_meta BEGIN SELECT RAISE(ABORT, 'late failure'); END"
    )
    with pytest.raises(sqlite3.DatabaseError, match="late failure"):
        world.sync(fresh_build=fresh)
    assert world.conn.in_transaction is False
    assert world.rows() == before


def test_a_failure_while_splitting_a_later_recording_takes_everything_back(world, monkeypatch):
    world.add("a")
    world.fresh()
    world.meetings.pop(0)
    world.add("b")
    world.add("c")
    world.set_meta("sync_fingerprint", "")
    before = world.rows()
    real = index_sync._build_passages_for_snapshot

    def split(snapshot):
        if snapshot["meeting_id"] == "c":
            raise RuntimeError("split failed")
        return real(snapshot)

    monkeypatch.setattr(index_sync, "_build_passages_for_snapshot", split)
    with pytest.raises(RuntimeError, match="split failed"):
        world.sync()
    assert world.rows() == before


def test_an_empty_library_builds_an_empty_index(world):
    assert world.fresh()["totalPassages"] == 0
    assert (world.meta("total_meetings"), world.meta("total_passages")) == ("0", "0")


def test_the_real_entry_points_agree_on_the_counts(tmp_path):
    recordings = tmp_path / "recordings"
    recordings.mkdir()
    (recordings / "meetings.json").write_text(json.dumps([_meeting(recordings, "a")]), encoding="utf-8")
    index = tmp_path / "search" / "index.sqlite"
    built = rebuild_history_index(recordings, index)
    synced = sync_history_index(recordings, index)
    assert [synced[key] for key in ("syncedMeetings", "removedMeetings", "totalMeetings", "totalPassages")] == [
        0, 0, built["totalMeetings"], built["totalPassages"],
    ]
