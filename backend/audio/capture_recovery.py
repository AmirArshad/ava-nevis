"""Discover and recover interrupted capture sessions (Task 10).

CLI:
  python -m audio.capture_recovery --recordings-dir <dir> --list
  python -m audio.capture_recovery --recordings-dir <dir> --ffmpeg <path> --recover <capture-dir>
      [--accept-missing-end <key> | --save-again]

Discovery deletes only what is discarded or holds no audio. Recovery acquires ``session.lock`` with ``timeout=0``,
marks the session ``finalizing``, and calls ``finalize_capture()``. Failure never
deletes capture files or a verified final output.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple, Union

from filelock import FileLock, Timeout

from meetings.capture_folders import is_link

from .capture_desktop_mix import (
    capture_must_be_kept,
    desktop_choice_is_unknown,
    desktop_goes_into_mix,
    segments_hold_committed_audio,
)
from .capture_manifest import (
    CAPTURE_DIR_SUFFIX,
    MANIFEST_FILENAME,
    MANIFEST_SCHEMA_VERSION,
    SESSION_LOCK_FILENAME,
    CaptureManifestCoordinator,
    CaptureManifestError,
    _replace_manifest_with_retry,
    is_discarded_manifest_data,
    validate_manifest_data,
    validate_started_at_iso,
)
from .capture_missing_end import MissingEnd, find_missing_end
from .compressor import look_at_finished_file
from .constants import (
    FINAL_CAPTURE_PCM_NAME,
    NORMALIZED_DESKTOP_NAME,
    NORMALIZED_MIC_NAME,
)
from .disk_sync import sync_finished_handle, sync_folder, sync_saved_file
from .recorder_stdout import app_is_gone
from .streaming_post_processor import (
    FinalizationError,
    remove_completed_capture,
    expected_output_duration_seconds,
    file_is_as_long_as_capture,
    finalize_capture,
    finished_file_may_be_replaced,
    probe_audio_duration_seconds,
)
from .whole_copy import STAGING_SUFFIXES, clear_staging_name

PathLike = Union[str, Path]


class CaptureRecoveryError(ValueError):
    """Invalid recovery path or discovery input."""


class CaptureNotFoundError(CaptureRecoveryError):
    """The named capture folder does not exist under the recordings root."""


class MissingEndError(CaptureRecoveryError):
    """Too much is missing at the end to save the recording without the choice of the person."""

    def __init__(self, missing: MissingEnd, *, changed: bool) -> None:
        super().__init__(
            "What is missing at the end is not what the choice was made for" if changed
            else "More than 5 seconds are missing at the end of the recording"
        )
        self.code = "END_MISSING_CHANGED" if changed else "END_MISSING"
        self.missing = missing


class SaveAgainError(CaptureRecoveryError):
    """The recording cannot be saved again, because its saved file is there or may be elsewhere."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _is_capture_dir_name(name: str) -> bool:
    return name.lower().endswith(CAPTURE_DIR_SUFFIX)


def resolve_recordings_root(recordings_dir: PathLike) -> Path:
    root = Path(recordings_dir).expanduser()
    try:
        resolved = root.resolve(strict=False)
    except OSError as exc:
        raise CaptureRecoveryError(f"Cannot resolve recordings directory: {exc}") from exc
    if not resolved.is_dir():
        raise CaptureRecoveryError(f"Recordings directory does not exist: {resolved}")
    return resolved


def resolve_capture_under_recordings(
    recordings_dir: PathLike,
    capture_dir: PathLike,
) -> Path:
    """Require a direct ``*.capture`` child under the resolved recordings root.

    Rejects symlink/junction escapes by comparing resolved parents.
    """
    root = resolve_recordings_root(recordings_dir)
    target = Path(capture_dir).expanduser()
    if is_link(target):
        raise CaptureRecoveryError(
            "Capture directory must be a direct child and must not be a link"
        )
    try:
        resolved = target.resolve(strict=False)
    except OSError as exc:
        raise CaptureRecoveryError(f"Cannot resolve capture directory: {exc}") from exc

    if not _is_capture_dir_name(resolved.name):
        raise CaptureRecoveryError(
            f"Recovery target must be a {CAPTURE_DIR_SUFFIX} directory: {resolved.name!r}"
        )
    if resolved.parent != root:
        raise CaptureRecoveryError(
            "Capture directory must be a direct child of the recordings root"
        )
    try:
        resolved.relative_to(root)
    except ValueError as exc:
        raise CaptureRecoveryError("Capture directory escapes the recordings root") from exc
    if not resolved.is_dir():
        if not resolved.exists() and not target.is_symlink():
            raise CaptureNotFoundError(f"Capture directory does not exist: {resolved}")
        raise CaptureRecoveryError(f"Capture directory does not exist: {resolved}")
    return resolved


