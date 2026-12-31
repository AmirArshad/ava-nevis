"""An old transcript that another program held when a new one replaced it goes with a later scan, and nothing else does."""

from __future__ import annotations

import copy
import json
import os
from pathlib import Path

import pytest

from backend.meeting_manager import MeetingManager

ATTEMPTS = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
TEXT = '# Interview\r\n\r\n**Speaker 1:** Größe ok.\r\n'


class _Library:
    def __init__(self, tmp_path, monkeypatch, *, stem='interview'):
        self.folder = tmp_path / 'recordings'
        self.manager = MeetingManager(str(self.folder))
        self.stem = stem
        audio = self.folder / f'{stem}.opus'
        audio.write_bytes(b'audio')
        self.old = self.folder / f'{stem}.md'
        self.old.write_bytes(TEXT.encode('utf-8'))
        self.manager._save_meetings([{
            'id': '1', 'title': 'One', 'date': '2026-01-01T10:00:00', 'audioPath': str(audio),
            'transcriptPath': str(self.old), 'transcriptionStatus': 'completed',
        }])
        self.held = set()
        unlink = Path.unlink

        def unlink_unless_held(path, *args, **kwargs):
            if path.name in self.held:
                raise PermissionError(32, 'The process cannot access the file because it is being used by another process')
            return unlink(path, *args, **kwargs)

        monkeypatch.setattr(Path, 'unlink', unlink_unless_held)

    def rows(self):
        return json.loads(self.manager.metadata_file.read_text(encoding='utf-8'))

    def write(self, rows):
        self.manager.metadata_file.write_text(json.dumps(rows), encoding='utf-8')

    def replace(self, attempt=ATTEMPTS[0], text='# New\n'):
        request = {'schemaVersion': 1, 'attemptId': attempt, 'engine': 'whisper', 'language': 'en',
                   'modelSize': 'small', 'artifactRevision': None}
        self.manager.stage_transcription_request('1', request)
        stamp = self.manager.get_meeting('1', with_replacement=True)['transcriptReplacement']['stamp']
        candidate = self.folder / f'{self.stem}.transcript-{attempt}.md'
        candidate.write_text(text, encoding='utf-8')
        saved = self.manager.commit_transcription_attempt(
            '1', attempt_id=attempt, candidate_path=str(candidate),
            result={**request, 'device': 'cpu', 'computeType': 'int8'},
            cancel_generation=0, delete_generation=0, replacement_stamp=stamp)
        assert saved['transcriptionStatus'] == 'completed'
        return candidate

    def scan(self):
        # As after a restart.
        MeetingManager(str(self.folder)).scan_and_sync_recordings()

    def texts(self):
        return sorted(path.name for path in self.folder.glob('*.md'))


@pytest.fixture
def library(tmp_path, monkeypatch):
    return _Library(tmp_path, monkeypatch)


def test_a_held_transcript_goes_with_the_first_scan_that_can_remove_it(library):
    plain = copy.deepcopy(library.rows())
    library.held = {library.old.name}
    new = library.replace()
    assert library.texts() == [library.old.name, new.name]
    library.scan()
    assert library.texts() == [library.old.name, new.name], 'it is still held'
    library.held = set()
    library.scan()
    assert library.texts() == [new.name]
    assert new.read_text(encoding='utf-8') == '# New\n'
    [row] = library.rows()
    assert row['transcriptPath'] == str(new)
    assert set(row) - set(plain[0]) <= {
        'transcriptionRequest', 'transcriptionResult', 'transcriptionError', 'transcriptionEngine', 'transcriptionModelId',
        'transcriptionDevice', 'transcriptionComputeType', 'language', 'model', 'duration', 'durationSeconds',
    }, 'nothing about it is left in the record'


def test_two_held_transcripts_both_go(library):
    library.held = {library.old.name, f'interview.transcript-{ATTEMPTS[0]}.md'}
    library.replace()
    newest = library.replace(ATTEMPTS[1], '# Newest\n')
    assert len(library.texts()) == 3
    library.held = set()
    library.scan()
    assert library.texts() == [newest.name]


def test_a_transcript_that_could_be_removed_leaves_the_record_as_before(library):
    library.replace()
    before = library.manager.metadata_file.read_bytes()
    library.scan()
    assert library.manager.metadata_file.read_bytes() == before
    assert 'replacedTranscripts' not in library.rows()[0]


