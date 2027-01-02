"""The steps of ``MeetingManager.scan_and_sync_recordings``.

The manager holds ``scan_recovery.lock`` around all of them. Only the first and the last step
take the metadata guard, so History stays responsive while the files are examined.

Each step takes the manager and goes through its methods, so a replaced method stays effective.
"""

from __future__ import annotations

import filecmp
import sys
from pathlib import Path
from typing import Dict, List, Optional, Set, Tuple

from transcription import captions as transcript_captions

from . import normalization as meeting_norm
from . import recently_deleted
from . import replaced_transcripts
from . import scan_import as meeting_scan
from . import store as meeting_store
from .paths import path_to_store
from .recording_file_names import is_utf8


def snapshot_known_meetings(manager) -> Tuple[Set[str], Set[str]]:
    """Settle unfinished deletes and imports. Returns the audio names and the file stems that History holds."""
    # The files that this scan leaves out and that need a person. The scan command adds them to its reply.
    manager.scan_left_out = []
    with manager._metadata_guard():
        meeting_store.remove_unfinished_saves(manager)
        # Asked first: the steps below repair a damaged list.
        was_damaged = bool(meeting_store.read_library(manager).problem)
        recently_deleted.settle_recently_deleted(manager, manager.recently_deleted_dir)
        manager._settle_interrupted_deletes_unlocked()
        manager._reconcile_import_transactions_unlocked()
        snapshot_meetings = manager._list_meetings_locked()
        replaced_transcripts.remove_left(manager, snapshot_meetings, was_damaged=was_damaged)
        snapshot_audio_names = {
            Path(m['audioPath']).name
            for m in snapshot_meetings
            if isinstance(m.get('audioPath'), str) and m['audioPath']
        }
        snapshot_stems = meeting_scan.listed_stems(snapshot_meetings)
        meeting_scan.remove_stored_handoffs(manager.recordings_dir, snapshot_meetings)
    return snapshot_audio_names, snapshot_stems


def without_unsettled_restores(manager, audio_files: List[Path]) -> List[Path]:
    """The files without those of a restore that was cut off and that no list has settled yet."""
    waiting = recently_deleted.names_of_unsettled_restores(manager.recently_deleted_dir)
    return [path for path in audio_files if path.name.casefold() not in waiting]


def _is_of_listed_recording(
    manager, audio_file: Path, listed_stems: meeting_scan.ListedStems, listed_audio_names: Set[str],
) -> bool:
    """Whether the file belongs to a recording in History. Says so, and reports a name that differs only in case."""
    listed = listed_stems.find(audio_file)
    if listed is None:
        return False
    if listed == audio_file.stem:
        print(f"Skipping {audio_file.name}: its recording is in History already", file=sys.stderr)
    elif meeting_scan.is_another_file(audio_file, listed, listed_audio_names):
        print(
            f"Skipping {audio_file.name}: this disk takes its name for that of {listed}, which is in History already",
            file=sys.stderr,
        )
        manager.scan_left_out.append({"name": audio_file.name, "reason": "same-name", "listedName": listed})
    return True


def _leave_out(manager, audio_file: Path, reason: str, why: str) -> None:
    shown = audio_file.name.encode("utf-8", "backslashreplace").decode("utf-8")
    print(f"Skipping {shown}: {why}", file=sys.stderr)
    manager.scan_left_out.append({"name": audio_file.name, "reason": reason})


def recover_recorder_temps(manager) -> None:
    """Rescue or remove leftover recorder temp files. A failure never stops the scan."""
    try:
        temp_recovery = meeting_scan.recover_or_cleanup_recorder_temps(manager.recordings_dir)
        if temp_recovery.get("recovered") or temp_recovery.get("cleaned"):
            print(
                "Recorder temp recovery: "
                f"recovered={temp_recovery.get('recovered', 0)} "
                f"cleaned={temp_recovery.get('cleaned', 0)} "
                f"skipped={temp_recovery.get('skipped', 0)}",
                file=sys.stderr,
            )
    except Exception as temp_err:
        print(f"Warning: Recorder temp recovery failed: {temp_err}", file=sys.stderr)


