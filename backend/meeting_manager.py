"""
Meeting Manager - Handles meeting history and metadata.

Stores meeting records in a JSON database and provides
operations for listing, retrieving, and deleting meetings.
"""

import json
# Kept as module attributes so characterization tests can monkeypatch
# ``meeting_manager.os.replace`` / ``meeting_manager.time.sleep``.
import os  # noqa: F401
import time  # noqa: F401
from contextlib import contextmanager
from pathlib import Path
from datetime import datetime
from typing import Dict, List, Optional, Set
import sys
import shutil
import threading

from filelock import FileLock

from meetings import cli as meeting_cli
from meetings import leftovers as meeting_leftovers
from meetings import normalization as meeting_norm
from meetings import paths as meeting_paths
from meetings import recently_deleted as meeting_recently_deleted
from meetings import replaced_transcripts as meeting_replaced
from meetings import scan_import as meeting_scan
from meetings import scan_sync as meeting_scan_sync
from meetings import store as meeting_store
from meetings import transcript_replacement as meeting_replacement
from meetings.speaker_names import normalize_speaker_names
from transcription import captions as transcript_captions


_UNSET = object()


def _nonnegative_generation(value: object) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise meeting_norm.TranscriptionMetadataError('INVALID_TRANSCRIPTION_REQUEST')
    if number < 0 or number > 1_000_000_000:
        raise meeting_norm.TranscriptionMetadataError('INVALID_TRANSCRIPTION_REQUEST')
    return number


def _is_same_path(first: object, second: object) -> bool:
    """Whether both name one place, also when one goes through a link and the other names what is behind it."""
    if not first or not second:
        return False
    try:
        return Path(str(first)).resolve(strict=False) == Path(str(second)).resolve(strict=False)
    except (OSError, ValueError, RuntimeError):
        return False


