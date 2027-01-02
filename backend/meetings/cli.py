"""Command line of the meeting manager.

``meeting_manager`` passes its class and its "not given" marker in. Importing it here would
load a second copy when it runs as the main module, with a marker of its own.
"""

import errno
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from . import normalization as meeting_norm

_VALID_TRANSCRIPTION_STATUSES = meeting_norm.VALID_TRANSCRIPTION_STATUSES
_TRANSCRIPTION_DEVICE_CLI_CHOICES = meeting_norm.TRANSCRIPTION_DEVICE_CLI_CHOICES


def _build_parser():
    """The commands and their options."""
    import argparse

    parser = argparse.ArgumentParser(prog="meeting_manager", description="Meeting Manager CLI")
    parser.add_argument('--recordings-dir', default='recordings', help='Recordings directory path')
    subparsers = parser.add_subparsers(dest='command', help='Command to execute')

    # List meetings
    subparsers.add_parser('list', help='List all meetings')

    # Scan and sync recordings
    subparsers.add_parser('scan', help='Scan recordings directory and add missing meetings to database')

    # What needs the user's attention. Changes nothing.
    subparsers.add_parser('attention', help='Say what in the recordings folder needs attention, without changing it')

    # Get meeting
    get_parser = subparsers.add_parser('get', help='Get meeting details')
    get_parser.add_argument('id', help='Meeting ID')
    get_parser.add_argument('--with-replacement', action='store_true', help='Also say what a new transcript would remove')
    get_parser.add_argument('--no-transcript', action='store_true', help='Omit transcript body from output')
    get_parser.add_argument('--no-summary', action='store_true', help='Omit summary body from output')
    get_parser.add_argument('--no-captions', action='store_true', help='Omit caption inspection from output')
    get_parser.add_argument('--no-text-language', action='store_true', help='Omit transcript text language detection')

    # Delete meeting
    delete_parser = subparsers.add_parser('delete', help='Delete meeting')
    delete_parser.add_argument('id', help='Meeting ID')

    # Recently Deleted. Each prints one object, also for a refusal.
    subparsers.add_parser('list-recently-deleted', help='List the deleted recordings that are kept, without changing anything')
    restore_parser = subparsers.add_parser('restore-recently-deleted', help='Put a deleted recording back into History')
    restore_parser.add_argument('token')
    remove_parser = subparsers.add_parser('delete-recently-deleted', help='Delete exactly these permanently')
    remove_parser.add_argument('tokens', nargs='+', metavar='token')
    subparsers.add_parser('settle-recently-deleted', help='Finish or undo a delete or restore that was cut off')
    subparsers.add_parser('check-recently-deleted', help='Delete permanently what is past its time')

    # Update meeting (rename, tag, etc.)
    update_parser = subparsers.add_parser('update', help='Update meeting metadata')
    update_parser.add_argument('id', help='Meeting ID')
    update_parser.add_argument('--title', help='New display title')
    update_parser.add_argument('--tag', help='Canonical recording tag')
    update_parser.add_argument('--clear-tag', action='store_true', help='Clear recording tag')
    update_parser.add_argument('--speaker-names-json', help='Speaker name patch as JSON')
    update_parser.add_argument('--expected-source-transcript-hash', help='Reject speaker edits for a replaced transcript')
    update_parser.add_argument('--expected-transcription-attempt-id', help='Reject speaker edits and a language doubt for a replaced transcription attempt')
    update_parser.add_argument('--language-doubt', choices=('yes', 'no'), help='Whether the transcript of the expected attempt may be in another language')

    update_transcription_parser = subparsers.add_parser('update-transcription', help='Update transcription metadata for a meeting')
    update_transcription_parser.add_argument('id', help='Meeting ID')
    update_transcription_parser.add_argument('--status', choices=sorted(_VALID_TRANSCRIPTION_STATUSES), help='Transcription status')
    update_transcription_parser.add_argument('--error', help='Sanitized transcription error')
    update_transcription_parser.add_argument('--clear-error', action='store_true', help='Clear transcription error')
    update_transcription_parser.add_argument('--language', help='Updated language code')
    update_transcription_parser.add_argument('--model', help='Updated model name')
    update_transcription_parser.add_argument('--duration', type=float, help='Updated duration in seconds')
    update_transcription_parser.add_argument(
        '--device',
        choices=_TRANSCRIPTION_DEVICE_CLI_CHOICES,
        help='Resolved transcription device (metal accepted as mps alias)',
    )
    update_transcription_parser.add_argument('--compute-type', help='Resolved transcription compute type')

    update_ai_parser = subparsers.add_parser('update-ai', help='Update derived local AI metadata')
    update_ai_parser.add_argument('id', help='Meeting ID')
    update_ai_parser.add_argument('--diarization-json', help='Diarization metadata JSON object')
    update_ai_parser.add_argument('--summary-json', help='Summary metadata JSON object')
    update_ai_parser.add_argument('--clear-diarization', action='store_true', help='Remove diarization metadata')
    update_ai_parser.add_argument('--clear-summary', action='store_true', help='Remove summary metadata')

    exclude_parser = subparsers.add_parser(
        'exclude-incomplete-transcription',
        help='Mark a pending meeting failed when its transcription request was not stored',
    )
    exclude_parser.add_argument('id', help='Meeting ID')

    stage_parser = subparsers.add_parser('stage-transcription-request', help='Persist a transcription attempt without changing completed output')
    stage_parser.add_argument('id', help='Meeting ID')
    stage_parser.add_argument('--request-json', required=True, help='Bounded transcription request JSON')
    stage_parser.add_argument('--cancel-generation', type=int, default=0)
    stage_parser.add_argument('--delete-generation', type=int, default=0)

    fail_parser = subparsers.add_parser('fail-transcription-attempt', help='Record a failed attempt and keep completed output')
    fail_parser.add_argument('id', help='Meeting ID')
    fail_parser.add_argument('--attempt-id', required=True)
    fail_parser.add_argument('--error', required=True)

    commit_parser = subparsers.add_parser('commit-transcription-attempt', help='Commit a candidate transcript after the attempt is still current')
    commit_parser.add_argument('id', help='Meeting ID')
    commit_parser.add_argument('--attempt-id', required=True)
    commit_parser.add_argument('--candidate', required=True)
    commit_parser.add_argument('--captions-candidate', default=None)
    commit_parser.add_argument('--result-json', required=True)
    commit_parser.add_argument('--cancel-generation', type=int, required=True)
    commit_parser.add_argument('--delete-generation', type=int, required=True)
    commit_parser.add_argument('--replacement-stamp', default=None, help='What the user agreed to lose, from get --with-replacement')

    # Add meeting (for testing)
    add_parser = subparsers.add_parser('add', help='Add meeting')
    add_parser.add_argument('--audio', required=True, help='Audio file path')
    add_parser.add_argument('--transcript', required=True, help='Transcript file path')
    add_parser.add_argument('--duration', type=float, required=True, help='Duration in seconds')
    add_parser.add_argument('--duration-measured', action='store_true', help='The app measured the duration in the finished sound')
    add_parser.add_argument('--language', default='en', help='Language code')
    add_parser.add_argument('--model', default='base', help='Model size')
    add_parser.add_argument('--title', help='Custom title')
    add_parser.add_argument('--tag', help='Canonical recording tag')
    add_parser.add_argument('--transcription-status', choices=sorted(_VALID_TRANSCRIPTION_STATUSES), default='completed', help='Transcription status')
    add_parser.add_argument('--transcription-error', help='Sanitized transcription error')
    add_parser.add_argument(
        '--transcription-device',
        choices=_TRANSCRIPTION_DEVICE_CLI_CHOICES,
        help='Resolved transcription device (metal accepted as mps alias)',
    )
    add_parser.add_argument('--transcription-compute-type', help='Resolved transcription compute type')
    add_parser.add_argument('--request-json', help='Bounded transcription request stored with the new meeting')
    return parser