def discover_scan_candidates(
    manager,
    audio_files: List[Path],
    snapshot_audio_names: Set[str],
    snapshot_stems: Set[str],
) -> Tuple[List[meeting_scan.ScanCandidate], int, int]:
    """Examine the files without the metadata guard. Returns candidates, scanned and skipped."""
    scanned = 0
    skipped = 0
    listed_stems = meeting_scan.ListedStems(snapshot_stems)
    candidates: List[meeting_scan.ScanCandidate] = []

    for audio_file in audio_files:
        scanned += 1

        if audio_file.is_symlink():
            print(f"Warning: Skipping symlink audio file during scan: {audio_file.name}", file=sys.stderr)
            skipped += 1
            continue

        if audio_file.name in snapshot_audio_names:
            skipped += 1
            continue

        if _is_of_listed_recording(manager, audio_file, listed_stems, snapshot_audio_names):
            skipped += 1
            continue

        if not is_utf8(audio_file.name):
            _leave_out(manager, audio_file, "unreadable-name", "its name is not UTF-8")
            skipped += 1
            continue
        if meeting_scan.has_long_name(audio_file, has_transcript=True):
            _leave_out(manager, audio_file, "long-name", "its name is too long")
            skipped += 1
            continue

        transcript_file = meeting_scan.transcript_candidate_for_audio(audio_file)
        if transcript_file.is_symlink():
            print(f"Warning: Skipping symlink transcript during scan: {transcript_file.name}", file=sys.stderr)
            skipped += 1
            continue

        resolved_audio = audio_file.resolve(strict=False)
        resolved_transcript = transcript_file.resolve(strict=False)
        if not manager._is_recordings_path(resolved_audio) or not manager._is_recordings_path(resolved_transcript):
            print(
                f"Warning: Skipping {audio_file.name}: resolved path escapes recordings directory",
                file=sys.stderr,
            )
            skipped += 1
            continue

        meeting_id, title = meeting_scan.parse_scan_meeting_id_and_title(audio_file.stem)
        captions_file = transcript_captions.captions_sidecar_path_for_audio(resolved_audio)
        try:
            audio_identity = meeting_scan.file_identity(audio_file)
            transcript_identity = meeting_scan.file_identity(transcript_file)
            captions_identity = meeting_scan.file_identity(captions_file)
            handoff_file = meeting_scan.recovery_handoff_path(audio_file)
            handoff_identity = meeting_scan.file_identity(handoff_file)
            has_existing_transcript = transcript_file.is_file()
            audio_only = meeting_scan.audio_only_handoff(audio_file)
            duration = 0.0
            matched_captions = None
            transcript_text = ""
            missing = None
            if has_existing_transcript and audio_only is None:
                transcript_text = manager._read_transcript_text(resolved_transcript)
                missing = meeting_scan.missing_transcript_kind(transcript_text)
                if missing is None and meeting_scan.is_empty_file(transcript_file):
                    missing = "waiting"  # What a full disk left of the note.
                if missing == "audio-only":
                    audio_only = {"language": "en", "model": "unknown"}
            if has_existing_transcript and audio_only is None and missing is None:
                duration = (
                    meeting_scan.extract_duration_from_transcript_file(transcript_file)
                    or meeting_scan.probe_audio_duration_from_file(audio_file)
                    or 0.0  # Neither says it. Every version expects a number.
                )
                if transcript_text:
                    matched_captions = manager._find_valid_sibling_captions(resolved_audio, transcript_text)
            else:
                duration = meeting_scan.recovery_handoff_duration(audio_file)
                if duration is None:
                    duration = (
                        meeting_scan.probe_audio_duration_from_file(audio_file)
                        or meeting_scan.extract_duration_seconds_from_transcript(transcript_text)
                    )
            if (audio_identity != meeting_scan.file_identity(audio_file)
                    or transcript_identity != meeting_scan.file_identity(transcript_file)
                    or captions_identity != meeting_scan.file_identity(captions_file)
                    or handoff_identity != meeting_scan.file_identity(handoff_file)):
                skipped += 1
                continue
        except OSError:
            skipped += 1
            continue

        # A finished transcript is worth a recording also when its audio is lost.
        if not has_existing_transcript or missing is not None or audio_only is not None:
            if meeting_scan.is_empty_file(audio_file):
                _leave_out(manager, audio_file, "empty", "the file is empty")
                skipped += 1
                continue
            if meeting_scan.has_long_name(audio_file, has_transcript=False):
                _leave_out(manager, audio_file, "long-name", "its name is too long")
                skipped += 1
                continue

        candidates.append(
            meeting_scan.ScanCandidate(
                audio_file=audio_file,
                transcript_file=transcript_file,
                meeting_id=meeting_id,
                title=title,
                duration=duration,
                has_existing_transcript=has_existing_transcript,
                waits_for_transcript=missing == "waiting",
                transcript_identity=transcript_identity,
                captions_identity=captions_identity,
                matched_captions=matched_captions,
                handoff_identity=handoff_identity,
                audio_identity=audio_identity,
                audio_only=audio_only,
                request=(
                    None if has_existing_transcript and missing != "waiting"
                    else meeting_scan.handoff_request(audio_file)
                ),
                started_at=meeting_scan.recorder_file_local_start(audio_file.stem),
            )
        )
    return candidates, scanned, skipped


