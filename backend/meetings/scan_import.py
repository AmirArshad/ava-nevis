"""Pure scan/import helpers for meeting recordings."""

from __future__ import annotations

import json
import math
import os
import re
import struct
import sys
import time
import wave
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Dict, Iterable, List, Optional, Set, Tuple

from filelock import FileLock, Timeout

from . import normalization as meeting_norm
from .capture_folders import (
    CAPTURE_CREATION_LOCK,
    CAPTURE_LOCK,
    CAPTURE_MANIFEST,
    empty_capture_folder,
    has_no_manifest,
    is_link,
    may_hold_audio,
    remove_emptied_capture_folder,
)
from .recently_deleted_io import copy_file_durable
from .recording_file_names import LONGEST_STAGED_WRITE, fits_on_disk, is_also_named, is_app_stem


@dataclass(frozen=True)
class ScanCandidate:
    audio_file: Path
    transcript_file: Path
    meeting_id: str
    title: str
    duration: float
    has_existing_transcript: bool
    waits_for_transcript: bool = False
    transcript_identity: object = None
    captions_identity: object = None
    matched_captions: Optional[Dict] = None
    handoff_identity: object = None
    audio_identity: object = None
    audio_only: Optional[Dict] = None
    request: Optional[Dict] = None
    started_at: Optional[datetime] = None