def _approx_duration_seconds(data: Dict[str, Any]) -> Optional[float]:
    tracks = data.get("tracks") or {}
    best: Optional[float] = None
    for track in tracks.values():
        if not isinstance(track, dict):
            continue
        try:
            frames = int(track.get("committedFrames") or 0)
            rate = int(track.get("sampleRate") or 0)
        except (TypeError, ValueError):
            continue
        if frames <= 0 or rate <= 0:
            continue
        seconds = float(frames) / float(rate)
        if best is None or seconds > best:
            best = seconds
    return best


def _approx_bytes(session_dir: Path, data: Dict[str, Any]) -> Optional[int]:
    tracks = data.get("tracks") or {}
    total = 0
    saw_any = False
    for track in tracks.values():
        if not isinstance(track, dict):
            continue
        for name in track.get("segments") or []:
            if not isinstance(name, str) or not name:
                continue
            path = session_dir / name
            try:
                if path.is_file():
                    total += path.stat().st_size
                    saw_any = True
            except OSError:
                continue
    # Include known intermediate files when present (display only).
    for name in (NORMALIZED_MIC_NAME, NORMALIZED_DESKTOP_NAME, FINAL_CAPTURE_PCM_NAME):
        path = session_dir / name
        try:
            if path.is_file():
                total += path.stat().st_size
                saw_any = True
        except OSError:
            continue
    return total if saw_any else None


_WINDOWS_RESERVED_STEM_RE = re.compile(
    r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)",
    re.IGNORECASE,
)


def _safe_output_stem(stem: Any) -> str:
    """Require a basename-only stem that cannot escape the recordings root."""
    if not isinstance(stem, str) or not stem.strip():
        raise CaptureRecoveryError("Capture manifest missing outputStem")
    text = stem.strip()
    if (
        os.path.isabs(text)
        or "/" in text
        or "\\" in text
        or ".." in text
        or text in (".", "")
    ):
        raise CaptureRecoveryError(f"Unsafe outputStem: {stem!r}")
    # Keep aligned with capture_manifest._SAFE_RELATIVE_FILE_RE.
    if not re.match(r"^[A-Za-z0-9._-]+$", text):
        raise CaptureRecoveryError(f"Unsafe outputStem: {stem!r}")
    if _WINDOWS_RESERVED_STEM_RE.match(text):
        raise CaptureRecoveryError(f"Unsafe outputStem (Windows reserved): {stem!r}")
    return text


def _unlink_recovery_staging(root: Path, stem: str) -> None:
    """Best-effort sweep of leftover ``.recovering.*`` staging beside the root."""
    for suffix in STAGING_SUFFIXES:
        try:
            clear_staging_name(_resolve_output_beside_root(root, stem, suffix))
        except (CaptureRecoveryError, OSError):
            pass


def _resolve_output_beside_root(root: Path, stem: str, suffix: str) -> Path:
    """The file name itself in the resolved folder. A link under that name is never followed."""
    folder = root.resolve(strict=False)
    candidate = root / f"{stem}{suffix}"
    if candidate.parent.resolve(strict=False) != folder:
        raise CaptureRecoveryError("Resolved output path escapes the recordings root")
    return folder / candidate.name


def candidate_from_manifest(
    session_dir: Path,
    data: Dict[str, Any],
) -> Dict[str, Any]:
    candidate = {
        "captureDir": str(session_dir),
        "outputStem": data.get("outputStem") if isinstance(data.get("outputStem"), str) else None,
        "startedAtIso": validate_started_at_iso(data.get("startedAtIso")),
        "approxDurationSeconds": _approx_duration_seconds(data),
        "approxBytes": _approx_bytes(session_dir, data),
        "state": data.get("state") if isinstance(data.get("state"), str) else None,
    }
    missing = find_missing_end(session_dir, data)
    if missing is not None:
        candidate["missingEnd"] = missing.described
    candidate.update(_captured_choice(data))
    return candidate


