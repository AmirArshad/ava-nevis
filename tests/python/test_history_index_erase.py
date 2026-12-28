"""What a deleted or replaced transcript leaves in the files of the History index: nothing.

The tests read the bytes of every file in the folder. SQLite and FTS5 only mark the space of deleted text as
free by default, so each connection starts here with ``secure_delete`` off, whatever this computer's SQLite does.
"""

from __future__ import annotations

import errno
import json
import os
import random
import shutil
import sqlite3
import subprocess
import sys
from collections import namedtuple
from contextlib import closing
from pathlib import Path

import pytest

from backend.search import history_index, index_sync
from backend.search.history_index import rebuild_history_index, search_history_index, sync_history_index

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture(autouse=True)
def sqlite_leaves_deleted_text(monkeypatch):
    connect = sqlite3.connect

    def connect_without_clearing(*args, **kwargs):
        conn = connect(*args, **kwargs)
        conn.execute("PRAGMA secure_delete = OFF")
        return conn

    monkeypatch.setattr(sqlite3, "connect", connect_without_clearing)


class _Library:
    def __init__(self, folder: Path) -> None:
        self.recordings = folder / "recordings"
        self.recordings.mkdir()
        self.index = folder / "search" / "history-index.sqlite"
        self.said: dict[str, str] = {}

    def save(self, **said: str) -> None:
        """Each recording says its sentence 50 times. One without a sentence is gone."""
        for name, sentence in said.items():
            path = self.recordings / f"{name}.md"
            if sentence:
                self.said[name] = sentence
                path.write_text("\n".join(f"**[{k:02d}:00 - {k:02d}:30]**\n{sentence} in minute {k}.\n" for k in range(50)), encoding="utf-8")
            else:
                del self.said[name]
                path.unlink()
        (self.recordings / "meetings.json").write_text(json.dumps([
            {"id": name, "title": name, "date": "2026-11-14T10:00:00", "durationSeconds": 60, "language": "en",
             "transcriptPath": str(self.recordings / f"{name}.md"), "transcriptionStatus": "completed"}
            for name in self.said
        ]), encoding="utf-8")

    def sync(self) -> dict:
        return sync_history_index(self.recordings, self.index)

    def finds(self, word: str) -> bool:
        return bool(search_history_index(self.recordings, self.index, query=word, sync=False)["meetings"])

    def on_disk(self, text: str) -> int:
        return sum(path.read_bytes().lower().count(text.encode()) for path in self.index.parent.iterdir() if path.is_file())

    def v0_5_4(self, *statements: str, seen: bool = True) -> None:
        """What v0.5.4 leaves: no secure delete, and a new time of the last sync, but not our mark."""
        with closing(sqlite3.connect(self.index)) as conn, conn:
            for statement in statements:
                conn.execute(statement)
            conn.execute("UPDATE index_meta SET value = '2026-11-15T10:00:00Z' WHERE key = 'last_synced_at'")
            if not seen:
                conn.execute("DELETE FROM index_meta WHERE key = 'erased_as_of'")

    def is_sound(self) -> bool:
        with closing(sqlite3.connect(self.index)) as conn:
            conn.execute("INSERT INTO passages_fts(passages_fts, rank) VALUES('integrity-check', 1)")
            return conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"


@pytest.fixture
def library(tmp_path):
    made = _Library(tmp_path)
    made.save(kept="The ordinary heron sentence", deleted="The rare zebrafinch sentence", replaced="The first kingfisher sentence")
    return made


GONE = "DELETE FROM passages WHERE meeting_id = 'deleted'"
GONE_TOO = "DELETE FROM indexed_meetings WHERE meeting_id = 'deleted'"
FTS_AS_IN_V0_5_4 = "INSERT INTO passages_fts(passages_fts, rank) VALUES('secure-delete', 0)"


def _make_old_index(library: _Library) -> None:
    """An index of v0.5.4 that has lost a recording, with its words still in the file."""
    library.sync()
    library.v0_5_4(FTS_AS_IN_V0_5_4, GONE, GONE_TOO, seen=False)
    library.save(deleted="")
    assert library.on_disk("zebrafinch") and library.on_disk("rare zebrafinch sentence")


def test_no_word_of_a_deleted_or_replaced_transcript_stays(library):
    library.sync()
    assert library.on_disk("zebrafinch") and library.on_disk("kingfisher")

    library.save(deleted="", replaced="The second magpie sentence")
    assert library.sync()["rebuilt"] is False
    for text in ("zebrafinch", "rare zebrafinch sentence", "kingfisher", "first kingfisher sentence"):
        assert library.on_disk(text) == 0, text
    assert library.finds("heron") and library.finds("magpie") and not library.finds("zebrafinch")
    assert library.is_sound()