@pytest.mark.parametrize('change', ['text', 'line ends', 'a link'])
def test_a_file_that_someone_changed_since_stays_for_good(library, change, tmp_path):
    library.held = {library.old.name}
    library.replace()
    library.held = set()
    if change == 'a link':
        library.old.unlink()
        target = tmp_path / 'elsewhere.md'
        target.write_bytes(TEXT.encode('utf-8'))
        try:
            os.symlink(target, library.old)
        except OSError:
            pytest.skip('no links here')
    else:
        library.old.write_bytes((TEXT + 'Mine.' if change == 'text' else TEXT.replace('\r\n', '\n')).encode('utf-8'))
    for _ in range(2):
        library.scan()
        assert os.path.lexists(library.old)
    assert 'replacedTranscripts' not in library.rows()[0]


@pytest.mark.parametrize('user', ['another recording', 'this recording', 'another folder', 'a summary'])
def test_a_file_that_a_recording_refers_to_is_never_removed(library, user):
    library.held = {library.old.name}
    library.replace()
    library.held = set()
    [row] = library.rows()
    other = {'id': '2', 'title': 'Two', 'date': '2026-01-02T10:00:00', 'audioPath': str(library.folder / 'two.opus'),
             'transcriptPath': str(library.folder / 'two.md'), 'transcriptionStatus': 'completed'}
    if user == 'another recording':
        other['transcriptPath'] = str(library.old)
    elif user == 'another folder':
        other['transcriptPath'] = str(library.folder.parent / 'moved' / library.old.name)
    elif user == 'a summary':
        other['ai'] = {'summary': {'status': 'completed', 'markdownPath': str(library.old)}}
    else:
        row['transcriptPath'] = str(library.old)
    library.write([other, row])
    library.scan()
    assert library.old.read_bytes() == TEXT.encode('utf-8')


def test_nothing_goes_while_the_list_is_damaged(library):
    library.held = {library.old.name}
    library.replace()
    library.held = set()
    library.write([*library.rows(), 'not a recording'])
    library.scan()
    assert library.old.exists()


@pytest.mark.parametrize('value', [
    'interview.md', {'name': 'interview.md'}, [None, 'interview.md', {}], [{'name': 'interview.md'}],
    [{'name': '../outside.md', 'sha256': 'HASH'}], [{'name': 'interview.opus', 'sha256': 'AUDIO'}],
])
def test_a_record_that_makes_no_sense_removes_nothing(library, value):
    from meetings.transcript_replacement import hash_bytes
    outside = library.folder.parent / 'outside.md'
    outside.write_bytes(TEXT.encode('utf-8'))
    library.replace()
    library.old.write_bytes(TEXT.encode('utf-8'))
    text = json.dumps(value).replace('HASH', hash_bytes(outside.read_bytes())).replace('AUDIO', hash_bytes(b'audio'))
    library.write([{**library.rows()[0], 'replacedTranscripts': json.loads(text)}])
    library.scan()
    assert outside.exists() and library.old.exists() and (library.folder / 'interview.opus').exists()


def test_the_new_transcript_counts_when_the_note_about_the_old_one_cannot_be_saved(library, monkeypatch):
    library.held = {library.old.name}
    save = MeetingManager._save_meetings_unlocked

    def refuse(manager, meetings):
        if any('replacedTranscripts' in row for row in meetings):
            raise OSError('disk full')
        return save(manager, meetings)

    monkeypatch.setattr(MeetingManager, '_save_meetings_unlocked', refuse)
    new = library.replace()
    assert library.rows()[0]['transcriptPath'] == str(new)
    assert library.old.exists()


def test_a_clean_up_that_cannot_be_saved_does_not_end_the_scan(library, monkeypatch, capsys):
    library.held.add(library.old.name)
    library.replace()
    library.held.clear()

    def full_disk(*_args, **_kwargs):
        raise OSError(28, 'No space left on device')

    with monkeypatch.context() as patch:
        patch.setattr(MeetingManager, '_save_meetings_unlocked', full_disk)
        library.scan()
    assert 'No space left on device' in capsys.readouterr().err
    library.scan()
    assert 'replacedTranscripts' not in library.rows()[0]


def test_a_repeated_row_keeps_the_text_it_names(library):
    library.held.add(library.old.name)
    library.replace()
    library.held.clear()
    row = library.rows()[0]
    library.write([row, {'id': row['id'], 'title': 'Repeated', 'transcriptPath': str(library.old)}])
    library.scan()
    library.scan()
    assert library.old.exists()


def test_a_text_that_an_added_file_would_take_stays(library):
    library.held.add(library.old.name)
    library.replace()
    library.held.clear()
    (library.folder / 'interview.opus').rename(library.folder / 'interview_1.opus')
    rows = library.rows()
    rows[0]['audioPath'] = str(library.folder / 'interview_1.opus')
    library.write(rows)
    (library.folder / 'interview.opus').write_bytes(b'other audio')
    library.scan()
    assert library.old.read_bytes() == TEXT.encode('utf-8')
    assert all('replacedTranscripts' not in row for row in library.rows())
