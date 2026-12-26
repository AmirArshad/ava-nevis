"""What a new transcript would remove, and that a commit removes only what the user agreed to."""

from __future__ import annotations

import hashlib
import json
import os
import time
from pathlib import Path

import pytest

from backend.meeting_manager import MeetingManager
from meetings.normalization import TranscriptionMetadataError, build_pending_transcript_placeholder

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


def test_an_untouched_transcript_and_one_without_a_stored_hash_lose_nothing(tmp_path):
    assert _summary(_describe(_library(tmp_path / 'a', **_result(TEXT))[0])) == (0, False, True)
    # Nothing to compare with is "not known", never an edit.
    assert _summary(_describe(_library(tmp_path / 'b', text='# Mine\n')[0])) == (0, False, True)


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

    monkeypatch.setattr(time, 'sleep', lambda _delay: None)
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
def test_without_a_stored_hash_the_stamp_alone_protects_a_change_during_the_attempt(tmp_path, monkeypatch, change):
    """Such text is never called edited, so "nothing would be lost" is not known for it. Main sends
    the stamp with every attempt, also when nobody had to be asked."""
    names, act = WITHOUT_A_STORED_HASH[change]
    manager, transcript = _library(tmp_path, text='# Mine\n', names=names)
    stamp = _describe(manager)['stamp']
    if act:
        act(manager, transcript)
    else:
        read = Path.read_bytes
        monkeypatch.setattr(time, 'sleep', lambda _delay: None)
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