def test_no_word_stays_in_a_library_that_grew_recording_by_recording(library):
    """The word lists of FTS5 then have several parts, and a plain delete only adds a note to them."""
    rng = random.Random(7)
    words = {f"talk{n}": ["".join(rng.choices("bdklmnrstv", k=7)) + "aeiou"[n % 5] for _ in range(200)] for n in range(10)}
    for name, own in words.items():
        library.save(**{name: " ".join(own)})
        library.sync()
    for name in ("talk3", "talk8", "talk0"):
        library.save(**{name: ""})
        assert library.sync()["rebuilt"] is False
        assert [word for word in words[name] if library.on_disk(word)] == []
    assert library.finds(words["talk5"][0])
    assert library.is_sound()


def test_an_index_of_an_older_version_is_built_again_once(library):
    _make_old_index(library)
    assert library.finds("heron")
    assert library.on_disk("zebrafinch"), "a search without a sync must not wait for a build"

    assert library.sync()["rebuilt"] is True
    assert library.on_disk("zebrafinch") == 0
    assert library.finds("heron") and library.finds("kingfisher")
    assert library.sync()["rebuilt"] is False
    library.save(added="The late plover sentence")
    assert library.sync()["rebuilt"] is False
    assert library.sync()["rebuilt"] is False


def test_what_v0_5_4_deleted_in_between_is_erased_too(library):
    library.sync()
    library.v0_5_4(GONE, GONE_TOO)
    library.save(deleted="")
    assert library.on_disk("rare zebrafinch sentence")

    with pytest.MonkeyPatch.context() as patch:
        _write_error(patch)
        library.save(added="The late plover sentence")
        assert library.sync()["rebuilt"] is False, "a sync that could not erase must not say that it did"
    assert library.sync()["rebuilt"] is True
    assert library.on_disk("zebrafinch") == 0
    assert library.sync()["rebuilt"] is False


def _full_disk(monkeypatch):
    usage = namedtuple("usage", "total used free")
    monkeypatch.setattr(shutil, "disk_usage", lambda _path: usage(10**9, 10**9, 1000))


def _write_error(monkeypatch):
    def fail(_path):
        raise OSError(errno.ENOSPC, "No space left on device")
    monkeypatch.setattr(history_index, "_fsync_file", fail)


def _held_file(monkeypatch):
    def fail(_src, _dst):
        raise history_index.HistoryIndexBusyError("another program has the index file open")
    monkeypatch.setattr(history_index, "_replace_sqlite_with_retry", fail)


@pytest.mark.parametrize("trouble", [_full_disk, _write_error, _held_file])
def test_search_goes_on_with_the_old_index_when_the_build_fails(library, trouble):
    _make_old_index(library)
    library.save(added="The late plover sentence")
    recordings = {path.name: path.read_bytes() for path in library.recordings.iterdir()}
    with pytest.MonkeyPatch.context() as patch:
        trouble(patch)
        assert library.sync()["rebuilt"] is False
        assert library.finds("heron") and library.finds("plover")
        assert not list(library.index.parent.glob(".*.tmp*"))

    assert library.sync()["rebuilt"] is True, "the failed build is made up for"
    assert library.on_disk("zebrafinch") == 0
    assert library.finds("plover")
    assert {path.name: path.read_bytes() for path in library.recordings.iterdir()} == recordings


def test_an_open_reader_puts_the_build_off(library):
    _make_old_index(library)
    library.save(added="The late plover sentence")
    with closing(sqlite3.connect(library.index)) as reader:
        reader.execute("BEGIN")
        reader.execute("SELECT * FROM index_meta").fetchall()
        assert library.sync()["rebuilt"] is False
        assert library.finds("plover")
    assert library.sync()["rebuilt"] is True
    assert library.on_disk("zebrafinch") == 0


def test_a_build_that_was_killed_is_made_again_and_leaves_nothing(library):
    _make_old_index(library)
    killed = subprocess.run([sys.executable, "-c", (
        "import os, sys\nfrom pathlib import Path\nfrom backend.search import history_index as h\n"
        "h._fsync_file = lambda path: os._exit(9)\nh.sync_history_index(Path(sys.argv[1]), Path(sys.argv[2]))\n"
    ), str(library.recordings), str(library.index)], cwd=ROOT, env={**os.environ, "PYTHONPATH": str(ROOT / "backend")})
    assert killed.returncode == 9
    assert list(library.index.parent.glob(".*.tmp"))
    assert library.finds("heron")

    assert library.sync()["rebuilt"] is True
    assert not list(library.index.parent.glob(".*.tmp*"))
    assert library.on_disk("zebrafinch") == 0