def file_identity(path: Path):
    """Snapshot a path without following links for inexpensive scan revalidation."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    return (info.st_dev, info.st_ino, info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def is_empty_file(path: Path) -> bool:
    try:
        return path.stat().st_size == 0
    except OSError:
        return False


HANDOFF_SUFFIX = ".recovery-request.json"


def recovery_handoff_path(audio_file: Path) -> Path:
    return audio_file.with_name(f"{audio_file.stem}{HANDOFF_SUFFIX}")


def _read_matching_handoff(audio_file: Path) -> Optional[Dict]:
    """Read the durable handoff only for its matching audio file."""
    handoff = recovery_handoff_path(audio_file)
    if handoff.is_symlink():
        return None
    try:
        payload = json.loads(handoff.read_text(encoding="utf-8"))
        if (not isinstance(payload, dict) or not isinstance(payload.get("audioPath"), str)
                or Path(payload["audioPath"]).resolve(strict=False) != audio_file.resolve(strict=False)):
            return None
        json.dumps(payload, ensure_ascii=False).encode("utf-8")  # Half a surrogate pair would fail every save.
        return payload
    except (OSError, ValueError, TypeError, RecursionError):
        return None


def recovery_handoff_duration(audio_file: Path) -> Optional[float]:
    """Read the durable recovery duration only for its matching audio file."""
    payload = _read_matching_handoff(audio_file)
    if payload is None:
        return None
    if not isinstance(payload.get("transcriptionSelection"), dict) and payload.get("audioOnly") is not True:
        return None
    duration = payload.get("duration")
    try:
        if (isinstance(duration, bool) or not isinstance(duration, (int, float))
                or not math.isfinite(duration) or duration <= 0):
            return None
        return float(duration)
    except OverflowError:
        return None


def audio_only_handoff(audio_file: Path) -> Optional[Dict]:
    """The labels for a recording the user chose to keep without a transcript, else None."""
    payload = _read_matching_handoff(audio_file)
    if payload is None or payload.get("audioOnly") is not True:
        return None
    selection = payload.get("transcriptionSelection")
    selection = selection if isinstance(selection, dict) else {}

    def label(*keys: str, default: str) -> str:
        return next((selection[key] for key in keys if isinstance(selection.get(key), str) and selection[key]), default)

    return {"language": label("language", default="en"), "model": label("modelId", "modelSize", default="unknown")}


def handoff_request(audio_file: Path) -> Optional[Dict]:
    """The engine and language the user chose for a recording that is to be transcribed, else None."""
    payload = _read_matching_handoff(audio_file)
    if payload is None or payload.get("audioOnly") is True:
        return None
    try:
        return meeting_norm.normalize_transcription_request(payload.get("transcriptionSelection"))
    except meeting_norm.TranscriptionMetadataError as exc:
        print(f"Warning: Ignoring the transcription request for {audio_file.name}: {exc}", file=sys.stderr)
        return None


def remove_stored_handoff(audio_file: Path, meeting: Dict) -> None:
    """Drop the handoff whose request History holds now. One that could not be used stays."""
    if meeting.get("transcriptionRequest") is None or handoff_request(audio_file) != meeting["transcriptionRequest"]:
        return
    try:
        recovery_handoff_path(audio_file).unlink(missing_ok=True)
    except OSError as exc:
        print(f"Warning: Could not remove {recovery_handoff_path(audio_file).name}: {exc}", file=sys.stderr)


def remove_stored_handoffs(recordings_dir: Path, meetings: List[Dict]) -> None:
    """Retry the removal for recordings in History, after a crash or a file lock prevented it."""
    waiting = {handoff.name for handoff in recordings_dir.glob(f"*{HANDOFF_SUFFIX}")}
    for meeting in meetings if waiting else ():
        if isinstance(meeting.get("audioPath"), str) and meeting["audioPath"]:
            audio_file = recordings_dir / Path(meeting["audioPath"]).name
            if recovery_handoff_path(audio_file).name in waiting:
                remove_stored_handoff(audio_file, meeting)


def remove_handoff(audio_file: Path) -> None:
    """Drop the handoff of an audio file that History has, or that is gone."""
    if _read_matching_handoff(audio_file) is None:
        return
    try:
        recovery_handoff_path(audio_file).unlink(missing_ok=True)
    except OSError as exc:
        print(f"Warning: Could not remove {recovery_handoff_path(audio_file).name}: {exc}", file=sys.stderr)


def cleanup_settled_handoffs(recordings_dir: Path, known_audio_names: set) -> None:
    """Remove the handoffs whose audio no longer exists under that name, and audio-only ones that History has.

    One whose capture is still there stays: without it the recording could not be saved again. One with a request that
    History does not hold stays too, see ``remove_stored_handoffs``.
    """
    from .saved_file_gone import may_need_its_handoff

    for handoff in recordings_dir.glob(f"*{HANDOFF_SUFFIX}"):
        stem = handoff.name[:-len(HANDOFF_SUFFIX)]
        audio_files = [recordings_dir / f"{stem}{suffix}" for suffix in (".opus", ".wav")]
        is_known = any(audio_file.name in known_audio_names for audio_file in audio_files)
        for audio_file in audio_files:
            if is_known:
                if audio_only_handoff(audio_file) is not None:
                    remove_handoff(audio_file)
            elif not audio_file.exists() and not may_need_its_handoff(recordings_dir, stem):
                remove_handoff(audio_file)


_OGG_OPUS_RATE = 48000.0
_OGG_HEAD_READ_BYTES = 4096
_OGG_MAX_PAGE_BYTES = 27 + 255 + 255 * 255


def _probe_ogg_opus_duration(audio_file: Path) -> Optional[float]:
    """Read duration for the single-stream Ogg Opus format written by FFmpeg."""
    try:
        with audio_file.open("rb") as handle:
            head = handle.read(_OGG_HEAD_READ_BYTES)
            if len(head) < 28 or head[0:4] != b"OggS" or head[4] != 0:
                return None
            if (head[5] & 0x02) == 0:
                return None
            page_segments = head[26]
            header_end = 27 + page_segments
            if len(head) < header_end + 19:
                return None
            payload_len = sum(head[27:header_end])
            if payload_len < 19 or len(head) < header_end + payload_len:
                return None
            if head[header_end : header_end + 8] != b"OpusHead":
                return None
            pre_skip = struct.unpack_from("<H", head, header_end + 10)[0]
            serial = struct.unpack_from("<I", head, 14)[0]

            handle.seek(0, 2)
            file_size = handle.tell()
            tail_start = max(0, file_size - _OGG_MAX_PAGE_BYTES)
            handle.seek(tail_start)
            tail = handle.read(file_size - tail_start)
    except (OSError, struct.error, ValueError):
        return None

    pos = len(tail)
    while True:
        idx = tail.rfind(b"OggS", 0, pos)
        if idx < 0:
            return None
        pos = idx
        if idx + 27 > len(tail) or tail[idx + 4] != 0:
            continue
        if not tail[idx + 5] & 0x04 or struct.unpack_from("<I", tail, idx + 14)[0] != serial:
            continue
        seg_count = tail[idx + 26]
        seg_end = idx + 27 + seg_count
        if seg_end > len(tail):
            continue
        body_len = sum(tail[idx + 27 : seg_end])
        if not body_len or seg_end + body_len != len(tail):
            continue
        granule = struct.unpack_from("<q", tail, idx + 6)[0]
        return (granule - pre_skip) / _OGG_OPUS_RATE if granule > pre_skip else None


def _probe_wav_duration(audio_file: Path) -> Optional[float]:
    """Read RIFF/WAVE PCM duration without spawning external tools."""
    try:
        with wave.open(str(audio_file), "rb") as wav_file:
            frames = wav_file.getnframes()
            rate = wav_file.getframerate()
        if frames <= 0 or rate <= 0:
            return None
        duration = float(frames) / float(rate)
        if math.isfinite(duration) and duration > 0:
            return duration
    except (OSError, EOFError, wave.Error, ValueError, OverflowError):
        return None
    return None


def probe_audio_duration_from_file(audio_file: Path) -> Optional[float]:
    """Probe positive finite audio duration from a local .opus or .wav file."""
    if audio_file.is_symlink():
        return None
    suffix = audio_file.suffix.lower()
    if suffix == ".opus":
        return _probe_ogg_opus_duration(audio_file)
    if suffix == ".wav":
        return _probe_wav_duration(audio_file)
    return None


@contextmanager
def scan_recovery_guard(manager):
    """Serialize slow recorder-temp recovery and filesystem scan preparation."""
    with manager._scan_recovery_thread_lock:
        with manager._scan_recovery_file_lock:
            yield


# Legacy recorder temps (pre-.pcm.tmp) plus the current non-scanned extension.
_LEGACY_TEMP_WAV_SUFFIXES = (".temp.wav", "_temp.wav")
_RECORDER_TEMP_PCM_SUFFIX = ".pcm.tmp"
_CAPTURE_SESSION_DIR_SUFFIX = ".capture"
_CAPTURE_SEGMENT_SUFFIX = ".pcm.part"
_RECOVERY_STAGING_SUFFIXES = (".recovering.opus", ".recovering.wav")

# RIFF/WAVE header is 44 bytes. Keep aligned with audio.recorder_temp_paths.
_MIN_RECOVERABLE_PCM_BYTES = 44
# PCM, 32-bit float, and either of them with a longer header.
_UNCOMPRESSED_WAV = (1, 3, 0xFFFE)
# How much shorter than its raw audio a finished file may be, as when a recording is saved.
_LENGTH_SLACK_SECONDS = 0.1


def recording_stem_from_audio_path(path: Path) -> str:
    """Return the meeting/recording stem, stripping recorder temp suffixes."""
    name = path.name
    lowered = name.lower()
    for suffix in (_RECORDER_TEMP_PCM_SUFFIX, *_LEGACY_TEMP_WAV_SUFFIXES):
        if lowered.endswith(suffix):
            return name[: -len(suffix)]
    return path.stem


def is_recorder_temp_audio_file(path: Path) -> bool:
    """True for recorder post-processing temps that must not be scan-imported as-is."""
    lowered = path.name.lower()
    return lowered.endswith(_RECORDER_TEMP_PCM_SUFFIX) or any(
        lowered.endswith(suffix) for suffix in _LEGACY_TEMP_WAV_SUFFIXES
    )


def is_capture_session_path(path: Path) -> bool:
    """True for durable capture-session dirs or files inside them / raw track segments."""
    lowered_name = path.name.lower()
    if lowered_name.endswith(_CAPTURE_SEGMENT_SUFFIX):
        return True
    if any(lowered_name.endswith(suffix) for suffix in _RECOVERY_STAGING_SUFFIXES):
        # Recovery staging must never be imported as a meeting.
        return True
    if path.is_dir() and lowered_name.endswith(_CAPTURE_SESSION_DIR_SUFFIX):
        return True
    for parent in path.parents:
        if parent.name.lower().endswith(_CAPTURE_SESSION_DIR_SUFFIX):
            return True
    return False


def has_sibling_capture_session(audio_file: Path) -> bool:
    """True when a root ``{stem}.opus/.wav`` still has a live ``{stem}.capture`` dir."""
    parent = audio_file.parent
    stem = audio_file.stem
    capture_dir = parent / f"{stem}{_CAPTURE_SESSION_DIR_SUFFIX}"
    if not capture_dir.is_dir():
        return False
    # Only block when a manifest exists — empty aborted dirs should not hide finals forever.
    manifest = capture_dir / "manifest.json"
    if not manifest.is_file():
        return False
    # Discarded (cancelled) captures are cleanup-only. A transcription selection
    # on that tombstone must not block a final or become an imported meeting.
    try:
        data = json.loads(manifest.read_text(encoding="utf-8"))
        if isinstance(data, dict) and (
            data.get("state") == "discarded"
            # Saved. The capture only stays for desktop audio that could not go into the file.
            or (data.get("state") == "complete" and data.get("keepDesktopTrack") is True)
        ):
            return False
    except (OSError, UnicodeError, json.JSONDecodeError, ValueError, TypeError):
        # Unreadable/corrupt: keep the existing conservative block.
        pass
    return True


def _remove_capture_if(session_dir: Path, may_go: Callable[[Path], bool]) -> bool:
    """Delete a capture folder when ``may_go`` says so while nothing else holds its lock."""
    if is_link(session_dir) or is_link(session_dir / CAPTURE_MANIFEST):
        return False
    lock = FileLock(str(session_dir / CAPTURE_LOCK))
    try:
        lock.acquire(timeout=0)
    except (Timeout, OSError, NotImplementedError):
        return False
    try:
        if is_link(session_dir / CAPTURE_MANIFEST) or not may_go(session_dir) or not empty_capture_folder(session_dir):
            return False
    except OSError:
        return False
    finally:
        lock.release()
    return remove_emptied_capture_folder(session_dir)


# How long a capture may wait for its audio while a person copies it back from a backup, manifest first.
_AUDIO_MAY_ARRIVE_SECONDS = 24 * 60 * 60


def _waits_for_its_audio(session_dir: Path) -> bool:
    """Whether the manifest came less than a day ago and names audio that is not there.

    A discard that could write no mark leaves the same, so nobody is told of it meanwhile. The time of
    change is that of this disk: a copy keeps the older time of modification.
    """
    manifest = session_dir / CAPTURE_MANIFEST
    data = json.loads(manifest.read_text(encoding="utf-8"))
    if data["state"] == "discarded" or not any(track["committedFrames"] for track in data["tracks"].values()):
        return False
    return time.time() - manifest.stat().st_ctime < _AUDIO_MAY_ARRIVE_SECONDS


def has_nothing_to_recover(session_dir: Path) -> bool:
    """A discarded capture, or one in which no track holds audio, committed or on disk.

    Anything that is not understood counts as audio.
    """
    try:
        manifest_path = session_dir / CAPTURE_MANIFEST
        if is_link(manifest_path):
            return False
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
        if data["state"] == "discarded":
            return True
        if data["state"] not in ("recording", "finalizing", "error"):
            return False
        counts = [track["committedFrames"] for track in data["tracks"].values()]
        if any(type(count) is not int for count in counts):
            return False
        own = (CAPTURE_MANIFEST, f"{CAPTURE_MANIFEST}.tmp", CAPTURE_LOCK)
        entries = list(session_dir.iterdir())
        # The manifest can name audio, and no file is there: a discard that could write no mark leaves this.
        if all(path.name in own for path in entries):
            return True
        if any(counts):
            return False
        return all(path.is_file() and path.stat().st_size == 0 for path in entries if path.name not in own)
    except (OSError, UnicodeError, ValueError, KeyError, TypeError, AttributeError):
        return False


def remove_capture_with_nothing_to_recover(session_dir: Path) -> bool:
    """True when the folder is gone. A recorder that still holds the capture keeps it."""
    return _remove_capture_if(
        session_dir, lambda folder: has_nothing_to_recover(folder) and not _waits_for_its_audio(folder))


def cleanup_discarded_capture_sessions(recordings_dir: Path) -> int:
    """Best-effort remove ``*.capture`` dirs that are discarded or hold no audio at all.

    Returns the number of directories removed. Safe to call from scan-import;
    never promotes audio.
    """
    if not recordings_dir.is_dir():
        return 0
    try:
        entries = list(recordings_dir.iterdir())
    except OSError:
        return 0
    return sum(
        remove_capture_with_nothing_to_recover(entry)
        for entry in entries
        if entry.name.lower().endswith(_CAPTURE_SESSION_DIR_SUFFIX)
        and not is_link(entry)
        and not is_link(entry / CAPTURE_MANIFEST)
        and (entry / CAPTURE_MANIFEST).is_file()
    )


def _is_empty_orphan(session_dir: Path) -> bool:
    return not is_link(session_dir) and has_no_manifest(session_dir) and not may_hold_audio(session_dir)


def cleanup_orphan_capture_sessions(recordings_dir: Path) -> int:
    """Best-effort remove ``*.capture`` dirs that have no ``manifest.json`` and no audio.

    One that may hold audio is kept: its manifest can be lost. It can also be the rest of a
    discarded recording, from a version that did not delete the manifest last. So it is never
    offered for recovery.

    A capture that a recorder is just creating looks the same: its folder exists before its lock
    and its manifest. The creation lock is held until both are there, so with that lock in hand a
    folder without a manifest and without audio is an orphan. While a recorder holds it, nothing is removed.

    Returns the number of directories removed. Never promotes audio.
    """
    if not recordings_dir.is_dir():
        return 0

    def orphans() -> List[Path]:
        return [
            entry for entry in recordings_dir.iterdir()
            if entry.name.lower().endswith(_CAPTURE_SESSION_DIR_SUFFIX) and entry.is_dir() and _is_empty_orphan(entry)
        ]

    try:
        if not orphans():
            return 0
        creation_lock = FileLock(str(recordings_dir / CAPTURE_CREATION_LOCK))
        creation_lock.acquire(timeout=0)
        try:
            return sum(_remove_capture_if(entry, _is_empty_orphan) for entry in orphans())
        finally:
            creation_lock.release()
    except (Timeout, OSError, NotImplementedError):
        return 0


def iter_recorder_temp_audio_files(recordings_dir: Path) -> List[Path]:
    """List leftover recorder temp PCM/WAV files in the recordings directory."""
    temps: List[Path] = []
    for path in recordings_dir.iterdir() if recordings_dir.is_dir() else []:
        if path.is_file() and is_recorder_temp_audio_file(path):
            temps.append(path)
    return sorted(temps, key=lambda item: item.name)


def _exists(path: Path) -> bool:
    """Whether the name is there. Raises when the disk cannot say, unlike ``Path.exists``."""
    try:
        path.lstat()
        return True
    except FileNotFoundError:
        return False


def _wav_lengths(audio_file: Path) -> Optional[Tuple[float, float]]:
    """The seconds that the header states, and those that the file really has from the start of the audio.

    None when the file cannot be read, or is no uncompressed WAV. The header can be older than the audio: the
    recorder that ended early did not write its last length.
    """
    try:
        with audio_file.open("rb") as handle:
            size = os.fstat(handle.fileno()).st_size
            head = handle.read(12)
            if head[:4] != b"RIFF" or head[8:] != b"WAVE":
                return None
            byte_rate = 0
            while True:
                name, length = struct.unpack("<4sI", handle.read(8))
                if name == b"data":
                    return (length / byte_rate, (size - handle.tell()) / byte_rate) if byte_rate else None
                start = handle.tell()
                if name == b"fmt ":
                    kind, channels, rate, stated, frame, bits = struct.unpack("<HHIIHH", handle.read(16))
                    if kind not in _UNCOMPRESSED_WAV or not stated or stated != rate * frame or frame != channels * bits // 8:
                        return None
                    byte_rate = stated
                handle.seek(start + length + length % 2)
    except (OSError, struct.error):
        return None


def _whole_length(audio_file: Path) -> Optional[float]:
    """The length in seconds, or None when it cannot be read or the file ends before it."""
    if audio_file.suffix.lower() != ".wav":
        return probe_audio_duration_from_file(audio_file)
    lengths = _wav_lengths(audio_file)
    return lengths[0] if lengths and 0 < lengths[0] <= lengths[1] else None


def _finished_audio_holds(stem: str, temp_path: Path, finished: Iterable[Path]) -> bool:
    """Whether raw audio may go because the finished recording has it all.

    Only the recorder's own names count: a person can have ``interview.wav`` and ``interview_temp.wav``.
    """
    if not is_app_stem(stem):
        return False
    raw = _wav_lengths(temp_path)
    if raw is None:
        return False
    lengths = [_whole_length(path) for path in finished]
    return any(length is not None and length >= raw[1] - _LENGTH_SLACK_SECONDS for length in lengths)


def recover_or_cleanup_recorder_temps(recordings_dir: Path) -> Dict[str, int]:
    """
    Recover orphaned recorder temps into scannable WAVs, or delete stale temps.

    Decision:
    - If a final ``.opus`` / ``.wav`` already exists for the same recording stem,
      delete the temp (cleanup after a successful compress that could not unlink).
      Only for a name that the recorder gives, and only when the final file is whole and
      not shorter than the audio in the temp. In any other case both files stay, also when a
      length is not known.
    - If the temp is truncated (≤ WAV header size), delete it — do not import junk.
    - Otherwise promote the temp to ``{stem}.wav`` so the next scan can import
      a kill-mid-compress recording instead of leaving it orphaned.

    Also sweeps discarded-marked ``*.capture`` dirs (cancel tombstones) and
    capture dirs without a manifest and without audio. One that holds audio stays.
    """
    discarded_cleaned = cleanup_discarded_capture_sessions(recordings_dir)
    orphan_cleaned = cleanup_orphan_capture_sessions(recordings_dir)

    recovered = 0
    cleaned = 0
    skipped = 0
    dropped = 0

    for temp_path in iter_recorder_temp_audio_files(recordings_dir):
        stem = recording_stem_from_audio_path(temp_path)
        if not stem:
            skipped += 1
            continue

        final_opus = recordings_dir / f"{stem}.opus"
        final_wav = recordings_dir / f"{stem}.wav"
        try:
            size = temp_path.stat().st_size
            is_finished = _exists(final_opus) or _exists(final_wav)
        except OSError as exc:
            skipped += 1
            print(f"Warning: Could not look at recorder temp {temp_path.name}: {exc}", file=sys.stderr)
            continue
        if is_finished:
            if not _finished_audio_holds(stem, temp_path, (final_opus, final_wav)):
                skipped += 1
                print(f"Kept {temp_path.name}: the file beside it does not surely hold its audio", file=sys.stderr)
                continue
            try:
                temp_path.unlink()
                cleaned += 1
                print(f"Removed stale recorder temp after final exists: {temp_path.name}", file=sys.stderr)
            except OSError as exc:
                skipped += 1
                print(f"Warning: Could not remove recorder temp {temp_path.name}: {exc}", file=sys.stderr)
            continue

        if size <= _MIN_RECOVERABLE_PCM_BYTES:
            try:
                temp_path.unlink()
                dropped += 1
                print(
                    f"Dropped truncated recorder temp ({size} bytes, "
                    f"need >{_MIN_RECOVERABLE_PCM_BYTES}): {temp_path.name}",
                    file=sys.stderr,
                )
            except OSError as exc:
                skipped += 1
                print(f"Warning: Could not remove truncated recorder temp {temp_path.name}: {exc}", file=sys.stderr)
            continue

        target_wav = final_wav
        try:
            temp_path.replace(target_wav)
            recovered += 1
            print(
                f"Recovered orphaned recorder temp as scannable WAV: {temp_path.name} -> {target_wav.name}",
                file=sys.stderr,
            )
        except OSError:
            try:
                # Whole on disk under another name first: a file with this name counts as the recording.
                copy_file_durable(temp_path, target_wav, compare=True)
                try:
                    temp_path.unlink()
                except OSError:
                    pass
                recovered += 1
                print(
                    f"Recovered orphaned recorder temp as scannable WAV: {temp_path.name} -> {target_wav.name}",
                    file=sys.stderr,
                )
            except OSError as exc:
                skipped += 1
                print(f"Warning: Could not recover recorder temp {temp_path.name}: {exc}", file=sys.stderr)

    return {
        "recovered": recovered,
        "cleaned": cleaned,
        "dropped": dropped,
        "skipped": skipped,
        "discardedCleaned": discarded_cleaned,
        "orphanCleaned": orphan_cleaned,
    }


SCANNED_SUFFIXES = (".opus", ".wav")


def has_long_name(audio_file: Path, has_transcript: bool) -> bool:
    """Whether the name leaves no room for the files that the app puts beside the audio."""
    longest = HANDOFF_SUFFIX if has_transcript else LONGEST_STAGED_WRITE
    return not fits_on_disk(f"{audio_file.stem}{longest}")


def select_scannable_audio_files(recordings_dir: Path) -> List[Path]:
    return select_scannable(recordings_dir.iterdir())


def select_scannable(audio_files: Iterable[Path]) -> List[Path]:
    """The audio files, one for each name. An ending in capitals counts on every system."""
    preferred_files = {}
    # A file with something in it first, then Opus, and of ``.wav`` and ``.WAV`` the usual spelling.
    found = sorted(
        (path for path in audio_files if path.suffix.lower() in SCANNED_SUFFIXES),
        key=lambda path: (not path.is_file() or is_empty_file(path), path.suffix.lower() != ".opus", path.suffix != path.suffix.lower(), path.name),
    )

    for audio_file in found:
        if is_recorder_temp_audio_file(audio_file):
            # Defense in depth for any legacy *.temp.wav that still matches *.wav.
            continue
        if is_capture_session_path(audio_file):
            # Durable capture dirs / raw track segments are never meetings.
            continue
        if has_sibling_capture_session(audio_file):
            # Crash-orphaned partial canonical finals must wait for recovery.
            continue

        stem = audio_file.stem
        current = preferred_files.get(stem)

        if current is None:
            preferred_files[stem] = audio_file
            continue

        if current.suffix.lower() == ".opus" and audio_file.suffix.lower() == ".wav" and not is_empty_file(audio_file):
            preferred_files[stem] = audio_file

    return sorted(preferred_files.values(), key=lambda item: item.name)


def transcript_candidate_for_audio(audio_file: Path) -> Path:
    """Return the canonical transcript beside an audio file.

    Unreferenced ``{stem}.transcript-{attemptId}.md`` sidecars are not candidates.
    """
    return audio_file.with_suffix('.md')


# The whole note, so that one with anything added to it still counts as a transcript. Keep in step with
# normalization.py, src/main-process/transcription-placeholder.js and src/main/recorder-service.js.
_AWAITING_NOTE = re.compile(
    r"# Recording Awaiting Transcription\n\n"
    r"(?:\*\*(?:File|Date|Duration):\*\* .*\n)+"
    r"\*\*Status:\*\* (?P<status>.+)\n\n"
    r"The recording was saved successfully, but a transcript is not available yet\.\n"
    r"(?:Use Retry transcription in|You can transcribe it from) AvaNevis.*\n"
    r"(?:\n\*\*Last error:\*\* .*\n)?"
)
_RECOVERED_NOTE = re.compile(
    r"# Recording (?:Saved Before Quit|Ended Early|Recovered After Unexpected Exit)\n\n"
    r"\*\*Date:\*\* .*\n\*\*Duration:\*\* .*\n\n"
    r"(?:Transcription was not completed because the app quit|Desktop audio was lost, so the recording ended early"
    r"|The recorder exited unexpectedly, but the audio file was recovered).*\n"
    r"Open (?:AvaNevis again|History) .*\n"
)


def missing_transcript_kind(text: str) -> Optional[str]:
    """``"waiting"`` or ``"audio-only"`` for the note the app leaves in place of a transcript, else None."""
    note = _AWAITING_NOTE.fullmatch(text)
    if note:
        return "audio-only" if note["status"] == "Saved without a transcript" else "waiting"
    return "waiting" if _RECOVERED_NOTE.fullmatch(text) else None


def extract_duration_seconds_from_transcript(content: str) -> float:
    """Parse Duration lines from AvaNevis transcript Markdown."""
    duration_match = re.search(r"\*\*Duration:\*\*\s*(\d+):(\d+):(\d+)", content)
    if duration_match:
        hours, mins, secs = map(int, duration_match.groups())
        return float(hours * 3600 + mins * 60 + secs)

    duration_match = re.search(r"\*\*Duration:\*\*\s*(\d+):(\d+)", content)
    if duration_match:
        mins, secs = map(int, duration_match.groups())
        return float(mins * 60 + secs)

    return 0.0


def extract_duration_from_transcript_file(transcript_file: Path) -> float:
    try:
        content = transcript_file.read_text(encoding="utf-8", errors="replace")
        return extract_duration_seconds_from_transcript(content)
    except Exception as exc:
        print(f"Warning: Could not extract duration from {transcript_file.name}: {exc}", file=sys.stderr)
        return 0.0


def recorder_file_local_start(filename_stem: str) -> Optional[datetime]:
    """When a ``recording_*`` file was started, in local time without a zone like every date in History.

    The recorder writes UTC into the file name.
    """
    match = re.match(r"recording_(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})", filename_stem)
    if not match:
        return None
    try:
        started = datetime.strptime(match.group(1), "%Y-%m-%dT%H-%M-%S").replace(tzinfo=timezone.utc)
        return started.astimezone().replace(tzinfo=None)
    except (ValueError, OSError, OverflowError):
        return None


def listed_stems(meetings: List[Dict]) -> Set[str]:
    """The names, without extension, of the audio and transcript files that History holds.

    Files that share such a name belong to one recording.
    """
    return {
        Path(meeting[key]).stem
        for meeting in meetings
        for key in ("audioPath", "transcriptPath")
        if isinstance(meeting.get(key), str) and meeting[key]
    }


def disk_takes_for_one_name(audio_file: Path, other_stem: str) -> bool:
    """Whether the disk finds ``audio_file`` under the other name too, so that their transcripts are one file."""
    return is_also_named(audio_file, f"{other_stem}{audio_file.suffix}")


def is_another_file(audio_file: Path, listed_stem: str, listed_audio_names: Set[str]) -> bool:
    """Whether a file that belongs to a listed recording is one of its own, with a name that differs only in case.

    Otherwise it has the listed name, or it is the listed file itself, renamed.
    """
    return listed_stem != audio_file.stem and audio_file.name.casefold() not in {
        name.casefold() for name in listed_audio_names
    }


class ListedStems:
    """The stems that History holds, asked with the disk's own idea of upper and lower case."""

    def __init__(self, stems: Iterable[str]):
        self._by_folded: Dict[str, Set[str]] = {}
        for stem in stems:
            self.add(stem)

    def add(self, stem: str) -> None:
        self._by_folded.setdefault(stem.casefold(), set()).add(stem)

    def find(self, audio_file: Path) -> Optional[str]:
        """The listed stem that the file belongs to: its own, or one that this disk takes for the same."""
        stems = self._by_folded.get(audio_file.stem.casefold(), set())
        if audio_file.stem in stems:
            return audio_file.stem
        return next((stem for stem in sorted(stems) if disk_takes_for_one_name(audio_file, stem)), None)