def _is_library_copy(copy: Path, audio_file: Path) -> bool:
    try:
        return (not copy.is_symlink() and copy.is_file() and copy.stat().st_size == audio_file.stat().st_size
                and filecmp.cmp(copy, audio_file, shallow=False))
    except OSError:
        return False


def _is_row_of(meeting: Dict, request: Optional[Dict]) -> bool:
    """Whether History holds the recording of this request, or without one an audio-only recording."""
    if request is None:
        return meeting.get("transcriptionError") == meeting_norm.AUDIO_ONLY_TRANSCRIPTION_ERROR
    runs = (meeting.get("transcriptionRequest"), meeting.get("transcriptionResult"))
    return any(isinstance(run, dict) and run.get("attemptId") == request["attemptId"] for run in runs)


def _finish_interrupted_save(manager, candidate: meeting_scan.ScanCandidate, saved_meetings: List[Dict]) -> bool:
    """Whether ``add_meeting`` has saved this recording and ended before it removed the original. Then it goes now.

    Only for a file that a recorder left with its handoff, only when the library on the disk holds that recording, and
    only when the copy that the save made (``meeting_<id>``) is the same to the last byte. ``saved_meetings`` must not
    have rows of the running scan: a save that ended earlier left a copy without a row, which the scan adds itself, and
    beside that one the original still has the choices.
    """
    audio_file = candidate.audio_file
    request = meeting_scan.handoff_request(audio_file)
    if request is None and meeting_scan.audio_only_handoff(audio_file) is None:
        return False
    names = {f"meeting_{meeting.get('id')}{audio_file.suffix}" for meeting in saved_meetings
             if _is_row_of(meeting, request)}
    names &= {Path(str(meeting.get("audioPath"))).name for meeting in saved_meetings}
    copy = next((name for name in names if _is_library_copy(manager.recordings_dir / name, audio_file)), None)
    if copy is None:
        return False
    print(f"Skipping {audio_file.name}: {copy} is the same recording, and the library has it", file=sys.stderr)
    try:
        audio_file.unlink()
    except OSError as exc:
        print(f"Warning: Could not remove what the save left of {audio_file.name}: {exc}", file=sys.stderr)
        # As after a save: with its request the recording would count as not saved for as long as the file stays.
        if request is not None:
            meeting_scan.remove_handoff(audio_file)
        return True
    meeting_scan.remove_handoff(audio_file)
    try:
        note = candidate.transcript_file
        if candidate.has_existing_transcript and meeting_scan.missing_transcript_kind(manager._read_transcript_text(note)):
            note.unlink()
    except OSError as exc:
        print(f"Warning: Could not remove {candidate.transcript_file.name}: {exc}", file=sys.stderr)
    return True