def test_a_sync_removes_the_text_of_a_stopped_build_but_not_of_a_running_one(library):
    from filelock import FileLock

    library.sync()
    left = library.index.parent / f".{library.index.name}.rebuild.ab12.sqlite.tmp"
    left.write_text("rare zebrafinch sentence", encoding="utf-8")
    with FileLock(f"{library.index}.rebuild.lock"):
        assert library.sync()["rebuilt"] is False
        assert left.exists()
    assert library.sync()["rebuilt"] is False
    assert not left.exists()


@pytest.mark.parametrize("through_search", [False, True])
def test_a_transcript_that_could_not_be_read_during_the_build_is_reported_and_found_next_time(library, monkeypatch, through_search):
    library.save(one="A plain sentence", two="The walrus sleeps")
    library.sync()
    library.v0_5_4()
    read = index_sync._read_utf8_and_hash
    held = [library.recordings / "two.md"]

    def read_unless_held(path, *args):
        if Path(path) in held:
            held.clear()
            return "", ""
        return read(path, *args)

    monkeypatch.setattr(index_sync, "_read_utf8_and_hash", read_unless_held)

    def sync_once() -> dict:
        return search_history_index(library.recordings, library.index, query="walrus") if through_search else library.sync()

    assert sync_once()["unreadMeetings"] == 1
    assert not library.finds("walrus")
    assert sync_once()["unreadMeetings"] == 0
    assert library.finds("walrus")


def test_a_punctuation_search_reports_an_unread_transcript_and_keeps_readonly_paths_readonly(library, monkeypatch):
    library.save(one="A plain sentence", two="The walrus sleeps")
    library.sync()
    library.v0_5_4()
    read = index_sync._read_utf8_and_hash
    held = [library.recordings / "two.md"]

    def read_unless_held(path, *args):
        if Path(path) in held:
            held.clear()
            return "", ""
        return read(path, *args)

    monkeypatch.setattr(index_sync, "_read_utf8_and_hash", read_unless_held)

    def fail_sync(*_args, **_kwargs):
        raise AssertionError("read-only punctuation search must not sync")

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr("backend.search.history_index.sync_history_index", fail_sync)
        readonly = search_history_index(library.recordings, library.index, query="...", sync=False)
        assert readonly["matchedMeetingCount"] == 0
        assert "unreadMeetings" not in readonly
        with closing(sqlite3.connect(library.index)) as conn:
            with_conn = search_history_index(library.recordings, library.index, query="...", conn=conn)
        assert with_conn["matchedMeetingCount"] == 0
        assert "unreadMeetings" not in with_conn

    first = search_history_index(library.recordings, library.index, query="...")
    assert first["matchedMeetingCount"] == 0
    assert first["unreadMeetings"] == 1
    assert not library.finds("walrus")

    second = search_history_index(library.recordings, library.index, query="walrus")
    assert second["unreadMeetings"] == 0
    assert second["matchedMeetingCount"] == 1
    assert library.finds("walrus")


def test_a_rebuild_on_request_is_not_made_twice(library):
    rebuild_history_index(library.recordings, library.index)
    assert library.sync()["rebuilt"] is False


def test_many_deleted_recordings_are_erased_by_a_new_build(library, monkeypatch):
    """Erasing them one by one takes longer than a build. A few are still erased in place."""
    monkeypatch.setattr(index_sync, "_FEW_PASSAGES", 60)
    library.sync()
    library.save(deleted="")
    assert library.sync()["rebuilt"] is False
    library.save(deleted="The rare zebrafinch sentence")
    library.sync()
    library.save(deleted="", replaced="")
    with pytest.MonkeyPatch.context() as patch:
        _write_error(patch)
        assert library.sync()["removedMeetings"] == 2, "it works without the build as well"
        assert library.on_disk("zebrafinch") == 0
    library.save(deleted="The rare zebrafinch sentence", replaced="The first kingfisher sentence")
    library.sync()
    library.save(deleted="", replaced="")
    assert library.sync()["rebuilt"] is True
    assert library.on_disk("zebrafinch") == 0 and library.on_disk("kingfisher") == 0
    assert library.finds("heron")