def _captured_choice(data: Dict[str, Any], *, handoff: bool = False) -> Dict[str, Any]:
    """What the user chose at Record: audio only, or the request to transcribe with.

    An audio-only capture never reports a request, so nothing can stage one for it.
    """
    if data.get("audioOnly") is True:
        return {"audioOnly": True}
    selection = data.get("transcriptionSelection")
    if not isinstance(selection, dict):
        return {}
    return {"transcriptionSelection": selection, **({"recoveryHandoff": True} if handoff else {})}


def read_capture_manifest(session_dir: Path) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    """The manifest, or a short reason why it cannot be used: ``no-access``, ``damaged``,
    ``newer-version`` or ``invalid``. Both are None when there is no manifest.

    Takes no lock and changes nothing, so the caller finds out whether the capture is in use.
    """
    try:
        raw = (session_dir / MANIFEST_FILENAME).read_bytes()
    except FileNotFoundError:
        return None, None
    except OSError:
        return None, "no-access"
    try:
        data = json.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError):
        return None, "damaged"
    version = data.get("schemaVersion") if isinstance(data, dict) else None
    if type(version) is int and version > MANIFEST_SCHEMA_VERSION:
        return None, "newer-version"
    try:
        return validate_manifest_data(data), None
    except (CaptureManifestError, TypeError, ValueError):
        return None, "invalid"


def is_saved_without_its_desktop_audio(data: Dict[str, Any]) -> bool:
    """Its recording is saved. Only desktop audio that could not go into it is left here."""
    return data.get("state") == "complete" and capture_must_be_kept(data)


def find_recording_to_save_again(recordings_dir: PathLike, session_dir: Path, data: Dict[str, Any]) -> Any:
    """The ``LostFile`` of a saved recording whose file is certainly gone and whose raw audio is whole, or None."""
    from meetings.saved_file_gone import find_lost_file

    used = [data.get("primaryTrack") or "mic", *(["desktop"] if desktop_goes_into_mix(data) else [])]
    tracks = {name: track for name, track in (data.get("tracks") or {}).items() if name in used}
    if not any(int(track.get("committedFrames") or 0) > 0 for track in tracks.values()):
        return None
    if not segments_hold_committed_audio(session_dir, {"tracks": tracks}):
        return None
    return find_lost_file(Path(recordings_dir), data)


def has_no_saved_file_left(recordings_dir: PathLike, session_dir: Path, data: Dict[str, Any]) -> bool:
    """Whether a complete capture is no longer an interrupted one, because its saved file is not there.

    An earlier version left out the desktop audio of some captures. Those are still finished as before.
    """
    from meetings.saved_file_gone import has_lost_its_saved_file

    return has_lost_its_saved_file(Path(recordings_dir), data) and not (
        desktop_choice_is_unknown(data) and segments_hold_committed_audio(session_dir, data))


def _try_read_manifest_readonly(session_dir: Path) -> Optional[Dict[str, Any]]:
    """Acquire session.lock with timeout=0, validate, release. Skip if locked."""
    lock_path = session_dir / SESSION_LOCK_FILENAME
    manifest_path = session_dir / MANIFEST_FILENAME
    if is_link(manifest_path) or not manifest_path.is_file():
        return None

    lock = FileLock(str(lock_path))
    try:
        lock.acquire(timeout=0)
    except Timeout:
        return None

    try:
        return read_capture_manifest(session_dir)[0]
    finally:
        try:
            lock.release()
        except Exception:
            pass


def list_interrupted_captures(recordings_dir: PathLike) -> List[Dict[str, Any]]:
    """The recoverable ``*.capture`` sessions, see ``discover_captures``."""
    return discover_captures(recordings_dir)[0]