def _run_list(_args, manager):
    meetings = manager.list_meetings()
    print(json.dumps(meetings, indent=2))


def _run_scan(_args, manager):
    result = manager.scan_and_sync_recordings()
    left_out = vars(manager).get("scan_left_out")
    if left_out is not None:
        result = {**result, "leftOut": left_out}
    print(json.dumps(result, indent=2))


def _run_attention(args):
    from .attention import library_attention

    print(json.dumps(library_attention(Path(args.recordings_dir), datetime.now(timezone.utc))))


def _run_get(args, manager):
    kwargs = {"with_replacement": args.with_replacement}
    if args.no_transcript:
        kwargs["include_transcript"] = False
    if args.no_summary:
        kwargs["include_summary"] = False
    if args.no_captions:
        kwargs["include_captions"] = False
    if args.no_text_language:
        kwargs["include_text_language"] = False
    meeting = manager.get_meeting(args.id, **kwargs)
    if meeting:
        print(json.dumps(meeting, indent=2))
    else:
        print(f"Meeting not found: {args.id}", file=sys.stderr)
        sys.exit(1)


def _run_delete(args, manager):
    outcome = manager.delete_recording(args.id)
    if outcome is not None:
        print(json.dumps(outcome))
    else:
        print(f"Meeting not found: {args.id}", file=sys.stderr)
        sys.exit(1)


