"""The file locks of the library and the captures, held by a second process."""

import contextlib
import json
import os
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from filelock import FileLock, Timeout

from backend.audio.capture_manifest import CaptureManifestCoordinator
from backend.audio.capture_recovery import list_interrupted_captures
from backend.meeting_manager import MeetingManager
from backend.meetings import recently_deleted, scan_import
from backend.search.history_index import HistoryIndexBusyError, rebuild_history_index

BACKEND = Path(__file__).resolve().parents[2] / 'backend'

HOLD_LOCK = '''
import sys
from filelock import FileLock
with FileLock(sys.argv[1]):
    print("held", flush=True)
    sys.stdin.read()
'''

RECORD = '''
import sys
from audio.capture_manifest import CaptureManifestCoordinator
capture = CaptureManifestCoordinator.create(sys.argv[1], started_at_ns=1, started_at_iso="2026-12-24T10:00:00.000Z")
print("held", flush=True)
sys.stdin.read()
'''


@contextlib.contextmanager
def other_process(script, path):
    """A second process that holds its lock until it is killed or the block ends."""
    process = subprocess.Popen(
        [sys.executable, '-c', script, str(path)], env={**os.environ, 'PYTHONPATH': str(BACKEND)},
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8',
    )
    try:
        assert process.stdout.readline().strip() == 'held', process.stderr.read()
        yield process
    finally:
        process.kill()
        process.communicate()


def files_in(folder):
    # Windows does not let another process read a lock file while it is held.
    return {
        path.relative_to(folder).as_posix(): path.read_bytes()
        for path in sorted(folder.rglob('*')) if path.is_file() and path.suffix != '.lock'
    }


def test_a_recording_in_another_process_is_left_alone_until_that_process_is_gone(tmp_path):
    with other_process(RECORD, tmp_path / 'recording_one.opus') as recorder:
        capture = tmp_path / 'recording_one.capture'
        (capture / 'mic.pcm.part').write_bytes(b'\0' * 4096)
        before = files_in(tmp_path)

        with pytest.raises(Timeout):
            CaptureManifestCoordinator.open_existing(capture, lock_timeout=0)
        assert list_interrupted_captures(tmp_path) == []
        assert scan_import._remove_capture_if(capture, lambda _path: True) is False
        assert files_in(tmp_path) == before

        # A crash or a forced quit ends the lock with the process, so the audio can be recovered.
        recorder.kill()
        recorder.wait()
        reopened = CaptureManifestCoordinator.open_existing(capture, lock_timeout=10)
        try:
            assert reopened.state == 'recording'
        finally:
            reopened.close()
        assert files_in(tmp_path) == before


def test_a_capture_folder_is_not_swept_while_another_process_creates_one(tmp_path):
    fresh = tmp_path / 'recording_new.capture'
    fresh.mkdir()
    with other_process(HOLD_LOCK, tmp_path / scan_import.CAPTURE_CREATION_LOCK):
        assert scan_import.cleanup_orphan_capture_sessions(tmp_path) == 0
        assert fresh.is_dir()
    assert scan_import.cleanup_orphan_capture_sessions(tmp_path) == 1
    assert not fresh.exists()


def test_a_recording_starts_when_the_creation_lock_stays_held(tmp_path, monkeypatch):
    monkeypatch.setattr('backend.audio.capture_manifest.CREATION_LOCK_WAIT_SECONDS', 0.1)
    with other_process(HOLD_LOCK, tmp_path / scan_import.CAPTURE_CREATION_LOCK):
        capture = CaptureManifestCoordinator.create(
            tmp_path / 'recording_two.opus', started_at_ns=1, started_at_iso='2026-12-24T10:00:00.000Z',
        )
        try:
            assert (capture.session_dir / 'manifest.json').is_file()
        finally:
            capture.close()