class MeetingManager:
    """
    Manages meeting history with persistent JSON storage.

    Stores metadata about recorded meetings including:
    - Audio file paths
    - Transcript file paths
    - Recording details (date, duration, language, model)
    """

    def __init__(self, recordings_dir: str = "recordings"):
        """Initialize the meeting manager."""
        self.recordings_dir = Path(recordings_dir)
        self.recordings_dir.mkdir(parents=True, exist_ok=True)

        # Beside the recordings, so that no scan, export or search meets a deleted one.
        self.recently_deleted_dir = meeting_recently_deleted.folder_beside(self.recordings_dir)
        self.metadata_file = self.recordings_dir / "meetings.json"
        self.metadata_lock_file = self.recordings_dir / "meetings.json.lock"
        self._metadata_thread_lock = threading.RLock()
        self._metadata_file_lock = FileLock(str(self.metadata_lock_file), timeout=10)
        self.scan_recovery_lock_file = self.recordings_dir / "scan_recovery.lock"
        self._scan_recovery_thread_lock = threading.RLock()
        self._scan_recovery_file_lock = FileLock(str(self.scan_recovery_lock_file), timeout=120)
        # The bytes of a damaged library file until it is safe to overwrite that file.
        self._unsecured_damage: Optional[bytes] = None

        # Another process can initialize and write History while we wait for the lock.
        if not self.metadata_file.exists():
            with self._metadata_guard():
                if not self.metadata_file.exists():
                    self._save_meetings_unlocked([])

    @contextmanager
    def _metadata_guard(self):
        """Serialize metadata operations across threads and processes."""
        with meeting_store.metadata_guard(self):
            yield

    @contextmanager
    def _scan_recovery_guard(self):
        """Serialize slow scan/temp recovery without holding meetings.json.lock."""
        with meeting_scan.scan_recovery_guard(self):
            yield

    def _load_meetings_unlocked(self) -> List[Dict]:
        """Load meetings without acquiring the metadata guard."""
        return meeting_store.load_meetings_unlocked(self)

    def _backup_corrupt_metadata(self, raw_bytes: bytes) -> Path:
        """Keep the exact bytes of a damaged metadata file. Raises when that fails."""
        return meeting_store.backup_corrupt_metadata(self, raw_bytes)

    def _record_leftovers_in_doubt(self, *, library_missing: bool = False) -> None:
        """Remember what a damaged or missing library can no longer account for. Raises when that fails."""
        meeting_leftovers.record_doubt(self, library_missing=library_missing)

    def _settle_interrupted_deletes_unlocked(self) -> None:
        """Put back or remove the files of a delete that was cut off."""
        meeting_leftovers.settle_interrupted_deletes(self)

    def _save_meetings_unlocked(self, meetings: List[Dict]):
        """Atomically save meetings without acquiring the metadata guard."""
        meeting_store.save_meetings_unlocked(self, meetings)

    def _list_meetings_locked(self) -> List[Dict]:
        """Load and deduplicate meetings while already holding the metadata guard."""
        return meeting_store.list_meetings_locked(self)

    @staticmethod
    def _read_text_file(file_path: Optional[Path], label: str) -> str:
        return meeting_norm.read_text_file(file_path, label)

    @staticmethod
    def _read_transcript_text(transcript_path: Optional[Path]) -> str:
        return meeting_norm.read_transcript_text(transcript_path)

    @staticmethod
    def _hash_text(text: str) -> str:
        return meeting_norm.hash_text(text)

    @staticmethod
    def _normalize_transcription_status(value: object, default: str = "completed") -> str:
        return meeting_norm.normalize_transcription_status(value, default=default)

    @staticmethod
    def _normalize_transcription_error(value: object) -> Optional[str]:
        return meeting_norm.normalize_transcription_error(value)

    @staticmethod
    def _build_pending_transcript_placeholder(audio_file_name: str) -> str:
        return meeting_norm.build_pending_transcript_placeholder(audio_file_name)

    @staticmethod
    def _select_scannable_audio_files(recordings_dir: Path) -> List[Path]:
        return meeting_scan.select_scannable_audio_files(recordings_dir)

    @staticmethod
    def _strip_inline_transcript(meeting: Dict) -> Dict:
        return meeting_norm.strip_inline_transcript(meeting)

    def _is_recordings_path(self, file_path: Path) -> bool:
        return meeting_paths.is_recordings_path(self, file_path)

    def _resolve_accessible_recordings_file(
        self,
        file_path: Path,
        *,
        allowed_suffixes: Optional[tuple[str, ...]] = None,
        must_exist: bool = True,
        label: str = 'file',
    ) -> Optional[Path]:
        return meeting_paths.resolve_accessible_recordings_file(
            self,
            file_path,
            allowed_suffixes=allowed_suffixes,
            must_exist=must_exist,
            label=label,
        )

    def _normalize_sidecar_path(self, value: object, allowed_suffixes: tuple[str, ...]) -> Optional[str]:
        return meeting_paths.normalize_sidecar_path(self, value, allowed_suffixes)

    def _normalize_ai_feature_metadata(self, feature: str, metadata: Dict) -> Dict:
        return meeting_paths.normalize_ai_feature_metadata(self, feature, metadata)

    def _iter_ai_file_references(self, meeting: Dict) -> List[tuple[str, Path]]:
        return meeting_paths.iter_ai_file_references(self, meeting)

    def _meeting_file_references(self, meeting: Dict) -> List[tuple[str, Path]]:
        return meeting_paths.meeting_file_references(self, meeting)

    def _wait_for_file(self, file_path: Path, attempts: int = 5, delay_seconds: float = 0.1) -> bool:
        return meeting_store.wait_for_file(file_path, attempts=attempts, delay_seconds=delay_seconds)

    def _sync_recordings_dir(self):
        meeting_store.sync_directory(os, self.recordings_dir)

    def _reconcile_import_transactions_unlocked(self):
        """Roll back interrupted imports before a scan can see their final files.

        A marker is created before either copy. Metadata is the commit point;
        after it, the final files belong to the meeting and must be retained.
        """
        import re
        markers = list(self.recordings_dir.glob('.meeting-import-*'))
        if not markers:
            return
        # An unreadable database cannot distinguish a committed import from an
        # interrupted copy. Preserve both files and markers until it is repaired.
        library = meeting_store.read_library(self)
        meetings = library.parsed
        if not library.readable or not isinstance(meetings, list) or any(
            not isinstance(meeting, dict)
            or not isinstance(meeting.get('audioPath'), str)
            or not meeting['audioPath']
            for meeting in meetings
        ):
            print('Warning: Unfinished audio imports are kept: the meeting metadata is damaged', file=sys.stderr)
            return
        # Read every raw record before deduplication, which may otherwise discard
        # a record that still owns an import's audio.
        references = meeting_leftovers.references_by_name(meetings)
        root = self.recordings_dir.resolve(strict=False)
        doubt = meeting_leftovers.names_in_doubt(self)
        for marker in markers:
            match = re.fullmatch(r'\.meeting-import-(\d{8}_\d{6}(?:_\d+)?)', marker.name)
            if not match or marker.is_symlink() or not marker.is_dir():
                continue
            stem = f'meeting_{match.group(1)}'
            audio = self.recordings_dir / f'{stem}.opus'
            transcript = self.recordings_dir / f'{stem}.md'
            # A library that was moved still names its files in the old place.
            if not any(meeting_leftovers.is_used(references, root, path) for path in (audio, transcript)):
                if doubt is None or marker.name in doubt:
                    continue  # The library may have lost this import. The scan lists its audio again.
                for path in (audio, transcript):
                    path.unlink(missing_ok=True)
            marker.rmdir()

    def add_meeting(
        self,
        audio_path: str,
        transcript_path: str,
        duration: float,
        language: str = "en",
        model: str = "base",
        title: Optional[str] = None,
        tag: Optional[str] = None,
        transcription_status: str = "completed",
        transcription_error: Optional[str] = None,
        transcription_device: Optional[str] = None,
        transcription_compute_type: Optional[str] = None,
        transcription_request: Optional[Dict] = None,
        duration_measured: bool = False,
    ) -> Dict:
        """
        Add a new meeting to the history.

        Callers must pass audio and transcript paths that already live under
        ``recordings_dir``. The Electron renderer writes the transcript file
        before invoking ``add-meeting``; a short transcript wait covers races
        with antivirus or slow filesystem sync.

        Args:
            audio_path: Path to audio file (.opus)
            transcript_path: Path to transcript file (.md)
            duration: Duration in seconds
            language: Language code
            model: Transcription model used
            title: Optional custom title
            duration_measured: The app measured the duration in the finished sound

        Returns:
            Meeting object with metadata
        """
        normalized_tag = meeting_norm.normalize_recording_tag(tag, strict=True)
        normalized_request = None
        if transcription_request is not None:
            normalized_request = meeting_norm.normalize_transcription_request(
                transcription_request,
                require_explicit=True,
            )

        now = datetime.now()
        base_id = now.strftime("%Y%m%d_%H%M%S")

        source_audio = Path(audio_path)
        source_transcript = Path(transcript_path)

        if source_audio.is_symlink() or source_transcript.is_symlink():
            raise ValueError('Symlinks are not allowed for meeting source files')

        source_audio = source_audio.resolve(strict=False)
        source_transcript = source_transcript.resolve(strict=False)

        is_import = (source_audio.parent == source_transcript.parent
                     and source_audio.parent.parent == self.recordings_dir.resolve(strict=False)
                     and source_audio.parent.name.startswith('.audio-import-')
                     and source_audio.name == 'audio.opus')

        if not self._is_recordings_path(source_audio):
            raise ValueError('Audio path must stay inside the recordings directory')
        if not self._is_recordings_path(source_transcript):
            raise ValueError('Transcript path must stay inside the recordings directory')
        if not source_audio.is_file():
            raise ValueError(f'Audio file not found: {source_audio}')
        if not self._wait_for_file(source_transcript):
            raise ValueError(f'Transcript file not found: {source_transcript}')

        if is_import:
            for source in (source_audio, source_transcript):
                meeting_store.flush_file(source)

        with self._metadata_guard():
            self._reconcile_import_transactions_unlocked()
            meetings = self._list_meetings_locked()
            existing_ids = {m['id'] for m in meetings} | self._ids_in_recently_deleted()

            # Ensure unique ID (handle rare case of multiple adds in same second)
            meeting_id = base_id
            counter = 1
            while (meeting_id in existing_ids
                   or (self.recordings_dir / f'meeting_{meeting_id}{source_audio.suffix}').exists()
                   or (self.recordings_dir / f'meeting_{meeting_id}.md').exists()):
                meeting_id = f"{base_id}_{counter}"
                counter += 1
                if counter > 100:  # Safety limit
                    raise RuntimeError(f"Failed to generate unique meeting ID after {counter} attempts")

            # Auto-generate title if not provided
            if not title:
                title = f"Recording {now.strftime('%Y-%m-%d %H:%M')}"

            # Format duration
            duration_str = meeting_norm.format_duration(duration)

            # Generate unique filenames to persist data
            # This prevents overwriting when temp files are reused
            new_audio_filename = f"meeting_{meeting_id}{source_audio.suffix}"
            new_transcript_filename = f"meeting_{meeting_id}.md"

            new_audio_path = self.recordings_dir / new_audio_filename
            new_transcript_path = self.recordings_dir / new_transcript_filename
            persisted_audio_path = source_audio
            persisted_transcript_path = source_transcript
            copied_audio = False
            copied_transcript = False

            marker = self.recordings_dir / f'.meeting-import-{meeting_id}' if is_import else None
            if marker:
                marker.mkdir()
                self._sync_recordings_dir()

            try:
                # Set first: a copy that fails half-way leaves a partial file. Both names were free.
                copied_audio = True
                if marker:
                    os.replace(source_audio, new_audio_path)
                else:
                    shutil.copy2(source_audio, new_audio_path)
                persisted_audio_path = new_audio_path
                print(f"Persisted audio to: {new_audio_path}", file=sys.stderr)

                copied_transcript = True
                if marker:
                    os.replace(source_transcript, new_transcript_path)
                else:
                    shutil.copy2(source_transcript, new_transcript_path)
                persisted_transcript_path = new_transcript_path
                print(f"Persisted transcript to: {new_transcript_path}", file=sys.stderr)

                # The originals go after the save, so the copies must be on disk before it.
                if not marker:
                    meeting_store.flush_file(new_audio_path)
                    meeting_store.flush_file(new_transcript_path)
                self._sync_recordings_dir()

                meeting = {
                    "id": meeting_id,
                    "title": title,
                    "date": now.isoformat(),
                    "duration": duration_str,
                    "durationSeconds": duration,
                    "audioPath": str(persisted_audio_path.absolute()),
                    "transcriptPath": str(persisted_transcript_path.absolute()),
                    "language": language,
                    "model": model,
                    "transcriptionStatus": self._normalize_transcription_status(transcription_status),
                    "transcriptionError": self._normalize_transcription_error(transcription_error),
                }
                if duration_measured and duration > 0:
                    meeting["durationMeasured"] = True
                if normalized_tag is not None:
                    meeting["tag"] = normalized_tag
                normalized_device = meeting_norm.normalize_transcription_device(transcription_device)
                normalized_compute_type = meeting_norm.normalize_transcription_compute_type(transcription_compute_type)
                if normalized_device:
                    meeting["transcriptionDevice"] = normalized_device
                if normalized_compute_type:
                    meeting["transcriptionComputeType"] = normalized_compute_type
                if normalized_request is not None:
                    meeting_norm.set_first_transcription_request(meeting, normalized_request)

                # Add to beginning of existing meetings (most recent first)
                meetings.insert(0, meeting)
                self._save_meetings_unlocked(meetings)

                if marker:
                    try:
                        marker.rmdir()
                    except OSError:
                        pass  # Metadata is committed; restart removes the marker.

            except Exception:
                # A committed metadata write owns its files even if marker
                # cleanup fails. Recovery will remove the marker later.
                if marker and any(m.get('id') == meeting_id for m in self._load_meetings_unlocked()):
                    raise
                if (copied_audio or marker) and new_audio_path.exists():
                    try:
                        new_audio_path.unlink()
                    except OSError:
                        pass

                if (copied_transcript or marker) and new_transcript_path.exists():
                    try:
                        new_transcript_path.unlink()
                    except OSError:
                        pass

                if marker and not new_audio_path.exists() and not new_transcript_path.exists():
                    try:
                        marker.rmdir()
                    except OSError:
                        pass

                raise

        # Remove originals only after metadata is durably saved
        if copied_audio and source_audio.exists():
            try:
                source_audio.unlink()
                print(f"Removed original audio: {source_audio}", file=sys.stderr)
            except Exception as del_err:
                print(f"Warning: Could not remove original audio: {del_err}", file=sys.stderr)

        # An original that could not be removed is imported again by a scan. Then it must stay known as audio only, but
        # a request would have it transcribed a second time.
        if not source_audio.exists() or meeting_scan.audio_only_handoff(source_audio) is None:
            meeting_scan.remove_handoff(source_audio)

        if copied_transcript and source_transcript.exists():
            try:
                source_transcript.unlink()
                print(f"Removed original transcript: {source_transcript}", file=sys.stderr)
            except Exception as del_err:
                print(f"Warning: Could not remove original transcript: {del_err}", file=sys.stderr)

        print(f"Meeting saved: {meeting_id}", file=sys.stderr)
        return meeting_norm.public_transcription_provenance(meeting)

    def _build_direct_meeting_record(
        self,
        *,
        meeting_id: str,
        audio_path: str,
        transcript_path: str,
        duration: float,
        language: str,
        model: str,
        title: str,
        transcription_status: str = "completed",
        transcription_error: Optional[str] = None,
        transcription_result: Optional[Dict] = None,
    ) -> Dict:
        """Build a normalized meeting metadata record for direct insertion/scan commit."""
        duration_str = meeting_norm.format_duration(duration)

        # Parse meeting_id to get date
        # Handle suffixed IDs like "20260107_104555_1" by extracting base ID
        try:
            parts = meeting_id.split('_')
            if len(parts) >= 2:
                base_id = f"{parts[0]}_{parts[1]}"
                dt = datetime.strptime(base_id, "%Y%m%d_%H%M%S")
            else:
                dt = datetime.strptime(meeting_id, "%Y%m%d_%H%M%S")
            date_iso = dt.isoformat()
        except (ValueError, IndexError):
            date_iso = datetime.now().isoformat()

        meeting = {
            'id': meeting_id,
            'title': title,
            'date': date_iso,
            'duration': duration_str,
            'durationSeconds': duration,
            'audioPath': audio_path,
            'transcriptPath': transcript_path,
            'language': language,
            'model': model,
            'transcriptionStatus': self._normalize_transcription_status(transcription_status),
            'transcriptionError': self._normalize_transcription_error(transcription_error),
        }
        if transcription_result is not None:
            meeting['transcriptionResult'] = meeting_norm.normalize_transcription_result(transcription_result)
        return meeting

    def _add_meeting_direct(
        self,
        meeting_id: str,
        audio_path: str,
        transcript_path: str,
        duration: float,
        language: str,
        model: str,
        title: str,
        transcription_status: str = "completed",
        transcription_error: Optional[str] = None,
        transcription_result: Optional[Dict] = None,
    ) -> Optional[Dict]:
        """
        Add a meeting directly without copying files (used by scan).
        Files are assumed to already be in the correct location.

        Returns:
            Meeting object if added, None if ID already exists (duplicate prevention)
        """
        with self._metadata_guard():
            meetings = self._list_meetings_locked()

            # Check for duplicate ID (defense-in-depth)
            existing_ids = {m['id'] for m in meetings}
            if meeting_id in existing_ids:
                print(f"Warning: Skipping duplicate meeting ID: {meeting_id}", file=sys.stderr)
                return None

            meeting = self._build_direct_meeting_record(
                meeting_id=meeting_id,
                audio_path=audio_path,
                transcript_path=transcript_path,
                duration=duration,
                language=language,
                model=model,
                title=title,
                transcription_status=transcription_status,
                transcription_error=transcription_error,
                transcription_result=transcription_result,
            )

            # Add to beginning of existing meetings (most recent first)
            meetings.insert(0, meeting)

            self._save_meetings_unlocked(meetings)
            return meeting

    def list_meetings(self) -> List[Dict]:
        """
        Get all meetings sorted by date (newest first).

        Automatically deduplicates entries by ID and saves cleaned data
        if duplicates are found.

        Returns:
            List of meeting objects
        """
        with self._metadata_guard():
            return [
                self._strip_inline_transcript(meeting_norm.public_transcription_provenance(meeting))
                for meeting in self._list_meetings_locked()
            ]

    def scan_and_sync_recordings(self) -> Dict[str, int]:
        """
        Scan the recordings directory for audio/transcript files and add any
        missing meetings to the database.

        Slow recorder-temp recovery and filesystem discovery run under
        ``scan_recovery.lock`` without holding ``meetings.json.lock`` so
        concurrent History reads/writes/deletes remain responsive.

        Returns:
            Dictionary with counts: {'scanned': N, 'added': M, 'skipped': K}
        """
        with self._scan_recovery_guard():
            # Phase A: reconcile pending import transactions and snapshot known
            # meetings under a short metadata guard.
            snapshot_audio_names, snapshot_stems = meeting_scan_sync.snapshot_known_meetings(self)

            # Phase B: perform slow temp recovery and candidate discovery outside
            # the metadata guard so History operations do not contend.
            added = 0
            meeting_scan_sync.recover_recorder_temps(self)

            audio_files = meeting_scan_sync.without_unsettled_restores(
                self, self._select_scannable_audio_files(self.recordings_dir))
            candidates, scanned, skipped = meeting_scan_sync.discover_scan_candidates(
                self, audio_files, snapshot_audio_names, snapshot_stems
            )

            # Phase C: re-reconcile import transactions, re-verify candidates
            # against live metadata/filesystem state, write placeholders, and
            # commit all newly discovered meetings in one atomic metadata write.
            if candidates:
                added, commit_skipped, known_audio_names = meeting_scan_sync.commit_scan_candidates(self, candidates)
                skipped += commit_skipped
            else:
                known_audio_names = snapshot_audio_names
            meeting_scan.cleanup_settled_handoffs(self.recordings_dir, known_audio_names)

            return {
                'scanned': scanned,
                'added': added,
                'skipped': skipped
            }

    @staticmethod
    def _transcript_text_language(transcript_text: str, recording_language: object) -> Optional[str]:
        """The main language of the spoken lines, read from the words. None when they do not tell."""
        if not transcript_text:
            return None
        from common.text_language import detect_text_language
        from summaries.summary_pipeline import parse_markdown_transcript

        spoken = "\n".join(str(segment.get('text') or '') for segment in parse_markdown_transcript(transcript_text))
        return detect_text_language(spoken, hint=recording_language if isinstance(recording_language, str) else None)

    def get_meeting(
        self,
        meeting_id: str,
        *,
        with_replacement: bool = False,
        include_transcript: bool = True,
        include_summary: bool = True,
        include_captions: bool = True,
        include_text_language: bool = True,
    ) -> Optional[Dict]:
        """
        Get a single meeting by ID.

        Args:
            meeting_id: Meeting ID to retrieve
            with_replacement: Also say what a new transcript would remove (``transcriptReplacement``)
            include_transcript: Include the transcript Markdown body (default True)
            include_summary: Include summary Markdown and staleness check (default True)
            include_captions: Inspect and include captions status metadata (default True)
            include_text_language: Detect and include ``textLanguage`` from spoken lines (default True)

        Returns:
            Meeting object or None if not found
        """
        with self._metadata_guard():
            meetings = self._list_meetings_locked()
            for meeting in meetings:
                if meeting['id'] == meeting_id:
                    hydrated = meeting_norm.public_transcription_provenance(meeting)
                    if not include_transcript:
                        hydrated.pop('transcript', None)
                    ai = meeting.get('ai')
                    summary = ai.get('summary') if isinstance(ai, dict) else None
                    needs_transcript_text = (
                        include_transcript
                        or include_text_language
                        or include_captions
                        or with_replacement
                        or (include_summary and isinstance(summary, dict) and bool(summary.get('sourceTranscriptHash')))
                    )
                    transcript_text = ""
                    replacement_read = None
                    if needs_transcript_text:
                        transcript_path = meeting.get('transcriptPath')
                        safe_transcript_path = self._resolve_accessible_recordings_file(
                            Path(transcript_path),
                            allowed_suffixes=('.md',),
                            must_exist=True,
                            label='transcript',
                        ) if isinstance(transcript_path, str) and transcript_path else None
                        # One read for the text and for what a new transcript would remove.
                        replacement_read = meeting_replacement.read_transcript(self, meeting) if with_replacement else None
                        if replacement_read:
                            file_text = meeting_replacement.text_of(replacement_read[0])
                        else:
                            file_text = self._read_transcript_text(safe_transcript_path) if safe_transcript_path else ""
                        if file_text:
                            transcript_text = file_text
                        elif meeting.get('transcript'):
                            transcript_text = meeting['transcript']
                        else:
                            transcript_text = ""
                    if include_transcript:
                        hydrated['transcript'] = transcript_text
                    if include_text_language:
                        hydrated['textLanguage'] = self._transcript_text_language(transcript_text, meeting.get('language'))
                    if include_summary:
                        summary_path = summary.get('markdownPath') if isinstance(summary, dict) else None
                        safe_summary_path = self._resolve_accessible_recordings_file(
                            Path(str(summary_path)),
                            allowed_suffixes=('.md',),
                            must_exist=True,
                            label='summary',
                        ) if summary_path else None
                        hydrated['summary'] = self._read_text_file(safe_summary_path, 'summary') if safe_summary_path else ""
                        if isinstance(summary, dict) and summary.get('sourceTranscriptHash'):
                            hydrated['summaryStale'] = summary.get('sourceTranscriptHash') != self._hash_text(transcript_text)
                        else:
                            hydrated['summaryStale'] = False
                    if include_captions:
                        hydrated.update(self._inspect_meeting_captions(meeting, transcript_text))
                    if with_replacement:
                        hydrated['transcriptReplacement'] = meeting_replacement.describe(self, meeting, replacement_read)
                    return hydrated
            return None

    def _find_valid_sibling_captions(self, audio_path: Path, transcript_text: str) -> Optional[Dict]:
        candidate = transcript_captions.captions_sidecar_path_for_audio(audio_path)
        safe_path = self._resolve_accessible_recordings_file(
            candidate,
            allowed_suffixes=('.json',),
            must_exist=True,
            label='captions',
        )
        if safe_path is None:
            return None
        try:
            payload = json.loads(safe_path.read_text(encoding='utf-8'))
        except (OSError, UnicodeError, json.JSONDecodeError):
            return None
        expected_hash = transcript_captions.hash_transcript_text(transcript_text)
        valid, _reason = transcript_captions.validate_captions_payload(
            payload,
            expected_transcript_hash=expected_hash,
            require_non_empty=True,
        )
        if not valid:
            return None
        return {'path': safe_path, 'hash': expected_hash}

    def _inspect_meeting_captions(self, meeting: Dict, transcript_text: str) -> Dict:
        explicit_path = meeting.get('captionsPath')
        if explicit_path:
            target = Path(str(explicit_path))
        elif meeting.get('audioPath'):
            target = transcript_captions.captions_sidecar_path_for_audio(Path(str(meeting['audioPath'])))
        else:
            return {'captionsAvailable': False, 'captionsStatus': 'missing'}

        safe_captions_path = self._resolve_accessible_recordings_file(
            target,
            allowed_suffixes=('.json',),
            must_exist=True,
            label='captions',
        )
        if safe_captions_path is None:
            return {'captionsAvailable': False, 'captionsStatus': 'missing'}

        try:
            payload = json.loads(safe_captions_path.read_text(encoding='utf-8'))
        except (OSError, UnicodeError, json.JSONDecodeError):
            return {'captionsAvailable': False, 'captionsStatus': 'invalid'}

        struct_valid, _reason = transcript_captions.validate_captions_payload(
            payload,
            require_non_empty=False,
        )
        if not struct_valid:
            return {'captionsAvailable': False, 'captionsStatus': 'invalid'}

        expected_hash = transcript_captions.hash_transcript_text(transcript_text)
        if payload.get('sourceTranscriptHash') != expected_hash:
            return {'captionsAvailable': False, 'captionsStatus': 'stale'}

        cues = payload.get('cues') or []
        if not cues:
            return {'captionsAvailable': False, 'captionsStatus': 'missing'}

        return {
            'captionsAvailable': True,
            'captionsStatus': 'ready',
            'captionsCueCount': len(cues),
            'captionsTimingPrecision': payload.get('timingPrecision'),
        }

    def update_meeting(
        self,
        meeting_id: str,
        *,
        title: Optional[str] = None,
        tag=_UNSET,
        speaker_names=_UNSET,
        expected_source_transcript_hash=None,
        expected_transcription_attempt_id=None,
        language_doubt=_UNSET,
    ) -> Optional[Dict]:
        """
        Update editable fields on a meeting (display title and/or canonical tag).

        The on-disk audio/transcript filenames are intentionally left untouched
        so the underlying recording can always be located by ID. Only metadata
        fields change.

        Args:
            meeting_id: Meeting ID to update.
            title: New display title. If None, no change is made.
            tag: New recording tag (canonical slug, alias, None/"" to clear, or _UNSET to skip).
            language_doubt: True when the transcript of the expected attempt may be in another language, False when the
                user closed that warning, or _UNSET to skip.

        Returns:
            Updated meeting dict, or None if the meeting was not found.
        """
        normalized_tag = _UNSET if tag is _UNSET else meeting_norm.normalize_recording_tag(tag, strict=True)
        names_patch = _UNSET if speaker_names is _UNSET else normalize_speaker_names(speaker_names, strict=True)

        with self._metadata_guard():
            meetings = self._list_meetings_locked()
            meeting = next((m for m in meetings if m['id'] == meeting_id), None)

            if not meeting:
                return None

            if names_patch is not _UNSET and expected_transcription_attempt_id is not None:
                result = meeting.get('transcriptionResult')
                actual_attempt_id = result.get('attemptId', '') if isinstance(result, dict) else ''
                if actual_attempt_id != expected_transcription_attempt_id:
                    raise ValueError('STALE_SOURCE_TRANSCRIPT')

            if names_patch is not _UNSET and expected_source_transcript_hash is not None:
                raw_path = meeting.get('transcriptPath')
                path = self._resolve_accessible_recordings_file(Path(str(raw_path)), allowed_suffixes=('.md',), must_exist=True, label='transcript') if raw_path else None
                actual_hash = transcript_captions.hash_transcript_text(self._read_transcript_text(path)) if path else ''
                if actual_hash != expected_source_transcript_hash:
                    raise ValueError('STALE_SOURCE_TRANSCRIPT')

            changed = False
            if language_doubt is not _UNSET:
                # It belongs to one transcript and goes with it, because a new one replaces the whole result.
                result = meeting.get('transcriptionResult')
                if not isinstance(result, dict) or not result.get('attemptId') or result['attemptId'] != expected_transcription_attempt_id:
                    raise ValueError('STALE_TRANSCRIPTION_ATTEMPT')
                if language_doubt and result.get('languageDoubt') is not True:
                    result['languageDoubt'] = True
                    changed = True
                elif not language_doubt and 'languageDoubt' in result:
                    del result['languageDoubt']
                    changed = True
            if names_patch is not _UNSET:
                ai = dict(meeting['ai']) if isinstance(meeting.get('ai'), dict) else {}
                diarization = dict(ai['diarization']) if isinstance(ai.get('diarization'), dict) else {}
                old_names = normalize_speaker_names(diarization.get('speakerNames'))
                names = {key: value for key, value in old_names.items() if value}
                for key, value in names_patch.items():
                    if value:
                        names[key] = value
                    else:
                        names.pop(key, None)
                if names != old_names:
                    diarization['speakerNames'] = names
                    ai['diarization'] = diarization
                    meeting['ai'] = ai
                    changed = True
            if title is not None:
                clean = title.strip()
                if clean and clean != meeting.get('title'):
                    meeting['title'] = clean
                    changed = True

            if normalized_tag is not _UNSET:
                current_tag = meeting_norm.normalize_recording_tag(meeting.get('tag'), strict=False)
                if normalized_tag != current_tag or ('tag' in meeting and normalized_tag is None and meeting.get('tag') is not None):
                    if normalized_tag is None:
                        meeting['tag'] = None
                    else:
                        meeting['tag'] = normalized_tag
                    changed = True

            if changed:
                self._save_meetings_unlocked(meetings)
                print(f"Meeting updated: {meeting_id}", file=sys.stderr)

            return meeting_norm.public_transcription_provenance(meeting)

    def update_transcription(
        self,
        meeting_id: str,
        *,
        status: Optional[str] = None,
        error: Optional[str] = None,
        clear_error: bool = False,
        language: Optional[str] = None,
        model: Optional[str] = None,
        duration: Optional[float] = None,
        device: Optional[str] = None,
        compute_type: Optional[str] = None,
    ) -> Optional[Dict]:
        with self._metadata_guard():
            meetings = self._list_meetings_locked()
            meeting = next((m for m in meetings if m['id'] == meeting_id), None)
            if not meeting:
                return None

            changed = False
            if status is not None:
                normalized_status = self._normalize_transcription_status(status, default=meeting.get('transcriptionStatus', 'completed'))
                if meeting.get('transcriptionStatus') != normalized_status:
                    meeting['transcriptionStatus'] = normalized_status
                    changed = True

            if clear_error:
                if meeting.get('transcriptionError') is not None:
                    meeting['transcriptionError'] = None
                    changed = True
            elif error is not None:
                normalized_error = self._normalize_transcription_error(error)
                if meeting.get('transcriptionError') != normalized_error:
                    meeting['transcriptionError'] = normalized_error
                    changed = True

            if language is not None and language != '':
                normalized_language = str(language).strip() or meeting.get('language') or 'en'
                if meeting.get('language') != normalized_language:
                    meeting['language'] = normalized_language
                    changed = True

            if model is not None and model != '':
                normalized_model = str(model).strip() or meeting.get('model') or 'unknown'
                if meeting.get('model') != normalized_model:
                    meeting['model'] = normalized_model
                    changed = True

            if duration is not None:
                duration_value = max(0.0, float(duration))
                duration_str = meeting_norm.format_duration(duration_value)
                if meeting.get('durationSeconds') != duration_value:
                    meeting['durationSeconds'] = duration_value
                    meeting.pop('durationMeasured', None)
                    changed = True
                if meeting.get('duration') != duration_str:
                    meeting['duration'] = duration_str
                    changed = True

            if device is not None:
                normalized_device = meeting_norm.normalize_transcription_device(device)
                if meeting.get('transcriptionDevice') != normalized_device:
                    meeting['transcriptionDevice'] = normalized_device
                    changed = True

            if compute_type is not None:
                normalized_compute_type = meeting_norm.normalize_transcription_compute_type(compute_type)
                if meeting.get('transcriptionComputeType') != normalized_compute_type:
                    meeting['transcriptionComputeType'] = normalized_compute_type
                    changed = True

            if changed:
                self._save_meetings_unlocked(meetings)
            return meeting_norm.public_transcription_provenance(meeting)

    def stage_transcription_request(
        self,
        meeting_id: str,
        request: Dict,
        *,
        cancel_generation: int = 0,
        delete_generation: int = 0,
    ) -> Optional[Dict]:
        """Persist a new attempt without changing completed transcript provenance."""
        normalized = meeting_norm.normalize_transcription_request(request, require_explicit=True)
        guard = {
            "attemptId": normalized["attemptId"],
            "cancelGeneration": _nonnegative_generation(cancel_generation),
            "deleteGeneration": _nonnegative_generation(delete_generation),
        }
        with self._metadata_guard():
            meetings = self._list_meetings_locked()
            meeting = next((item for item in meetings if item['id'] == meeting_id), None)
            if not meeting:
                return None
            # Its handoff could not be removed earlier, and could later put this older request back.
            meeting_scan.remove_stored_handoffs(self.recordings_dir, [meeting])
            meeting['transcriptionRequest'] = normalized
            meeting['transcriptionAttemptGuard'] = guard
            meeting['transcriptionStatus'] = 'pending'
            meeting['transcriptionError'] = None
            # The request is saved now, so the next start may continue it.
            meeting.pop('transcriptionResumeExcluded', None)
            self._save_meetings_unlocked(meetings)
            return meeting_norm.public_transcription_provenance(meeting)

    def exclude_incomplete_transcription(self, meeting_id: str) -> Optional[Dict]:
        """Stop resume for a pending meeting whose request was never stored."""
        with self._metadata_guard():
            meetings = self._list_meetings_locked()
            meeting = next((item for item in meetings if item['id'] == meeting_id), None)
            if not meeting:
                return None
            if meeting.get('transcriptionRequest'):
                return meeting_norm.public_transcription_provenance(meeting)
            meeting['transcriptionStatus'] = 'failed'
            meeting['transcriptionResumeExcluded'] = True
            meeting['transcriptionError'] = self._normalize_transcription_error(
                'Transcription request was not saved.'
            ) or 'Transcription request was not saved.'
            self._save_meetings_unlocked(meetings)
            return meeting_norm.public_transcription_provenance(meeting)

    def fail_transcription_attempt(self, meeting_id: str, attempt_id: str, error: str) -> Optional[Dict]:
        """Record a failed attempt while retaining completed output and audio."""
        with self._metadata_guard():
            meetings = self._list_meetings_locked()
            meeting = next((item for item in meetings if item['id'] == meeting_id), None)
            if not meeting:
                return None
            request = meeting.get('transcriptionRequest') or {}
            guard = meeting.get('transcriptionAttemptGuard') or {}
            if request.get('attemptId') != attempt_id or guard.get('attemptId') != attempt_id:
                raise meeting_norm.TranscriptionMetadataError('STALE_TRANSCRIPTION_ATTEMPT')
            meeting['transcriptionStatus'] = 'failed'
            meeting['transcriptionError'] = self._normalize_transcription_error(error) or 'Transcription failed.'
            meeting.pop('transcriptionAttemptGuard', None)
            self._save_meetings_unlocked(meetings)
            return meeting_norm.public_transcription_provenance(meeting)

    def commit_transcription_attempt(
        self,
        meeting_id: str,
        *,
        attempt_id: str,
        candidate_path: str,
        result: Dict,
        cancel_generation: int,
        delete_generation: int,
        captions_candidate_path: Optional[str] = None,
        replacement_stamp: Optional[str] = None,
    ) -> Optional[Dict]:
        """Point metadata at a candidate transcript only after the attempt is still current.

        ``replacement_stamp`` is what the user agreed to lose. Names or text in any other state refuse the commit.
        """
        with self._metadata_guard():
            meetings = self._list_meetings_locked()
            meeting = next((item for item in meetings if item['id'] == meeting_id), None)
            if not meeting:
                return None
            request = meeting.get('transcriptionRequest') or {}
            guard = meeting.get('transcriptionAttemptGuard') or {}
            if request.get('attemptId') != attempt_id or guard.get('attemptId') != attempt_id:
                raise meeting_norm.TranscriptionMetadataError('STALE_TRANSCRIPTION_ATTEMPT')
            if meeting.get('transcriptionStatus') != 'pending':
                raise meeting_norm.TranscriptionMetadataError('TRANSCRIPTION_ATTEMPT_SUPERSEDED')
            if (
                int(guard.get('cancelGeneration', -1)) != _nonnegative_generation(cancel_generation)
                or int(guard.get('deleteGeneration', -1)) != _nonnegative_generation(delete_generation)
            ):
                raise meeting_norm.TranscriptionMetadataError('TRANSCRIPTION_ATTEMPT_SUPERSEDED')

            expected_name = meeting_norm.expected_attempt_transcript_name(meeting.get('audioPath'), attempt_id)
            candidate = self._resolve_accessible_recordings_file(
                Path(candidate_path),
                allowed_suffixes=('.md',),
                must_exist=True,
                label='candidate transcript',
            )
            if candidate is None or candidate.name != expected_name:
                raise meeting_norm.TranscriptionMetadataError('INVALID_TRANSCRIPTION_RESULT')
            try:
                candidate_text = candidate.read_text(encoding='utf-8')
            except (OSError, UnicodeError):
                raise meeting_norm.TranscriptionMetadataError('INVALID_TRANSCRIPTION_RESULT')
            if not candidate_text.strip():
                raise meeting_norm.TranscriptionMetadataError('INVALID_TRANSCRIPTION_RESULT')

            normalized_result = meeting_norm.normalize_transcription_result(result, attempt_id=attempt_id)
            transcript_hash = self._hash_text(candidate_text)
            captions_transcript_hash = transcript_captions.hash_transcript_text(candidate_text)
            if normalized_result.get('transcriptHash') not in (None, transcript_hash):
                raise meeting_norm.TranscriptionMetadataError('INVALID_TRANSCRIPTION_RESULT')
            normalized_result['transcriptHash'] = transcript_hash
            if normalized_result.get('engine') != request.get('engine'):
                raise meeting_norm.TranscriptionMetadataError('INVALID_TRANSCRIPTION_RESULT')

            canonical_captions_target = transcript_captions.captions_sidecar_path_for_audio(Path(meeting['audioPath']))
            safe_captions_candidate = None
            committed_captions = None
            if captions_candidate_path:
                expected_captions_name = meeting_norm.expected_attempt_captions_name(meeting.get('audioPath'), attempt_id)
                safe_captions_candidate = self._resolve_accessible_recordings_file(
                    Path(captions_candidate_path),
                    allowed_suffixes=('.json',),
                    must_exist=True,
                    label='candidate captions',
                )
                if safe_captions_candidate is None or safe_captions_candidate.name != expected_captions_name:
                    raise meeting_norm.TranscriptionMetadataError('INVALID_TRANSCRIPTION_RESULT')
                committed_captions = self._resolve_accessible_recordings_file(
                    candidate.with_suffix('.captions.json'),
                    allowed_suffixes=('.json',),
                    must_exist=False,
                    label='committed captions',
                )
                if committed_captions is None or _is_same_path(committed_captions, meeting.get('captionsPath')):
                    raise meeting_norm.TranscriptionMetadataError('INVALID_TRANSCRIPTION_RESULT')
                try:
                    captions_payload = json.loads(safe_captions_candidate.read_text(encoding='utf-8'))
                except (OSError, UnicodeError, json.JSONDecodeError):
                    raise meeting_norm.TranscriptionMetadataError('INVALID_TRANSCRIPTION_RESULT')
                valid_captions, _reason = transcript_captions.validate_captions_payload(
                    captions_payload,
                    expected_transcript_hash=captions_transcript_hash,
                    require_non_empty=False,
                )
                if not valid_captions:
                    raise meeting_norm.TranscriptionMetadataError('INVALID_TRANSCRIPTION_RESULT')

            replaced = meeting_replacement.require_accepted(self, meeting, replacement_stamp)
            previous_transcript, previous_captions = (
                value if isinstance(value, str) else None
                for value in (meeting.get('transcriptPath'), meeting.get('captionsPath'))
            )
            if replaced['textMissing']:
                previous_transcript = None  # A file that comes back from now on is not the one that was replaced.
            # Invalidate speakers in the same transaction as transcript replacement.
            # Failed attempts never reach this point; their prior AI outputs survive.
            if isinstance(meeting.get('ai'), dict):
                meeting['ai'].pop('diarization', None)
            meeting['transcriptPath'] = str(meeting_paths.path_to_store(self, candidate))
            meeting['transcriptionResult'] = normalized_result
            meeting['transcriptionStatus'] = 'completed'
            meeting['transcriptionError'] = None
            meeting['language'] = (
                normalized_result.get('detectedLanguage')
                or normalized_result.get('language')
                or meeting.get('language')
            )
            if normalized_result.get('detectedLanguage') is not None:
                meeting['detectedLanguage'] = normalized_result.get('detectedLanguage')
            else:
                meeting.pop('detectedLanguage', None)
            if normalized_result.get('languageSource') is not None:
                meeting['languageSource'] = normalized_result.get('languageSource')
            else:
                meeting.pop('languageSource', None)
            meeting['transcriptionEngine'] = normalized_result.get('engine')
            if normalized_result.get('engine') in ('parakeet', 'qwen3-asr', 'tinyasr'):
                meeting['model'] = normalized_result.get('modelId')
                meeting['transcriptionModelId'] = normalized_result.get('modelId')
            else:
                meeting['model'] = normalized_result.get('modelSize') or meeting.get('model')
                meeting['transcriptionModelId'] = normalized_result.get('modelSize') or meeting.get('model')
            meeting['transcriptionDevice'] = normalized_result.get('device')
            meeting['transcriptionComputeType'] = normalized_result.get('computeType')
            meeting.pop('transcriptionAttemptGuard', None)

            if committed_captions is not None:
                # Keep the old pair readable until metadata points to the new pair.
                # Move the sidecar out of the staging path that the caller cleans on error.
                transcript_captions.replace_with_retry(safe_captions_candidate, committed_captions)
                meeting['captionsPath'] = str(meeting_paths.path_to_store(self, committed_captions))
                meeting['captionsSourceTranscriptHash'] = captions_transcript_hash
            else:
                meeting.pop('captionsPath', None)
                meeting.pop('captionsSourceTranscriptHash', None)

            try:
                self._save_meetings_unlocked(meetings)
            except Exception:
                if committed_captions is not None:
                    try:
                        os.replace(committed_captions, safe_captions_candidate)
                    except OSError:
                        pass
                raise

            # A repaired library can hold two recordings that share files.
            still_used = meeting_leftovers.references_by_name([m for m in meetings if m is not meeting])
            if previous_captions and meeting_leftovers.is_referenced(still_used, Path(previous_captions)):
                previous_captions = None
            if meeting_leftovers.is_referenced(still_used, canonical_captions_target):
                canonical_captions_target = None
            self._remove_obsolete_captions(previous_captions, meeting.get('captionsPath'), canonical_captions_target)

        if previous_transcript and not meeting_leftovers.is_referenced(still_used, Path(previous_transcript)):
            held = self._remove_obsolete_transcript(previous_transcript, meeting['transcriptPath'])
            if held:
                meeting_replaced.remember(self, meeting_id, held, replaced['fileHash'])
        return meeting_norm.public_transcription_provenance(meeting)

    def _remove_obsolete_captions(
        self,
        previous_path: Optional[str],
        committed_path: Optional[str],
        canonical_target: Optional[Path] = None,
    ) -> None:
        candidates = []
        if previous_path and not _is_same_path(previous_path, committed_path):
            candidates.append(Path(previous_path))
        if canonical_target is not None and not _is_same_path(canonical_target, committed_path):
            candidates.append(canonical_target)
        for path in candidates:
            try:
                obsolete = self._resolve_accessible_recordings_file(
                    path,
                    allowed_suffixes=('.json',),
                    must_exist=True,
                    label='previous captions',
                )
            except Exception:
                continue
            if obsolete is None:
                continue
            try:
                obsolete.unlink()
            except OSError as exc:
                print(f"Warning: Could not remove obsolete captions: {exc}", file=sys.stderr)

    def _remove_obsolete_transcript(self, previous_path: Optional[str], committed_path: str) -> Optional[Path]:
        """The file when it is still there because something holds it, else None."""
        if not previous_path or _is_same_path(previous_path, committed_path):
            return None
        try:
            obsolete = self._resolve_accessible_recordings_file(
                Path(previous_path),
                allowed_suffixes=('.md',),
                must_exist=True,
                label='previous transcript',
            )
        except Exception:
            return None
        if obsolete is None:
            return None
        try:
            obsolete.unlink()
        except OSError as exc:
            print(f"Warning: Could not remove obsolete transcript: {exc}", file=sys.stderr)
            return obsolete
        return None

    def update_meeting_ai(
        self,
        meeting_id: str,
        *,
        diarization=_UNSET,
        summary=_UNSET,
    ) -> Optional[Dict]:
        """Persist derived local AI artifact references for a meeting.

        Large derived outputs stay in sidecar files. This method stores only
        concise metadata and paths while reusing the existing locked atomic
        metadata write path.
        """
        with self._metadata_guard():
            meetings = self._list_meetings_locked()
            meeting = next((m for m in meetings if m['id'] == meeting_id), None)

            if not meeting:
                return None

            ai = dict(meeting['ai']) if isinstance(meeting.get('ai'), dict) else {}
            changed = False

            for feature, value in (
                ('diarization', diarization),
                ('summary', summary),
            ):
                if value is _UNSET:
                    continue

                if value is None:
                    if feature in ai:
                        ai.pop(feature, None)
                        changed = True
                    continue

                existing_feature = ai.get(feature) if isinstance(ai.get(feature), dict) else {}
                normalized = self._normalize_ai_feature_metadata(feature, value)
                if (
                    feature == 'diarization'
                    and normalized.get('status')
                    and normalized.get('status') != 'completed'
                ):
                    normalized['segmentsPath'] = None
                if feature == 'diarization' and 'speakerNames' in normalized:
                    names = {k: v for k, v in normalize_speaker_names(existing_feature.get('speakerNames')).items() if v}
                    for key, name in normalized['speakerNames'].items():
                        if name:
                            names[key] = name
                        else:
                            names.pop(key, None)
                    normalized['speakerNames'] = names
                merged = {**existing_feature, **normalized}
                if ai.get(feature) != merged:
                    ai[feature] = merged
                    changed = True

            if changed:
                if ai:
                    meeting['ai'] = ai
                else:
                    meeting.pop('ai', None)
                self._save_meetings_unlocked(meetings)
                print(f"Meeting AI metadata updated: {meeting_id}", file=sys.stderr)

            return meeting_norm.public_transcription_provenance(meeting)

    def delete_meeting(self, meeting_id: str) -> bool:
        """Move a recording and its files to Recently Deleted. False when it is not in the list."""
        return self.delete_recording(meeting_id) is not None

    def delete_recording(self, meeting_id: str) -> Optional[Dict]:
        """Like ``delete_meeting``, and says under which token it is kept. See ``meetings/recently_deleted.py``."""
        return meeting_recently_deleted.move_recording_to_recently_deleted(self, self.recently_deleted_dir, meeting_id)

    def _ids_in_recently_deleted(self) -> Set[str]:
        """A new recording takes none of these: a restore and the citations in Chat go by the ID."""
        return meeting_recently_deleted.reserved_recording_ids(self.recently_deleted_dir)

    def restore_recently_deleted(self, token: str) -> Dict:
        """Put one recording back into History, or say why not."""
        return meeting_recently_deleted.restore_recently_deleted(self, self.recently_deleted_dir, token)

    def delete_recently_deleted(self, tokens: List[str]) -> Dict:
        """Delete exactly these permanently, and say what became of each."""
        return meeting_recently_deleted.delete_many_permanently(self, self.recently_deleted_dir, tokens)

    def settle_recently_deleted(self) -> Dict:
        """Finish or undo what was cut off. A scan does it too, but between two disks it can take longer than a scan may."""
        return meeting_recently_deleted.settle_recently_deleted(self, self.recently_deleted_dir)

    def check_recently_deleted(self) -> Dict:
        """Delete what is past its time, by the rules of the clock. The caller sees to it that nothing is recorded."""
        return meeting_recently_deleted.purge_due_entries(self, self.recently_deleted_dir)

    def _save_meetings(self, meetings: List[Dict]):
        """Save meetings list to JSON file."""
        meeting_store.save_meetings(self, meetings)


# CLI interface for testing
def main():
    meeting_cli.main(MeetingManager, _UNSET)


if __name__ == "__main__":
    main()
