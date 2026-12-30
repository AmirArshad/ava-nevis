"""What a new transcript would remove, and that a commit removes only what the user agreed to."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path

import pytest

from backend.meeting_manager import MeetingManager
from meetings.normalization import TranscriptionMetadataError, build_pending_transcript_placeholder
from no_waits import skip_waits

ATTEMPT = '11111111-1111-4111-8111-111111111111'
TEXT = '# Meeting Transcription\n\n**Speaker 1:** Größe ok 👍\n'
REQUEST = {'schemaVersion': 1, 'attemptId': ATTEMPT, 'engine': 'whisper', 'language': 'en',
           'modelSize': 'small', 'artifactRevision': None}


def _hash(data):
    return 'sha256:' + hashlib.sha256(data if isinstance(data, bytes) else data.encode('utf-8')).hexdigest()


def _library(tmp_path, *, text=TEXT, names=None, **fields):
    recordings = tmp_path / 'recordings'
    manager = MeetingManager(str(recordings))
    audio = recordings / 'meeting_1.opus'
    transcript = recordings / 'meeting_1.md'
    audio.write_bytes(b'audio')
    if text is not None:
        transcript.write_bytes(text if isinstance(text, bytes) else text.encode('utf-8'))
    row = {'id': '1', 'title': 'One', 'date': '2026-01-01T10:00:00', 'audioPath': str(audio),
           'transcriptPath': str(transcript), 'transcriptionStatus': 'completed', **fields}
    if names is not None:
        row['ai'] = {'diarization': {'status': 'completed', 'speakerNames': names}}
    manager._save_meetings([row])
    return manager, transcript


def _result(text):
    return {'transcriptionResult': {**REQUEST, 'device': 'cpu', 'computeType': 'int8', 'transcriptHash': _hash(text)}}


def _describe(manager):
    return manager.get_meeting('1', with_replacement=True)['transcriptReplacement']


def _commit(manager, **options):
    manager.stage_transcription_request('1', REQUEST)
    candidate = manager.recordings_dir / f'meeting_1.transcript-{ATTEMPT}.md'
    candidate.write_text('# New\n', encoding='utf-8')
    return manager.commit_transcription_attempt(
        '1', attempt_id=ATTEMPT, candidate_path=str(candidate),
        result={**REQUEST, 'device': 'cpu', 'computeType': 'int8'},
        cancel_generation=0, delete_generation=0, **options)


def _summary(described):
    return described['speakerNameCount'], described['textEdited'], described['textReadable']


def test_only_a_stored_hash_tells_that_a_transcript_is_untouched(tmp_path):
    described = _describe(_library(tmp_path / 'a', **_result(TEXT))[0])
    assert (_summary(described), described['textMayBeEdited']) == ((0, False, True), False)
    # Nothing to compare with is "not known": neither an edit nor untouched.
    described = _describe(_library(tmp_path / 'b', text='# Mine\n')[0])
    assert (_summary(described), described['textMayBeEdited']) == ((0, False, True), True)


@pytest.mark.parametrize('text', [build_pending_transcript_placeholder('meeting_1.opus'), ' \n', None],
                         ids=['the note', 'blank', 'no file'])
def test_a_first_transcription_is_never_asked_about(tmp_path, text):
    manager, _transcript = _library(tmp_path, text=text)
    assert _describe(manager)['textMayBeEdited'] is False
    assert _commit(manager)['transcriptionStatus'] == 'completed'


def test_a_note_that_someone_wrote_in_is_not_replaced_without_an_answer(tmp_path):
    note = build_pending_transcript_placeholder('meeting_1.opus') + 'Call Sara back.\n'
    manager, transcript = _library(tmp_path, text=note)
    with pytest.raises(TranscriptionMetadataError):
        _commit(manager)
    assert transcript.read_text(encoding='utf-8') == note


def test_a_note_that_is_locked_when_the_first_transcription_ends_refuses_to_replace(tmp_path, monkeypatch):
    manager, transcript = _library(tmp_path, text=build_pending_transcript_placeholder('meeting_1.opus'))
    read = Path.read_bytes
    skip_waits(monkeypatch)
    monkeypatch.setattr(Path, 'read_bytes', lambda path: (_ for _ in ()).throw(PermissionError('locked'))
                        if path.name == transcript.name else read(path))
    with pytest.raises(TranscriptionMetadataError) as refused:
        _commit(manager)
    assert refused.value.code == 'TRANSCRIPT_CHANGED_DURING_ATTEMPT'


@pytest.mark.parametrize('stored', ['transcriptionResult', 'captionsSourceTranscriptHash', 'captionsPath', 'sibling'])
def test_text_is_edited_only_when_it_matches_no_stored_hash(tmp_path, stored):
    recordings = tmp_path / 'recordings'
    fields = {}
    if stored == 'transcriptionResult':
        fields = _result(TEXT)
    elif stored == 'captionsSourceTranscriptHash':
        fields = {stored: _hash(TEXT)}
    elif stored == 'captionsPath':
        fields = {stored: str(recordings / 'meeting_1.transcript-x.captions.json')}
    manager, transcript = _library(tmp_path, **fields)
    if stored in ('captionsPath', 'sibling'):
        sidecar = Path(fields.get('captionsPath') or recordings / 'meeting_1.captions.json')
        # A timing file that cannot be used any more still says which text it was made for.
        sidecar.write_text(json.dumps({'sourceTranscriptHash': _hash(TEXT)}), encoding='utf-8')
    assert _describe(manager)['textEdited'] is False
    transcript.write_text(TEXT + 'A note.\n', encoding='utf-8')
    assert _describe(manager)['textEdited'] is True


def test_one_matching_hash_is_enough(tmp_path):
    manager, _transcript = _library(tmp_path, **_result('other text'), captionsSourceTranscriptHash=_hash(TEXT))
    assert _describe(manager)['textEdited'] is False


@pytest.mark.parametrize('stored_as', ['lf', 'crlf'])
def test_line_endings_are_never_an_edit(tmp_path, stored_as):
    windows = TEXT.replace('\n', '\r\n')
    manager, transcript = _library(tmp_path, text=windows, **_result(TEXT if stored_as == 'lf' else windows))
    first = _describe(manager)
    assert _summary(first) == (0, False, True)
    if stored_as == 'lf':
        transcript.write_bytes(TEXT.encode('utf-8'))
        assert _describe(manager)['stamp'] == first['stamp']


def test_the_note_that_waits_for_a_transcript_is_never_an_edit(tmp_path):
    note = build_pending_transcript_placeholder('meeting_1.opus')
    manager, _transcript = _library(tmp_path, text=note, **_result(TEXT))
    assert _describe(manager)['textEdited'] is False


def test_only_names_that_show_count(tmp_path):
    manager, _transcript = _library(tmp_path, names={'Speaker 1': 'Sara', 'Speaker 2': '  ', 'SPEAKER_03': 'Ömid', 'x': 'y'})
    assert _describe(manager)['speakerNameCount'] == 2


def test_the_stamp_follows_everything_the_question_names_and_nothing_else(tmp_path):
    manager, transcript = _library(tmp_path, names={'Speaker 1': 'Sara', 'Speaker 2': 'Omid'}, **_result(TEXT))
    first = _describe(manager)['stamp']
    assert first == _describe(MeetingManager(str(manager.recordings_dir)))['stamp']
    rows = manager._load_meetings_unlocked()
    names = rows[0]['ai']['diarization']['speakerNames']
    rows[0]['ai']['diarization']['speakerNames'] = dict(reversed(list(names.items())))
    manager._save_meetings(rows)
    manager.update_meeting('1', title='Renamed', tag='call')
    manager.stage_transcription_request('1', REQUEST)
    manager.fail_transcription_attempt('1', ATTEMPT, 'boom')
    os.utime(transcript, (1, 1))
    assert _describe(manager)['stamp'] == first

    seen = {first}
    manager.update_meeting('1', speaker_names={'Speaker 2': 'Omid R.'})
    seen.add(_describe(manager)['stamp'])
    manager.update_meeting('1', speaker_names={'Speaker 2': ''})
    seen.add(_describe(manager)['stamp'])
    transcript.write_text(TEXT + 'x', encoding='utf-8')
    seen.add(_describe(manager)['stamp'])
    other = transcript.with_name('meeting_1.transcript-other.md')
    other.write_bytes(transcript.read_bytes())
    rows = manager._load_meetings_unlocked()
    rows[0]['transcriptPath'] = str(other)
    manager._save_meetings(rows)
    seen.add(_describe(manager)['stamp'])
    assert len(seen) == 5


def test_a_meeting_is_read_as_before_when_nobody_asks(tmp_path):
    manager, _transcript = _library(tmp_path)
    assert 'transcriptReplacement' not in manager.get_meeting('1')
    assert 'transcriptReplacement' not in json.dumps(manager._load_meetings_unlocked())


@pytest.mark.parametrize('locked', [{1}, {2}, {1, 2}, {1, 2, 3, 4, 5, 6}])
def test_a_text_that_is_locked_for_a_moment_is_never_readable_and_empty(tmp_path, monkeypatch, locked):
    """Main takes a text that is readable and empty for "nothing to lose"."""
    manager, transcript = _library(tmp_path, text='# One\r\n\r\nWords.\r\n')
    reads = []

    def lock(read):
        def read_or_fail(path, *args, **kwargs):
            if path.name == transcript.name:
                reads.append(path)
                if len(reads) in locked:
                    raise PermissionError('locked')
            return read(path, *args, **kwargs)
        return read_or_fail

    skip_waits(monkeypatch)
    monkeypatch.setattr(Path, 'read_bytes', lock(Path.read_bytes))
    monkeypatch.setattr(Path, 'read_text', lock(Path.read_text))
    meeting = manager.get_meeting('1', with_replacement=True)
    readable = meeting['transcriptReplacement']['textReadable']
    assert readable == (len(locked) < 6)
    assert meeting['transcript'] == ('# One\n\nWords.\n' if readable else '')


def test_a_transcript_that_cannot_be_read_is_not_called_unedited(tmp_path, monkeypatch):
    manager, transcript = _library(tmp_path, **_result(TEXT))
    readable = _describe(manager)
    read = Path.read_bytes
    refusals = []

    def refuse(path, times):
        if path.name == transcript.name and len(refusals) < times:
            refusals.append(path)
            raise PermissionError('locked')
        return read(path)

    skip_waits(monkeypatch)
    monkeypatch.setattr(Path, 'read_bytes', lambda path: refuse(path, 1))
    assert _describe(manager) == readable, 'a lock that ends is waited for'
    refusals.clear()
    monkeypatch.setattr(Path, 'read_bytes', lambda path: refuse(path, 99))
    described = _describe(manager)
    assert _summary(described) == (0, False, False)
    assert described['stamp'] != readable['stamp']
    with pytest.raises(TranscriptionMetadataError):
        _commit(manager)


def test_a_commit_needs_no_answer_when_nothing_is_lost(tmp_path):
    manager, transcript = _library(tmp_path, **_result(TEXT))
    assert _commit(manager)['transcriptionStatus'] == 'completed'
    assert not transcript.exists()


def test_a_commit_replaces_what_the_answer_named(tmp_path):
    manager, transcript = _library(tmp_path, text='# Mine\n', names={'Speaker 1': 'Sara'}, **_result(TEXT))
    committed = _commit(manager, replacement_stamp=_describe(manager)['stamp'])
    assert committed['transcriptionStatus'] == 'completed'
    assert 'diarization' not in committed.get('ai', {})
    assert not transcript.exists()


CHANGES = {
    'no answer': lambda manager, transcript: None,
    'added': lambda manager, transcript: manager.update_meeting('1', speaker_names={'Speaker 2': 'Omid'}),
    'changed': lambda manager, transcript: manager.update_meeting('1', speaker_names={'Speaker 1': 'Sarah'}),
    'cleared': lambda manager, transcript: manager.update_meeting('1', speaker_names={'Speaker 1': ''}),
    'text': lambda manager, transcript: transcript.write_text('# Mine\n', encoding='utf-8'),
}


@pytest.mark.parametrize('change', CHANGES)
def test_a_change_after_the_answer_fails_the_commit_and_stays(tmp_path, change):
    manager, transcript = _library(tmp_path, names={'Speaker 1': 'Sara'}, **_result(TEXT))
    stamp = None if change == 'no answer' else _describe(manager)['stamp']
    CHANGES[change](manager, transcript)
    names = manager.get_meeting('1')['ai']['diarization']['speakerNames']
    text = transcript.read_bytes()
    with pytest.raises(TranscriptionMetadataError) as refused:
        _commit(manager, replacement_stamp=stamp)
    assert refused.value.code == 'TRANSCRIPT_CHANGED_DURING_ATTEMPT'
    manager.fail_transcription_attempt('1', ATTEMPT, 'changed')
    kept = manager.get_meeting('1')
    assert kept['transcriptionStatus'] == 'failed'
    assert kept['ai']['diarization']['speakerNames'] == names
    assert transcript.read_bytes() == text


def _edit(manager, transcript):
    transcript.write_text('# Mine, changed\n', encoding='utf-8')


def _clear_the_name_and_edit(manager, transcript):
    manager.update_meeting('1', speaker_names={'Speaker 1': ''})
    _edit(manager, transcript)


WITHOUT_A_STORED_HASH = {
    'text edited': (None, _edit),
    'name cleared and text edited': ({'Speaker 1': 'Sara'}, _clear_the_name_and_edit),
    'transcript unreadable': (None, None),
}


@pytest.mark.parametrize('change', WITHOUT_A_STORED_HASH)
def test_without_a_stored_hash_a_change_after_the_answer_fails_the_commit(tmp_path, monkeypatch, change):
    names, act = WITHOUT_A_STORED_HASH[change]
    manager, transcript = _library(tmp_path, text='# Mine\n', names=names)
    stamp = _describe(manager)['stamp']
    if act:
        act(manager, transcript)
    else:
        read = Path.read_bytes
        skip_waits(monkeypatch)
        monkeypatch.setattr(Path, 'read_bytes', lambda path: (_ for _ in ()).throw(PermissionError('locked'))
                            if path.name == transcript.name else read(path))
    kept = None if not act else transcript.read_bytes()
    with pytest.raises(TranscriptionMetadataError) as refused:
        _commit(manager, replacement_stamp=stamp)
    assert refused.value.code == 'TRANSCRIPT_CHANGED_DURING_ATTEMPT'
    monkeypatch.undo()
    assert transcript.read_bytes() == (kept or b'# Mine\n')


@pytest.mark.parametrize('change', ['added', 'text'])
def test_a_change_during_an_attempt_that_asked_nothing_fails_it_too(tmp_path, change):
    manager, transcript = _library(tmp_path, **_result(TEXT))
    CHANGES[change](manager, transcript)
    with pytest.raises(TranscriptionMetadataError):
        _commit(manager)
    assert transcript.is_file()


def test_the_library_file_gets_nothing_new(tmp_path):
    manager, _transcript = _library(tmp_path, names={'Speaker 1': 'Sara'}, **_result(TEXT))
    committed = _commit(manager, replacement_stamp=_describe(manager)['stamp'])
    assert 'eplacement' not in manager.metadata_file.read_text(encoding='utf-8')
    assert 'transcriptReplacement' not in committed


def _from_an_older_version(tmp_path):
    return _library(tmp_path)


def _listed_by_the_scan(tmp_path):
    recordings = tmp_path / 'recordings'
    manager = MeetingManager(str(recordings))
    (recordings / 'meeting_20260101_100000.opus').write_bytes(b'audio')
    transcript = recordings / 'meeting_20260101_100000.md'
    transcript.write_text(TEXT, encoding='utf-8')
    assert manager.scan_and_sync_recordings()['added'] == 1
    return manager, transcript


def _added_with_a_transcript(tmp_path):
    recordings = tmp_path / 'recordings'
    manager = MeetingManager(str(recordings))
    (recordings / 'recording.opus').write_bytes(b'audio')
    (recordings / 'recording.md').write_text(TEXT, encoding='utf-8')
    added = manager.add_meeting(str(recordings / 'recording.opus'), str(recordings / 'recording.md'), 5)
    return manager, Path(added['transcriptPath'])


NO_STORED_HASH = [_from_an_older_version, _listed_by_the_scan, _added_with_a_transcript]


def _retry(manager, meeting_id, **options):
    """A transcription as main runs it: it stages, writes the candidate and commits."""
    audio = Path(manager.get_meeting(meeting_id)['audioPath'])
    manager.stage_transcription_request(meeting_id, REQUEST)
    candidate = audio.with_name(f'{audio.stem}.transcript-{ATTEMPT}.md')
    candidate.write_text('# New\n', encoding='utf-8')
    return manager.commit_transcription_attempt(
        meeting_id, attempt_id=ATTEMPT, candidate_path=str(candidate),
        result={**REQUEST, 'device': 'cpu', 'computeType': 'int8'},
        cancel_generation=0, delete_generation=0, **options)


@pytest.mark.parametrize('edited', [True, False], ids=['edited', 'untouched'])
@pytest.mark.parametrize('listed', NO_STORED_HASH, ids=lambda make: make.__name__.strip('_'))
def test_a_transcript_without_a_stored_hash_is_replaced_only_after_an_answer(tmp_path, listed, edited):
    """The app cannot tell the two apart: it never saw what the text was, so it asks for both."""
    manager, transcript = listed(tmp_path)
    if edited:
        transcript.write_text(TEXT + 'My own note.\n', encoding='utf-8')
    text = transcript.read_bytes()
    meeting_id = manager.list_meetings()[0]['id']
    with pytest.raises(TranscriptionMetadataError) as refused:
        _retry(manager, meeting_id)
    assert refused.value.code == 'TRANSCRIPT_CHANGED_DURING_ATTEMPT'
    assert transcript.read_bytes() == text

    library = manager.metadata_file.read_bytes()
    described = manager.get_meeting(meeting_id, with_replacement=True)['transcriptReplacement']
    assert (described['textEdited'], described['textMayBeEdited']) == (False, True)
    assert manager.metadata_file.read_bytes() == library, 'a hash of text nobody can vouch for would call an edit untouched'
    assert _retry(manager, meeting_id, replacement_stamp=described['stamp'])['transcriptionStatus'] == 'completed'
    assert not transcript.exists()


def test_an_unreadable_unhashed_transcript_is_refused_without_a_stamp(tmp_path, monkeypatch):
    """Unreadable is never 'nothing to lose': an unhashed transcript locked on disk must refuse stamp=None."""
    manager, transcript = _library(tmp_path, text='# User edit\n')
    read = Path.read_bytes
    skip_waits(monkeypatch)
    monkeypatch.setattr(
        Path,
        'read_bytes',
        lambda path: (_ for _ in ()).throw(PermissionError('locked')) if path.name == transcript.name else read(path),
    )
    with pytest.raises(TranscriptionMetadataError) as refused:
        _commit(manager, replacement_stamp=None)
    assert refused.value.code == 'TRANSCRIPT_CHANGED_DURING_ATTEMPT'
    monkeypatch.undo()
    assert transcript.read_bytes() == b'# User edit\n'


def test_only_a_file_that_is_certainly_gone_counts_as_missing(tmp_path, monkeypatch):
    skip_waits(monkeypatch)
    manager, transcript = _library(tmp_path / 'gone', **_result(TEXT))
    assert (_describe(manager)['textMissing'], _describe(manager)['textReadable']) == (False, True)
    there = _describe(manager)['stamp']
    transcript.unlink()
    gone = _describe(manager)
    assert (gone['textMissing'], gone['textReadable'], gone['textEdited']) == (True, True, False)
    assert gone['stamp'] != there

    # Something else in its place, or a place that may be another drive, is no missing file.
    transcript.mkdir()
    assert (_describe(manager)['textMissing'], _describe(manager)['textReadable']) == (False, False)
    recordings = tmp_path / 'away' / 'recordings'
    away, _transcript = _library(tmp_path / 'away', **_result(TEXT))
    rows = away._load_meetings_unlocked()
    rows[0]['transcriptPath'] = str(recordings / 'drive' / 'meeting_1.md')
    away._save_meetings(rows)
    assert (_describe(away)['textMissing'], _describe(away)['textReadable']) == (False, False)


@pytest.mark.parametrize('refused', ['lstat', 'listdir'])
def test_a_folder_that_refuses_to_be_looked_at_has_no_missing_file(tmp_path, monkeypatch, refused):
    manager, transcript = _library(tmp_path, text=None, **_result(TEXT))
    refuse = lambda *_args, **_options: (_ for _ in ()).throw(PermissionError('no access'))  # noqa: E731
    if refused == 'listdir':
        monkeypatch.setattr(os, 'listdir', refuse)
    else:
        lstat = Path.lstat
        monkeypatch.setattr(Path, 'lstat', lambda path: refuse() if path.name == transcript.name else lstat(path))
    described = _describe(manager)
    monkeypatch.undo()
    assert (described['textMissing'], described['textReadable']) == (False, False)


def test_a_yes_to_a_missing_file_replaces_nothing_that_came_back(tmp_path):
    manager, transcript = _library(tmp_path, text=None, names={'Speaker 1': 'Sara'}, **_result(TEXT))
    accepted = _describe(manager)
    assert (accepted['textMissing'], accepted['speakerNameCount']) == (True, 1)
    transcript.write_text(TEXT, encoding='utf-8')
    with pytest.raises(TranscriptionMetadataError):
        _commit(manager, replacement_stamp=accepted['stamp'])
    assert transcript.read_text(encoding='utf-8') == TEXT

    transcript.unlink()
    committed = _commit(manager, replacement_stamp=_describe(manager)['stamp'])
    assert committed['transcriptionStatus'] == 'completed'
    assert Path(committed['transcriptPath']).read_text(encoding='utf-8') == '# New\n'
    assert committed['title'] == 'One'