def discover_captures(recordings_dir: PathLike) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Discovery of recoverable ``*.capture`` sessions.

    Skips sessions whose ``session.lock`` cannot be acquired with ``timeout=0``.
    Orders valid candidates oldest-first by ``startedAtIso`` (nulls last).
    Also best-effort sweeps discarded sessions and folders without any audio (never promotes).
    A folder that holds audio but no manifest is neither removed nor offered.

    The second list holds the captures of saved recordings whose file is gone. They can be saved again.
    """
    from meetings.scan_import import has_nothing_to_recover

    root = resolve_recordings_root(recordings_dir)
    candidates: List[Dict[str, Any]] = []
    lost: List[Dict[str, Any]] = []

    # Sweep what can never become a recording: discarded sessions, sessions that ended before any
    # audio arrived, and folders without a manifest and without audio.
    try:
        from meetings.scan_import import cleanup_discarded_capture_sessions, cleanup_orphan_capture_sessions

        cleanup_discarded_capture_sessions(root)
        cleanup_orphan_capture_sessions(root)
    except Exception:
        pass

    try:
        entries = list(root.iterdir())
    except OSError as exc:
        raise CaptureRecoveryError(
            f"Cannot list recordings directory: {exc}"
        ) from exc

    for entry in entries:
        if is_link(entry) or not entry.is_dir() or not _is_capture_dir_name(entry.name):
            continue
        # Resolve each candidate; skip symlink/junction escapes.
        try:
            resolved = resolve_capture_under_recordings(root, entry)
        except CaptureRecoveryError:
            continue
        data = _try_read_manifest_readonly(resolved)
        if data is None:
            continue
        # Cancelled sessions are cleanup-only — never offer for recovery/promote.
        if is_discarded_manifest_data(data):
            continue
        if has_no_saved_file_left(recordings_dir, resolved, data):
            recording = find_recording_to_save_again(recordings_dir, resolved, data)
            if recording is not None:
                row = recording.row or {}
                title = row.get("title") if isinstance(row.get("title"), str) else None
                lost.append({**candidate_from_manifest(resolved, data), "meetingId": row.get("id"), "title": title})
            continue
        if is_saved_without_its_desktop_audio(data):
            continue
        if has_nothing_to_recover(resolved):
            continue  # The clean-up keeps it for a day, because its audio may still be copied back.
        # Complete sessions with a missing directory are already cleaned; a
        # remaining complete dir is still recoverable (idempotent finalize).
        candidates.append(candidate_from_manifest(resolved, data))

    def sort_key(item: Dict[str, Any]) -> Tuple[int, str]:
        iso = item.get("startedAtIso")
        if isinstance(iso, str) and iso:
            return (0, iso)
        return (1, item.get("captureDir") or "")

    candidates.sort(key=sort_key)
    lost.sort(key=sort_key)
    return candidates, lost


HANDOFF_SUFFIX = ".recovery-request.json"


def write_recovery_handoff(
    root: Path,
    stem: str,
    audio_path: str,
    duration: float,
    selection: Any,
    *,
    audio_only: bool = False,
) -> None:
    if not isinstance(selection, dict) and not audio_only:
        return
    target = _resolve_output_beside_root(root, stem, HANDOFF_SUFFIX)
    temporary = target.with_name(target.name + ".tmp")
    payload = {"audioPath": str(audio_path), "duration": duration}
    if isinstance(selection, dict):
        payload["transcriptionSelection"] = selection
    if audio_only:
        payload["audioOnly"] = True
    clear_staging_name(temporary)
    with temporary.open("w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False)
        handle.flush()
        sync_finished_handle(handle.fileno())
    _replace_manifest_with_retry(temporary, target)
    sync_folder(root)


def audio_only_handoff_hook(recorder: Any) -> Optional[Callable[[str, float], None]]:
    """``before_cleanup`` hook that keeps a live recorder's audio-only choice on disk.

    The manifest that carries the choice is deleted once the audio is final. Until History has the
    recording, this file is what stops a later scan from importing it as awaiting transcription.
    Saving the audio matters more, so a failed write never fails the stop.
    """
    if getattr(recorder, "audio_only", False) is not True:
        return None

    def write(audio_path: str, duration: float) -> None:
        try:
            audio = Path(audio_path).resolve(strict=False)
            write_recovery_handoff(
                audio.parent, audio.stem, str(audio), duration,
                getattr(recorder, "transcription_selection", None), audio_only=True,
            )
        except Exception as exc:  # noqa: BLE001 - best effort by design
            print(f"Warning: Could not record the audio-only choice: {exc}", file=sys.stderr)

    return write


def recorder_handoff_hook(recorder: Any) -> Callable[[str, float], None]:
    """``before_cleanup`` hook of a live recorder.

    With the app gone nothing receives the result, and the manifest that holds the user's choices
    is about to be deleted. The handoff then carries them to the next start. A failed write fails
    the save here, because the capture that stays is offered for recovery.
    """
    keep_audio_only_choice = audio_only_handoff_hook(recorder)

    def write(audio_path: str, duration: float) -> None:
        if app_is_gone():
            audio = Path(audio_path).resolve(strict=False)
            write_recovery_handoff(
                audio.parent, audio.stem, str(audio), duration,
                getattr(recorder, "transcription_selection", None),
                audio_only=getattr(recorder, "audio_only", False) is True,
            )
        elif keep_audio_only_choice is not None:
            keep_audio_only_choice(audio_path, duration)

    return write


def list_recovery_handoffs(recordings_dir: PathLike) -> List[Dict[str, Any]]:
    """Handoffs with a request that still has to be staged.

    Audio-only handoffs have nothing to stage. The History scan reads and removes those itself.
    """
    root = resolve_recordings_root(recordings_dir)
    handoffs = []
    for target in sorted(root.glob(f"*{HANDOFF_SUFFIX}")):
        try:
            if target.is_symlink():
                raise ValueError("Recovery handoff must not be a symlink")
            stem = _safe_output_stem(target.name[:-len(HANDOFF_SUFFIX)])
            payload = json.loads(target.read_text(encoding="utf-8"))
            if payload.get("audioOnly") is True:
                continue
            audio = Path(payload["audioPath"]).resolve(strict=False)
            if (audio.parent != root or audio.stem != stem or audio.suffix not in (".opus", ".wav")
                    or not audio.is_file() or not isinstance(payload.get("transcriptionSelection"), dict)):
                raise ValueError("Invalid recovery handoff")
            json.dumps(payload, ensure_ascii=False).encode("utf-8")  # Half a surrogate pair would fail the reply.
        except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError) as exc:
            # The others still have to be offered. This one stays where it is.
            print(f"Warning: Skipping invalid recovery handoff {target.name}: {exc}", file=sys.stderr)
            continue
        handoffs.append({**payload, "recoveryHandoff": True})
    return handoffs


def acknowledge_recovery_handoff(recordings_dir: PathLike, audio_path: str) -> None:
    from meeting_manager import MeetingManager

    root = resolve_recordings_root(recordings_dir)
    audio = Path(audio_path).resolve(strict=False)
    if audio.parent != root or audio.suffix not in (".opus", ".wav"):
        raise CaptureRecoveryError("Recovery audio must stay under recordings")
    target = _resolve_output_beside_root(root, _safe_output_stem(audio.stem), HANDOFF_SUFFIX)
    if not target.exists():
        return
    handoff = next((item for item in list_recovery_handoffs(root) if item["audioPath"] == str(audio)), None)
    if handoff is None:
        raise CaptureRecoveryError("Recovery handoff does not match the audio")
    manager = MeetingManager(recordings_dir=str(root))
    saved = next((meeting for meeting in manager.list_meetings()
                  if meeting.get("audioPath") == str(audio)), None)
    if not saved or saved.get("transcriptionRequest") != handoff["transcriptionSelection"]:
        raise CaptureRecoveryError("Recovered transcription request is not durable")
    target.unlink()


def _finish_discard(session_dir: Path) -> Dict[str, Any]:
    """Delete a discarded session, unless its recorder still holds it and deletes it itself."""
    from meetings.scan_import import remove_capture_with_nothing_to_recover

    return {
        "success": True,
        "cancelled": True,
        "captureDir": str(session_dir),
        "cleaned": remove_capture_with_nothing_to_recover(session_dir),
    }


def recover_capture(
    recordings_dir: PathLike,
    capture_dir: PathLike,
    ffmpeg_path: str = "ffmpeg",
    *,
    progress_callback=None,
    accepted_missing_end: Optional[str] = None,
    save_again: bool = False,
) -> Dict[str, Any]:
    """Finalize one capture directory under the recordings root.

    Never deletes capture files on failure. A verified final output path from a
    prior partial success is left untouched when finalization fails afterward.

    ``accepted_missing_end`` is the key of the loss that the person chose to save the recording without.
    With another loss, or without the choice, ``MissingEndError`` leaves the capture exactly as it is.

    ``save_again`` is the yes of the person to make the file of a saved recording anew. It does that only while
    that file is certainly gone, else ``SaveAgainError``.
    """
    root = resolve_recordings_root(recordings_dir)
    session_dir = resolve_capture_under_recordings(root, capture_dir)
    manifest_path = session_dir / MANIFEST_FILENAME
    if is_link(manifest_path):
        raise CaptureRecoveryError(f"Capture manifest must not be a link: {manifest_path}")
    if not manifest_path.is_file():
        raise CaptureRecoveryError(f"Missing capture manifest: {manifest_path}")

    ffmpeg_exe = ffmpeg_path or "ffmpeg"
    from meeting_manager import MeetingManager
    from meetings.saved_file_gone import find_saved_recording, has_its_request, put_audio_back_if_gone

    # Peek outputStem without holding the lock across finalize (finalize opens it).
    try:
        peek = json.loads(manifest_path.read_text(encoding="utf-8"))
        validate_manifest_data(peek)
        stem = _safe_output_stem(peek.get("outputStem"))
    except (OSError, json.JSONDecodeError, CaptureManifestError) as exc:
        raise CaptureRecoveryError(f"Invalid capture manifest: {exc}") from exc

    if is_discarded_manifest_data(peek):
        return _finish_discard(session_dir)
    if save_again:
        return _save_again(Path(recordings_dir), root, session_dir, peek, ffmpeg_exe, progress_callback)

    output_opus = _resolve_output_beside_root(root, stem, ".opus")
    output_wav = _resolve_output_beside_root(root, stem, ".wav")
    for candidate in (output_opus, output_wav):
        if is_link(candidate):
            # The app makes no links. What this one points at can be another recording.
            raise CaptureRecoveryError(f"{candidate.name} is a link. It and the captured audio are kept.")

    # If a verified, duration-complete final already exists, never overwrite it
    # with ffmpeg -y — and never delete the capture when the final is truncated.
    audio_only = peek.get("audioOnly") is True
    saved_row = find_saved_recording(Path(recordings_dir), peek)
    is_settled = has_its_request(saved_row)

    def tell_history(audio: str, duration: float) -> None:
        if saved_row is not None:
            put_audio_back_if_gone(MeetingManager(recordings_dir=str(recordings_dir)), saved_row, Path(audio))
        if is_settled:
            return
        write_recovery_handoff(root, stem, audio, duration, peek.get("transcriptionSelection"), audio_only=audio_only)

    choice = {} if is_settled else _captured_choice(peek, handoff=True)
    expected_duration = expected_output_duration_seconds(peek)
    preexisting_final: Optional[Path] = None
    preexisting_duration: Optional[float] = None
    kept_file: Optional[Path] = None
    # A capture that never said what to do with its desktop audio can have a file of an earlier
    # version beside it, saved without that audio. Such a file is made again.
    lacks_desktop = desktop_choice_is_unknown(peek)
    for candidate in (output_opus, output_wav):
        if not candidate.is_file():
            continue
        actual = probe_audio_duration_seconds(candidate, ffmpeg_exe)
        condition = look_at_finished_file(candidate, ffmpeg_exe)
        # Before "complete" a kill can have cut the file, and the raw audio is all still here.
        if not lacks_desktop and condition == "sound" and file_is_as_long_as_capture(
            session_dir, peek, actual, whole=peek["state"] != "complete"
        ):
            preexisting_final = candidate
            preexisting_duration = actual
            break
        raw_is_whole = segments_hold_committed_audio(session_dir, peek)
        is_named = peek["state"] == "complete" and candidate.name == peek.get("finalRelativePath")
        if is_named and not (lacks_desktop and raw_is_whole):
            continue  # finalize_capture judges this file, also one that an earlier version cut.
        # Raw audio that lost its end, or a track, can hold less than this file.
        if not (
            finished_file_may_be_replaced(condition, actual, expected_duration, lacks_desktop=lacks_desktop)
            and raw_is_whole
        ):
            kept_file = candidate

    if preexisting_final is not None:
        duration = float(preexisting_duration) if preexisting_duration is not None else 0.0
        try:
            coordinator = CaptureManifestCoordinator.open_existing(
                session_dir, lock_timeout=0
            )
        except Timeout as exc:
            raise CaptureRecoveryError(
                f"Capture session is locked (recording may still be active): {session_dir}"
            ) from exc
        if coordinator.state == "discarded":
            coordinator.close()
            return _finish_discard(session_dir)
        try:
            sync_saved_file(preexisting_final)
            try:
                tell_history(str(preexisting_final), duration)
                coordinator.set_final_relative_path(preexisting_final.name)
                coordinator.set_state("complete")
            except CaptureManifestError:
                pass
            session_path = coordinator.session_dir
            try:
                coordinator.close()
            except Exception:
                pass
            remove_completed_capture(session_path, peek)
            _unlink_recovery_staging(root, stem)
        finally:
            if not getattr(coordinator, "_closed", False):
                try:
                    coordinator.close()
                except Exception:
                    pass
        result = {
            "captureDir": str(session_dir),
            "audioPath": str(preexisting_final),
            "duration": duration,
        }
        result.update(choice)
        return result

    # Without all the raw audio nothing is made again: finalize_capture takes the file that a complete
    # capture names, or fails. So a file beside that one does not matter.
    named = root / str(peek.get("finalRelativePath") or "")
    only_judges = peek["state"] == "complete" and named in (output_opus, output_wav) and named.is_file() \
        and named != kept_file and not segments_hold_committed_audio(session_dir, peek)
    if kept_file is not None and not only_judges:
        raise FinalizationError(
            f"{kept_file.name} is longer than the captured audio, or it is not certain that it can be replaced. Both are kept.")

    missing = find_missing_end(session_dir, peek)
    if missing is not None and missing.key != accepted_missing_end:
        raise MissingEndError(missing, changed=accepted_missing_end is not None)

    # Stage to a non-meeting name so a failed compress cannot delete a sibling
    # final. Promote atomically inside finalize_capture before complete/cleanup.
    result = _finalize_staged(
        root, session_dir, stem,
        ffmpeg_path=ffmpeg_exe,
        progress_callback=progress_callback,
        promote_to_path=output_opus,
        accepted_lost_frames=missing.lost_frames if missing is not None else None,
        before_cleanup=tell_history,
    )
    recovered = {
        "captureDir": str(session_dir),
        "audioPath": result.final_path,
        "duration": float(result.duration),
    }
    recovered.update(choice)
    return recovered


def _finalize_staged(root: Path, session_dir: Path, stem: str, **options: Any) -> Any:
    """``finalize_capture`` with a staging file, of which nothing is left in the end."""
    staging_path = _resolve_output_beside_root(root, stem, ".recovering.opus")
    try:
        result = finalize_capture(session_dir / MANIFEST_FILENAME, staging_path, recovered=True, **options)
    except Timeout as exc:
        raise CaptureRecoveryError(
            f"Capture session is locked (recording may still be active): {session_dir}"
        ) from exc
    except FinalizationError:
        # Leave any pre-existing finals alone; remove failed staging only.
        _unlink_recovery_staging(root, stem)
        raise

    _unlink_recovery_staging(root, stem)
    return result


def _name_saved_file(session_dir: Path, name: str) -> None:
    """The manifest names the file before it is there, so that a save that is cut off is known by it."""
    try:
        coordinator = CaptureManifestCoordinator.open_existing(session_dir, lock_timeout=0)
    except Timeout as exc:
        raise CaptureRecoveryError(
            f"Capture session is locked (recording may still be active): {session_dir}"
        ) from exc
    try:
        coordinator.set_final_relative_path(name)
    finally:
        coordinator.close()


def _save_again(
    recordings_dir: Path, root: Path, session_dir: Path, data: Dict[str, Any], ffmpeg_exe: str, progress_callback: Any,
) -> Dict[str, Any]:
    """Make the file of a saved recording anew. History keeps its one entry, with everything in it."""
    from meeting_manager import MeetingManager
    from meetings.saved_file_gone import has_lost_its_saved_file, put_audio_back

    lost = find_recording_to_save_again(recordings_dir, session_dir, data)
    if lost is None:
        if not has_lost_its_saved_file(root, data):
            raise SaveAgainError("SAVED_FILE_FOUND", "The saved file is there, so nothing was replaced")
        raise SaveAgainError("SAVE_AGAIN_NOT_POSSIBLE", "It is not certain that the saved file is lost")
    stem = _safe_output_stem(data["outputStem"])
    target = _resolve_output_beside_root(root, _safe_output_stem(lost.stem), ".opus")
    if data["finalRelativePath"] != target.name:
        _name_saved_file(session_dir, target.name)
    selection = data.get("transcriptionSelection")

    def tell_history(audio: str, duration: float) -> None:
        if lost.row is not None:
            # Its transcript, or the request that History holds, stays. A handoff could put the old one back.
            put_audio_back(MeetingManager(recordings_dir=str(recordings_dir)), lost, Path(audio))
        else:
            write_recovery_handoff(root, lost.stem, audio, duration, selection,
                                   audio_only=data.get("audioOnly") is True)

    try:
        result = _finalize_staged(
            root, session_dir, stem, ffmpeg_path=ffmpeg_exe, progress_callback=progress_callback,
            promote_to_path=target, saves_again=True, before_cleanup=tell_history,
        )
    except FinalizationError as exc:
        if isinstance(exc.__cause__, FileExistsError):
            raise SaveAgainError("SAVED_FILE_FOUND", "The saved file came back, so nothing was replaced") from exc
        raise
    saved = {"captureDir": str(session_dir), "audioPath": result.final_path, "duration": float(result.duration)}
    if lost.row is None:
        saved.update(_captured_choice(data, handoff=True))
    return saved


def recover_captures(
    recordings_dir: PathLike,
    capture_dirs: List[PathLike],
    ffmpeg_path: str = "ffmpeg",
    accepted_missing_end: Optional[str] = None,
    save_again: bool = False,
) -> Dict[str, Any]:
    recovered: List[Dict[str, Any]] = []
    failed: List[Dict[str, Any]] = []
    for capture_dir in capture_dirs:
        try:
            item = recover_capture(
                recordings_dir, capture_dir, ffmpeg_path=ffmpeg_path, accepted_missing_end=accepted_missing_end,
                save_again=save_again)
            recovered.append(item)
        except (CaptureRecoveryError, FinalizationError, Timeout, OSError) as exc:
            code = "RECOVERY_FAILED"
            if isinstance(exc, Timeout):
                code = "SESSION_LOCKED"
            elif isinstance(exc, CaptureNotFoundError):
                code = "CAPTURE_NOT_FOUND"
            elif isinstance(exc, (MissingEndError, SaveAgainError)):
                code = exc.code
            elif isinstance(exc, CaptureRecoveryError):
                if "locked (recording may still be active)" in str(exc).lower():
                    code = "SESSION_LOCKED"
                else:
                    code = "INVALID_CAPTURE"
            failed.append(
                {
                    "captureDir": str(capture_dir),
                    "code": code,
                    "message": str(exc),
                    **({"missingEnd": exc.missing.described} if isinstance(exc, MissingEndError) else {}),
                }
            )
    return {
        "success": len(failed) == 0,
        "recovered": recovered,
        "failed": failed,
    }


def _emit_json(payload: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Interrupted capture discovery and recovery")
    parser.add_argument("--recordings-dir", required=True, help="Recordings directory")
    parser.add_argument("--ffmpeg", default="ffmpeg", help="Path to ffmpeg executable")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--list", action="store_true", help="List recoverable captures (read-only)")
    group.add_argument(
        "--recover",
        metavar="CAPTURE_DIR",
        help="Recover one capture directory under the recordings root",
    )
    group.add_argument("--ack-handoff", metavar="AUDIO_PATH", help="Acknowledge a durably staged recovery request")
    parser.add_argument("--accept-missing-end", metavar="KEY",
                        help="With --recover: save the capture although this end is missing")
    parser.add_argument("--save-again", action="store_true",
                        help="With --recover: make the file of a saved recording anew, because it is gone")
    args = parser.parse_args(argv)

    try:
        if args.list:
            candidates, lost = discover_captures(args.recordings_dir)
            _emit_json({"success": True, "candidates": candidates, "savedFileGone": lost,
                        "handoffs": list_recovery_handoffs(args.recordings_dir)})
            return 0

        if args.ack_handoff:
            acknowledge_recovery_handoff(args.recordings_dir, args.ack_handoff)
            _emit_json({"success": True})
            return 0

        result = recover_captures(
            args.recordings_dir,
            [args.recover],
            ffmpeg_path=args.ffmpeg,
            accepted_missing_end=args.accept_missing_end,
            save_again=args.save_again,
        )
        _emit_json(result)
        return 0 if result["success"] else 1
    except CaptureRecoveryError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        _emit_json(
            {
                "success": False,
                "recovered": [],
                "failed": [{
                    "captureDir": args.recover,
                    "code": "CAPTURE_NOT_FOUND" if isinstance(exc, CaptureNotFoundError) else "INVALID_CAPTURE",
                    "message": str(exc),
                }],
            }
            if args.recover
            else {"success": False, "candidates": [], "error": str(exc)}
        )
        return 1
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        _emit_json(
            {
                "success": False,
                "recovered": [],
                "failed": [
                    {
                        "captureDir": args.recover if args.recover else None,
                        "code": "RECOVERY_FAILED",
                        "message": str(exc),
                    }
                ],
            }
            if args.recover
            else {"success": False, "candidates": [], "error": str(exc)}
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