def commit_scan_candidates(
    manager, candidates: List[meeting_scan.ScanCandidate]
) -> Tuple[int, int, Set[str]]:
    """Check each candidate again and add the good ones in one metadata write.

    Returns the added and skipped counts and the audio names that History holds now.
    """
    added = 0
    skipped = 0
    with manager._metadata_guard():
        manager._reconcile_import_transactions_unlocked()
        existing_meetings = manager._list_meetings_locked()
        saved_meetings = list(existing_meetings)
        existing_audio_names = {
            Path(m['audioPath']).name
            for m in existing_meetings
            if isinstance(m.get('audioPath'), str) and m['audioPath']
        }
        existing_ids = {m['id'] for m in existing_meetings if m.get('id')} | manager._ids_in_recently_deleted()
        existing_stems = meeting_scan.ListedStems(meeting_scan.listed_stems(existing_meetings))

        newly_added: List[tuple[Path, Dict]] = []
        created_placeholders: List[Path] = []

        try:
            for candidate in candidates:
                if candidate.audio_file.is_symlink() or not candidate.audio_file.is_file():
                    skipped += 1
                    continue
                if meeting_scan.has_sibling_capture_session(candidate.audio_file):
                    skipped += 1
                    continue
                if candidate.audio_file.name in existing_audio_names:
                    skipped += 1
                    continue
                if _is_of_listed_recording(manager, candidate.audio_file, existing_stems, existing_audio_names):
                    skipped += 1
                    continue
                if candidate.transcript_file.is_symlink():
                    print(f"Warning: Skipping symlink transcript during scan: {candidate.transcript_file.name}", file=sys.stderr)
                    skipped += 1
                    continue

                resolved_audio = candidate.audio_file.resolve(strict=False)
                resolved_transcript = candidate.transcript_file.resolve(strict=False)
                if not manager._is_recordings_path(resolved_audio) or not manager._is_recordings_path(resolved_transcript):
                    print(
                        f"Warning: Skipping {candidate.audio_file.name}: resolved path escapes recordings directory",
                        file=sys.stderr,
                    )
                    skipped += 1
                    continue

                captions_file = transcript_captions.captions_sidecar_path_for_audio(resolved_audio)
                try:
                    if (candidate.audio_identity != meeting_scan.file_identity(candidate.audio_file)
                            or candidate.transcript_identity != meeting_scan.file_identity(candidate.transcript_file)
                            or candidate.captions_identity != meeting_scan.file_identity(captions_file)
                            or candidate.handoff_identity != meeting_scan.file_identity(
                                meeting_scan.recovery_handoff_path(candidate.audio_file))):
                        skipped += 1
                        continue
                except OSError:
                    skipped += 1
                    continue
                if _finish_interrupted_save(manager, candidate, saved_meetings):
                    skipped += 1
                    continue
                if candidate.has_existing_transcript:
                    placeholder_created = False
                    duration = candidate.duration
                elif candidate.transcript_identity is not None:
                    skipped += 1
                    continue
                else:
                    placeholder = (
                        meeting_norm.build_audio_only_transcript_placeholder(candidate.audio_file.name)
                        if candidate.audio_only is not None
                        else manager._build_pending_transcript_placeholder(candidate.audio_file.name)
                    )
                    opened = False
                    try:
                        with candidate.transcript_file.open('x', encoding='utf-8') as output:
                            opened = True
                            output.write(placeholder)
                    except Exception as e:
                        if opened:  # Only then the file is ours. A part of the note is no transcript.
                            try:
                                candidate.transcript_file.unlink(missing_ok=True)
                            except OSError:
                                pass
                        print(
                            f"Warning: Could not create placeholder transcript for {candidate.audio_file.name}: {e}",
                            file=sys.stderr,
                        )
                        skipped += 1
                        continue
                    placeholder_created = True
                    created_placeholders.append(candidate.transcript_file)
                    print(
                        f"Created pending transcript placeholder for {candidate.audio_file.name}",
                        file=sys.stderr,
                    )
                    duration = candidate.duration

                # An audio-only recording has no transcript even when its placeholder was
                # already written, and it must never look like it awaits transcription.
                audio_only = candidate.audio_only
                awaits_transcript = (placeholder_created or candidate.waits_for_transcript) and audio_only is None
                request = candidate.request if awaits_transcript else None
                labels = audio_only or {"language": "en", "model": "unknown"}
                if request is not None:
                    labels = {
                        "language": request["language"],
                        "model": request.get("modelId") or request.get("modelSize") or "unknown",
                    }
                # Another recording may have this ID: its file name gives the same time, or none.
                meeting_id = meeting_scan.free_scan_id(candidate.meeting_id, existing_ids, manager.recordings_dir)
                meeting = manager._build_direct_meeting_record(
                    meeting_id=meeting_id,
                    audio_path=str(path_to_store(manager, resolved_audio)),
                    transcript_path=str(path_to_store(manager, resolved_transcript)),
                    duration=duration,
                    language=labels["language"],
                    model=labels["model"],
                    title=candidate.title,
                    transcription_status=(
                        "failed" if audio_only else "pending" if awaits_transcript else "completed"
                    ),
                    transcription_error=(
                        meeting_norm.AUDIO_ONLY_TRANSCRIPTION_ERROR if audio_only else None
                    ),
                    transcription_result=None if awaits_transcript or audio_only else {
                        "schemaVersion": 1,
                        "engine": "unknown",
                    },
                )
                if candidate.started_at is not None:
                    meeting['date'] = candidate.started_at.isoformat()
                if request is not None:
                    meeting_norm.set_first_transcription_request(meeting, request)
                if not placeholder_created and candidate.matched_captions is not None:
                    meeting['captionsPath'] = str(path_to_store(manager, Path(candidate.matched_captions['path'])))
                    meeting['captionsSourceTranscriptHash'] = candidate.matched_captions['hash']
                existing_meetings.insert(0, meeting)
                existing_ids.add(meeting_id)
                existing_audio_names.add(Path(meeting['audioPath']).name)
                existing_stems.add(candidate.audio_file.stem)
                newly_added.append((candidate.audio_file, meeting))

            if newly_added:
                manager._save_meetings_unlocked(existing_meetings)
        except Exception:
            for placeholder_path in created_placeholders:
                try:
                    placeholder_path.unlink(missing_ok=True)
                except OSError:
                    pass
            raise

        for audio_file, meeting in newly_added:
            meeting_scan.remove_stored_handoff(audio_file, meeting)
            print(
                f"Added meeting from filesystem: {audio_file.name} (ID: {meeting['id']})",
                file=sys.stderr,
            )
        added += len(newly_added)
        known_audio_names = existing_audio_names
    return added, skipped, known_audio_names