def _run_list_recently_deleted(args):
    from .recently_deleted import folder_beside, list_recently_deleted

    recordings_dir = Path(args.recordings_dir)
    print(json.dumps(list_recently_deleted(folder_beside(recordings_dir), recordings_dir)))


def _run_update(args, manager, _UNSET):
    tag_arg = None if args.clear_tag else (args.tag if args.tag is not None else _UNSET)
    try:
        names_arg = json.loads(args.speaker_names_json) if args.speaker_names_json is not None else _UNSET
        meeting = manager.update_meeting(args.id, title=args.title, tag=tag_arg, speaker_names=names_arg, expected_source_transcript_hash=args.expected_source_transcript_hash, expected_transcription_attempt_id=args.expected_transcription_attempt_id, language_doubt=_UNSET if args.language_doubt is None else args.language_doubt == 'yes')
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
    if meeting:
        print(json.dumps(meeting, indent=2))
    else:
        print(f"Meeting not found: {args.id}", file=sys.stderr)
        sys.exit(1)


def _run_exclude_incomplete_transcription(args, manager):
    meeting = manager.exclude_incomplete_transcription(args.id)
    if meeting:
        print(json.dumps(meeting, indent=2))
    else:
        print(f"Meeting not found: {args.id}", file=sys.stderr)
        sys.exit(1)


def _run_stage_transcription_request(args, manager):
    try:
        request = json.loads(args.request_json)
        meeting = manager.stage_transcription_request(
            args.id,
            request,
            cancel_generation=args.cancel_generation,
            delete_generation=args.delete_generation,
        )
    except (json.JSONDecodeError, meeting_norm.TranscriptionMetadataError) as exc:
        print(getattr(exc, 'code', 'INVALID_TRANSCRIPTION_REQUEST'), file=sys.stderr)
        sys.exit(1)
    if meeting:
        print(json.dumps(meeting, indent=2))
    else:
        print(f"Meeting not found: {args.id}", file=sys.stderr)
        sys.exit(1)


def _run_fail_transcription_attempt(args, manager):
    try:
        meeting = manager.fail_transcription_attempt(args.id, args.attempt_id, args.error)
    except meeting_norm.TranscriptionMetadataError as exc:
        print(exc.code, file=sys.stderr)
        sys.exit(1)
    if meeting:
        print(json.dumps(meeting, indent=2))
    else:
        print(f"Meeting not found: {args.id}", file=sys.stderr)
        sys.exit(1)


def _run_commit_transcription_attempt(args, manager):
    try:
        result = json.loads(args.result_json)
        meeting = manager.commit_transcription_attempt(
            args.id,
            attempt_id=args.attempt_id,
            candidate_path=args.candidate,
            result=result,
            cancel_generation=args.cancel_generation,
            delete_generation=args.delete_generation,
            captions_candidate_path=args.captions_candidate,
            replacement_stamp=args.replacement_stamp,
        )
    except (json.JSONDecodeError, meeting_norm.TranscriptionMetadataError) as exc:
        print(getattr(exc, 'code', 'INVALID_TRANSCRIPTION_RESULT'), file=sys.stderr)
        sys.exit(1)
    if meeting:
        print(json.dumps(meeting, indent=2))
    else:
        print(f"Meeting not found: {args.id}", file=sys.stderr)
        sys.exit(1)