def test_the_library_file_does_not_change_while_another_process_holds_it(tmp_path):
    manager = MeetingManager(str(tmp_path))
    library = tmp_path / 'meetings.json'
    before = library.read_bytes()
    audio, transcript = tmp_path / 'one.opus', tmp_path / 'one.md'
    audio.write_bytes(b'audio')
    transcript.write_text('# One\n', encoding='utf-8')

    with other_process(HOLD_LOCK, manager.metadata_lock_file):
        manager._metadata_file_lock = FileLock(str(manager.metadata_lock_file), timeout=0.2)
        with pytest.raises(Timeout):
            manager.add_meeting(str(audio), str(transcript), 1.0, title='One')
        assert library.read_bytes() == before
        assert audio.read_bytes() == b'audio'

    manager._metadata_file_lock = FileLock(str(manager.metadata_lock_file), timeout=10)
    added = manager.add_meeting(str(audio), str(transcript), 1.0, title='One')
    assert [row['id'] for row in json.loads(library.read_text(encoding='utf-8'))] == [added['id']]


@pytest.mark.parametrize('change', ['delete', 'restore', 'permanent delete', 'removal by age', 'AI save'])
def test_no_change_of_recordings_runs_while_another_process_holds_the_library(tmp_path, change):
    recordings, kept = tmp_path / 'recordings', tmp_path / 'recently-deleted'
    manager = MeetingManager(str(recordings))
    ids = []
    for name in ('one', 'two'):
        (recordings / f'{name}.opus').write_bytes(name.encode())
        (recordings / f'{name}.md').write_text(f'# {name}\n', encoding='utf-8')
        added = manager.add_meeting(str(recordings / f'{name}.opus'), str(recordings / f'{name}.md'), 1.0, title=name)
        ids.append(added['id'])
    # After these looks the next one removes the first recording.
    day = datetime(2026, 1, 1, tzinfo=timezone.utc)
    token = recently_deleted.move_recording_to_recently_deleted(manager, kept, ids[0], clock=lambda: day)['token']
    for days in (6, 12, 18, 24, 30):
        look = recently_deleted.purge_due_entries(manager, kept, clock=lambda at=day + timedelta(days=days): at)
        assert look['purged'] == []
    later = day + timedelta(days=31, hours=1)
    run = {
        'delete': lambda: manager.delete_recording(ids[1]),
        'restore': lambda: manager.restore_recently_deleted(token),
        'permanent delete': lambda: manager.delete_recently_deleted([token]),
        'removal by age': lambda: recently_deleted.purge_due_entries(manager, kept, clock=lambda: later),
        'AI save': lambda: manager.update_meeting_ai(ids[1], summary={'status': 'completed'}),
    }[change]
    before = files_in(tmp_path)
    with other_process(HOLD_LOCK, manager.metadata_lock_file):
        manager._metadata_file_lock = FileLock(str(manager.metadata_lock_file), timeout=0.2)
        with pytest.raises(Timeout):
            run()
        assert files_in(tmp_path) == before
    manager._metadata_file_lock = FileLock(str(manager.metadata_lock_file), timeout=10)
    run()
    assert files_in(tmp_path) != before, 'without the other process it does its work'


def test_one_process_at_a_time_scans_the_library_and_builds_the_index(tmp_path, monkeypatch):
    recordings = tmp_path / 'recordings'
    manager = MeetingManager(str(recordings))
    index = tmp_path / 'search' / 'history-index.sqlite'
    rebuild_history_index(recordings, index)
    before = index.read_bytes()

    with other_process(HOLD_LOCK, manager.scan_recovery_lock_file):
        manager._scan_recovery_file_lock = FileLock(str(manager.scan_recovery_lock_file), timeout=0.2)
        with pytest.raises(Timeout):
            manager.scan_and_sync_recordings()

    with other_process(HOLD_LOCK, index.parent / f'{index.name}.rebuild.lock'):
        with monkeypatch.context() as patch:
            acquire = FileLock.acquire
            patch.setattr(FileLock, 'acquire', lambda self, *_args, **_kwargs: acquire(self, timeout=0.2))
            with pytest.raises(HistoryIndexBusyError):
                rebuild_history_index(recordings, index)
        assert index.read_bytes() == before
    rebuild_history_index(recordings, index)
