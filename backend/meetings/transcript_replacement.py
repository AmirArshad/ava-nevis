"""What a new transcript would remove from a recording, and the check that it removes only that.

``describe`` is the only place that makes the stamp. The app shows what it says, sends the stamp back
unchanged, and ``require_accepted`` makes it again under the library lock before anything is replaced.
Nothing here is stored.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import time
from pathlib import Path
from typing import Dict, Optional, Set, Tuple

from . import normalization as meeting_norm
from .scan_import import missing_transcript_kind
from .speaker_names import normalize_speaker_names

_HASH = re.compile(r'sha256:[a-f0-9]{64}')
# On Windows an editor, antivirus or an indexer can hold a file for a moment.
_READ_RETRY_DELAYS = (0.05, 0.1, 0.2, 0.4)


def hash_bytes(data: bytes) -> str:
    return f'sha256:{hashlib.sha256(data).hexdigest()}'


def _accessible(manager, raw_path: object, suffix: str, label: str) -> Optional[Path]:
    if not isinstance(raw_path, (str, Path)) or not str(raw_path):
        return None
    return manager._resolve_accessible_recordings_file(
        Path(str(raw_path)), allowed_suffixes=(suffix,), must_exist=True, label=label)


def _is_certainly_missing(manager, path: Path) -> bool:
    """Whether the recordings folder can be read and has no such file.

    An error of the disk, a refused access, a folder in the place of the file and a drive that is not there
    prove nothing. The app keeps transcripts in the recordings folder itself, so any other folder may be a drive.
    """
    try:
        if path.parent != manager.recordings_dir.resolve(strict=True):
            return False
        os.listdir(path.parent)
        path.lstat()
    except FileNotFoundError:
        return path.parent.is_dir()
    except OSError:
        return False
    return False


def read_transcript(manager, meeting: Dict) -> Tuple[Optional[bytes], str]:
    """The bytes of the saved transcript, or None, and ``there``, ``missing``, ``unreadable`` or ``none``.

    ``none`` is a recording without a path that the app may use. Main refuses its Retry.
    """
    raw_path = meeting.get('transcriptPath')
    if not isinstance(raw_path, str) or not raw_path:
        return None, 'none'
    path = manager._resolve_accessible_recordings_file(
        Path(raw_path), allowed_suffixes=('.md',), must_exist=False, label='transcript')
    if path is None:
        return None, 'none'
    for delay in (*_READ_RETRY_DELAYS, None):
        try:
            return path.read_bytes(), 'there'
        except FileNotFoundError:
            return None, 'missing' if _is_certainly_missing(manager, path) else 'unreadable'
        except OSError:
            if delay is not None:
                time.sleep(delay)
    return None, 'unreadable'


def _timing_file_hash(manager, meeting: Dict) -> object:
    raw_path = meeting.get('captionsPath')
    if not raw_path and isinstance(meeting.get('audioPath'), str) and meeting['audioPath']:
        raw_path = Path(meeting['audioPath']).with_suffix('.captions.json')
    path = _accessible(manager, raw_path, '.json', 'captions')
    if path is None:
        return None
    try:
        payload = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, UnicodeError, ValueError):
        return None
    return payload.get('sourceTranscriptHash') if isinstance(payload, dict) else None


def _stored_hashes(manager, meeting: Dict) -> Set[str]:
    result = meeting.get('transcriptionResult')
    candidates = (
        result.get('transcriptHash') if isinstance(result, dict) else None,
        meeting.get('captionsSourceTranscriptHash'),
        _timing_file_hash(manager, meeting),
    )
    cleaned = (value.strip().lower() for value in candidates if isinstance(value, str))
    return {value for value in cleaned if _HASH.fullmatch(value)}


def text_of(data: Optional[bytes]) -> str:
    """The text of what ``read_transcript`` gave, as ``read_text`` would return it."""
    return (data or b'').decode('utf-8', errors='replace').replace('\r\n', '\n').replace('\r', '\n')


def describe(manager, meeting: Dict, read: Optional[Tuple[Optional[bytes], str]] = None) -> Dict:
    """What a new transcript would remove. ``stamp`` covers all of it: transcript file, text and names.

    ``read`` is what ``read_transcript`` gave, for a caller that also hands out the text: both must come from one
    read, or a file that another program lets go in between would be readable and empty.

    Text counts as edited only when it matches none of the stored hashes, neither as it is nor with
    LF line ends. Without a stored hash that is not known: then it may be edited, and the user is asked.
    No hash is stored to make up for it. ``commit_transcription_attempt`` stores one for all text that the app
    writes, so text without one is older or came from elsewhere. A hash taken now would call an edit untouched.
    """
    ai = meeting.get('ai') if isinstance(meeting.get('ai'), dict) else {}
    diarization = ai.get('diarization') if isinstance(ai.get('diarization'), dict) else {}
    names = {key: name for key, name in normalize_speaker_names(diarization.get('speakerNames')).items() if name}
    data, state = read or read_transcript(manager, meeting)
    text_hash = state if state in ('missing', 'unreadable') else ''
    edited = may_be_edited = False
    if data is not None:
        lf_data = data.replace(b'\r\n', b'\n').replace(b'\r', b'\n')
        text_hash = hash_bytes(lf_data)
        known = _stored_hashes(manager, meeting)
        if missing_transcript_kind(lf_data.decode('utf-8', errors='replace')) is None:
            edited = bool(known) and not known & {hash_bytes(data), text_hash}
            may_be_edited = not known and bool(lf_data.strip())
    shown = [str(meeting.get('transcriptPath') or ''), text_hash, names, edited, may_be_edited]
    return {
        'speakerNameCount': len(names),
        'textEdited': edited,
        'textMayBeEdited': may_be_edited,
        'textReadable': state != 'unreadable',
        'textMissing': state == 'missing',
        'stamp': hash_bytes(json.dumps(shown, sort_keys=True).encode('utf-8')),
    }


def require_accepted(manager, meeting: Dict, stamp: Optional[str]) -> Dict:
    """Refuse to replace a transcript in another state than the accepted one.

    Without a stamp nobody was asked, so there must be nothing to lose. With a stamp only the same
    state passes, also when the new one seems to lose nothing.

    A transcript that cannot be read is never treated as having nothing to lose. One that is missing has
    nothing left to lose: only main, before a Retry, asks about it. Returns the state that was accepted, with
    ``fileHash``, the hash of the bytes that this answer is about.
    """
    read = read_transcript(manager, meeting)
    current = describe(manager, meeting, read)
    if stamp:
        accepted = current['stamp'] == stamp
    else:
        accepted = current['textReadable'] and not (
            current['speakerNameCount'] or current['textEdited'] or current['textMayBeEdited'])
    if not accepted:
        raise meeting_norm.TranscriptionMetadataError('TRANSCRIPT_CHANGED_DURING_ATTEMPT')
    return {**current, 'fileHash': None if read[0] is None else hash_bytes(read[0])}