def _run_update_transcription(args, manager):
    meeting = manager.update_transcription(
        args.id,
        status=args.status,
        error=args.error,
        clear_error=args.clear_error,
        language=args.language,
        model=args.model,
        duration=args.duration,
        device=args.device,
        compute_type=args.compute_type,
    )
    if meeting:
        print(json.dumps(meeting, indent=2))
    else:
        print(f"Meeting not found: {args.id}", file=sys.stderr)
        sys.exit(1)


def _run_update_ai(args, manager, _UNSET):
    diarization_metadata = None if args.clear_diarization else meeting_norm.parse_metadata(
        args.diarization_json,
        'diarization',
        unset=_UNSET,
    )
    summary_metadata = None if args.clear_summary else meeting_norm.parse_metadata(
        args.summary_json,
        'summary',
        unset=_UNSET,
    )
    meeting = manager.update_meeting_ai(
        args.id,
        diarization=diarization_metadata,
        summary=summary_metadata,
    )
    if meeting:
        print(json.dumps(meeting, indent=2))
    else:
        print(f"Meeting not found: {args.id}", file=sys.stderr)
        sys.exit(1)


def _run_add(args, manager):
    request = None
    if getattr(args, 'request_json', None):
        try:
            request = json.loads(args.request_json)
        except json.JSONDecodeError:
            print('INVALID_TRANSCRIPTION_REQUEST', file=sys.stderr)
            sys.exit(1)
    try:
        meeting = manager.add_meeting(
            audio_path=args.audio,
            transcript_path=args.transcript,
            duration=args.duration,
            language=args.language,
            model=args.model,
            title=args.title,
            tag=args.tag,
            transcription_status=args.transcription_status,
            transcription_error=args.transcription_error,
            transcription_device=args.transcription_device,
            transcription_compute_type=args.transcription_compute_type,
            transcription_request=request,
            duration_measured=args.duration_measured,
        )
    except (meeting_norm.TranscriptionMetadataError, ValueError) as exc:
        print(getattr(exc, 'code', None) or str(exc), file=sys.stderr)
        sys.exit(1)
    except OSError as exc:
        if exc.errno not in (errno.ENOSPC, errno.EDQUOT):
            raise
        print('MEETING_STORAGE_FULL', file=sys.stderr)
        sys.exit(1)
    print(json.dumps(meeting, indent=2))


def main(MeetingManager, _UNSET):
    """CLI for testing meeting manager."""
    parser = _build_parser()
    args = parser.parse_args()

    if args.command == 'attention':
        # A manager writes the list of recordings when it is missing.
        _run_attention(args)
        return
    if args.command == 'list-recently-deleted':
        _run_list_recently_deleted(args)
        return

    manager = MeetingManager(recordings_dir=args.recordings_dir)

    if args.command == 'list':
        _run_list(args, manager)

    elif args.command == 'scan':
        _run_scan(args, manager)

    elif args.command == 'get':
        _run_get(args, manager)

    elif args.command == 'delete':
        _run_delete(args, manager)

    elif args.command == 'restore-recently-deleted':
        print(json.dumps(manager.restore_recently_deleted(args.token)))

    elif args.command == 'delete-recently-deleted':
        print(json.dumps(manager.delete_recently_deleted(args.tokens)))

    elif args.command == 'settle-recently-deleted':
        print(json.dumps(manager.settle_recently_deleted()))

    elif args.command == 'check-recently-deleted':
        print(json.dumps(manager.check_recently_deleted()))

    elif args.command == 'update':
        _run_update(args, manager, _UNSET)

    elif args.command == 'exclude-incomplete-transcription':
        _run_exclude_incomplete_transcription(args, manager)

    elif args.command == 'stage-transcription-request':
        _run_stage_transcription_request(args, manager)

    elif args.command == 'fail-transcription-attempt':
        _run_fail_transcription_attempt(args, manager)

    elif args.command == 'commit-transcription-attempt':
        _run_commit_transcription_attempt(args, manager)

    elif args.command == 'update-transcription':
        _run_update_transcription(args, manager)

    elif args.command == 'update-ai':
        _run_update_ai(args, manager, _UNSET)

    elif args.command == 'add':
        _run_add(args, manager)

    else:
        parser.print_help()
        sys.exit(1)