def free_scan_id(meeting_id: str, taken: Set[str], recordings_dir: Path) -> str:
    """The ID itself, or with a number when it is taken. An ID in the name of a waiting file stays free for it."""
    if meeting_id not in taken:
        return meeting_id
    base = "_".join(meeting_id.split("_")[:2])
    counter = 1
    while True:
        candidate = f"{base}_{counter}"
        if candidate not in taken and not any(
            (recordings_dir / f"meeting_{candidate}{suffix}").exists() for suffix in (".opus", ".wav")
        ):
            return candidate
        counter += 1


def parse_scan_meeting_id_and_title(
    filename_stem: str,
    *,
    now: Optional[datetime] = None,
) -> Tuple[str, str]:
    """
    Derive meeting id/title from a recording filename stem.

    Supports:
    - meeting_YYYYMMDD_HHMMSS[_N]
    - recording_* with ISO-like timestamp (UTC in the ID, local time in the title)
    - fallback to current timestamp
    """
    meeting_match = re.match(r"meeting_(\d{8}_\d{6}(?:_\d+)?)$", filename_stem)
    if meeting_match:
        meeting_id = meeting_match.group(1)
        try:
            parts = meeting_id.split("_")
            base_id = f"{parts[0]}_{parts[1]}" if len(parts) >= 2 else meeting_id
            dt = datetime.strptime(base_id, "%Y%m%d_%H%M%S")
            title = f"Recording {dt.strftime('%Y-%m-%d %H:%M')}"
        except ValueError:
            title = f"Recording {meeting_id}"
        return meeting_id, title

    recording_match = re.search(r"(\d{4}-\d{2}-\d{2})T(\d{2}-\d{2}-\d{2})", filename_stem)
    if recording_match:
        date_str, time_str = recording_match.groups()
        meeting_id = date_str.replace("-", "") + "_" + time_str.replace("-", "")
        local = recorder_file_local_start(filename_stem)
        title = f"Recording {local:%Y-%m-%d %H:%M:%S}" if local else f"Recording {date_str} {time_str.replace('-', ':')}"
        return meeting_id, title

    stamp = now or datetime.now()
    meeting_id = stamp.strftime("%Y%m%d_%H%M%S")
    title = f"Recording {filename_stem}"
    return meeting_id, title
