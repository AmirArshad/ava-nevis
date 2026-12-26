"""What a new transcript would remove from a recording, and the check that it removes only that.

``describe`` is the only place that makes the stamp. The app shows what it says, sends the stamp back
unchanged, and ``require_accepted`` makes it again under the library lock before anything is replaced.
Nothing here is stored.
"""

from __future__ import annotations

import hashlib
import json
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


def _hash_bytes(data: bytes) -> str:
    return f'sha256:{hashlib.sha256(data).hexdigest()}'


def _accessible(manager, raw_path: object, suffix: str, label: str) -> Optional[Path]:
    if not isinstance(raw_path, (str, Path)) or not str(raw_path):
        return None
    return manager._resolve_accessible_recordings_file(
        Path(str(raw_path)), allowed_suffixes=(suffix,), must_exist=True, label=label)


def _read_transcript(manager, meeting: Dict) -> Tuple[Optional[bytes], bool]:
    """The bytes of the saved transcript, None without one, and whether it could be read."""
    path = _accessible(manager, meeting.get('transcriptPath'), '.md', 'transcript')
    if path is None:
        return None, True
    for delay in (*_READ_RETRY_DELAYS, None):
        try:
            return path.read_bytes(), True
        except FileNotFoundError:
            return None, True
        except OSError:
            if delay is not None:
                time.sleep(delay)
    return None, False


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


def describe(manager, meeting: Dict) -> Dict:
    """What a new transcript would remove. ``stamp`` covers all of it: transcript file, text and names.

    Text counts as edited only when it matches none of the stored hashes, neither as it is nor with
    LF line ends. Without a stored hash that is not known: then it may be edited, and the user is asked.
    No hash is stored to make up for it. ``commit_transcription_attempt`` stores one for all text that the app
    writes, so text without one is older or came from elsewhere. A hash taken now would call an edit untouched.
    """
    ai = meeting.get('ai') if isinstance(meeting.get('ai'), dict) else {}
    diarization = ai.get('diarization') if isinstance(ai.get('diarization'), dict) else {}
    names = {key: name for key, name in normalize_speaker_names(diarization.get('speakerNames')).items() if name}
    data, readable = _read_transcript(manager, meeting)
    text_hash = '' if readable else 'unreadable'
    edited = may_be_edited = False
    if data is not None:
        lf_data = data.replace(b'\r\n', b'\n').replace(b'\r', b'\n')
        text_hash = _hash_bytes(lf_data)
        known = _stored_hashes(manager, meeting)
        if missing_transcript_kind(lf_data.decode('utf-8', errors='replace')) is None:
            edited = bool(known) and not known & {_hash_bytes(data), text_hash}
            may_be_edited = not known and bool(lf_data.strip())
    shown = [str(meeting.get('transcriptPath') or ''), text_hash, names, edited, may_be_edited]
    return {
        'speakerNameCount': len(names),
        'textEdited': edited,
        'textMayBeEdited': may_be_edited,
        'textReadable': readable,
        'stamp': _hash_bytes(json.dumps(shown, sort_keys=True).encode('utf-8')),
    }


def require_accepted(manager, meeting: Dict, stamp: Optional[str]) -> None:
    """Refuse to replace a transcript in another state than the accepted one.

    Without a stamp nobody was asked, so there must be nothing to lose. With a stamp only the same
    state passes, also when the new one seems to lose nothing.

    A job without a stamp is a first transcription, or one that start-up resumed after it looked. A note
    that another program holds at the end of it does not fail the job, unless a hash says there was a transcript.
    """
    current = describe(manager, meeting)
    if stamp:
        accepted = current['stamp'] == stamp
    else:
        accepted = (current['textReadable'] or not _stored_hashes(manager, meeting)) and not (
            current['speakerNameCount'] or current['textEdited'] or current['textMayBeEdited'])
    if not accepted:
        raise meeting_norm.TranscriptionMetadataError('TRANSCRIPT_CHANGED_DURING_ATTEMPT')
