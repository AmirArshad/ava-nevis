"""Versioned atomic capture-session manifests for durable track spools.

Schema version 1 stores explicit UTC ``startedAtIso`` alongside
``startedAtMonotonicNs``. Session directories are ``{output_stem}.capture`` and
must never be scan-imported as meeting audio.
"""

from __future__ import annotations

import copy
from contextlib import contextmanager
import json
import os
import re
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, Optional, Union

from filelock import FileLock, Timeout

from meetings.capture_folders import (
    CAPTURE_CREATION_LOCK,
    empty_capture_folder,
    is_link,
    remove_emptied_capture_folder,
)
from meetings.normalization import TranscriptionMetadataError, normalize_transcription_request

from .disk_sync import sync_handle

PathLike = Union[str, Path]

MANIFEST_SCHEMA_VERSION = 1
MANIFEST_FILENAME = "manifest.json"
SESSION_LOCK_FILENAME = "session.lock"
CAPTURE_DIR_SUFFIX = ".capture"
CREATION_LOCK_WAIT_SECONDS = 5.0
VALID_STATES = frozenset({"recording", "finalizing", "complete", "error", "discarded"})
SUPPORTED_DTYPES = frozenset({"<i2", "<f4"})
VALID_PROCESSING_PROFILES = frozenset({"windows-v1", "macos-v1", "linux-v1"})
_SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9._-]+\.pcm\.part$")
_SAFE_RELATIVE_FILE_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_WINDOWS_RESERVED_STEM_RE = re.compile(
    r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)",
    re.IGNORECASE,
)
_REQUIRED_TOP_LEVEL = (
    "schemaVersion",
    "state",
    "outputStem",
    "startedAtMonotonicNs",
    "startedAtIso",
    "tracks",
)
_REQUIRED_TRACK_FIELDS = (
    "sampleRate",
    "channels",
    "dtype",
    "committedFrames",
    "segments",
)


class CaptureManifestError(ValueError):
    """Invalid capture manifest mutation or payload."""


def capture_session_dir_for_output(output_path: PathLike) -> Path:
    output = Path(output_path)
    return output.with_name(f"{output.stem}{CAPTURE_DIR_SUFFIX}")


def discard_capture_session(
    session_dir: PathLike,
    *,
    coordinator: Optional["CaptureManifestCoordinator"] = None,
) -> None:
    """Best-effort removal of a capture directory that nobody needs any more.

    Used after a discard, after a failed recording start and once a recording is saved.
    The manifest goes last. When a file cannot be deleted, the rest is marked as discarded:
    it is never offered for recovery, and the next clean-up deletes it.
    If the caller still holds ``session.lock`` via an open ``coordinator``, pass it here so
    marking the rest as discarded reuses that lock without closing the caller's coordinator.
    """
    root = Path(session_dir)
    if not root.exists() or is_link(root):
        return
    if empty_capture_folder(root):
        remove_emptied_capture_folder(root)
    else:
        _mark_rest_as_discarded(root, coordinator=coordinator)


def _mark_rest_as_discarded(
    session_dir: Path,
    *,
    coordinator: Optional["CaptureManifestCoordinator"] = None,
) -> None:
    # Lazy import avoids a circular import at module load time.
    from .capture_discard import mark_discarded

    print(f"Warning: Could not delete all of {session_dir.name}", file=sys.stderr)
    if coordinator is not None and not coordinator.closed:
        try:
            if coordinator.state != "discarded":
                mark_discarded(coordinator)
        except Exception as exc:  # noqa: BLE001 - best effort; manifest already kept on disk
            print(f"Warning: Could not mark the rest of {session_dir.name}: {exc}", file=sys.stderr)
        return
    try:
        opened = CaptureManifestCoordinator.open_existing(session_dir, lock_timeout=0)
    except Exception as exc:  # noqa: BLE001 - in use, or a manifest that no recovery accepts
        print(f"Warning: Could not mark the rest of {session_dir.name}: {exc}", file=sys.stderr)
        return
    try:
        if opened.state != "discarded":
            mark_discarded(opened)
    finally:
        opened.close()


def mark_capture_discarded_and_cleanup(
    coordinator: Optional["CaptureManifestCoordinator"],
) -> Optional[Path]:
    """Tombstone-ordered cancel discard: marker first, then best-effort delete.

    Writes ``state: discarded`` while the coordinator is still open (atomic
    manifest replace), closes the coordinator, then removes the session dir.
    If deletion partially fails, the marker still prevents resurrection.

    If the marker cannot be written, as on a full disk, the audio is deleted first
    and the manifest last. Raises ``CaptureDiscardError`` only when audio is left. A
    coordinator that is closed no longer owns the capture: raises and deletes nothing.

    Returns the session directory path when a coordinator was provided, else None.
    """
    if coordinator is None:
        return None
    session_dir = Path(coordinator.session_dir)
    try:
        coordinator.set_state("discarded")
    except Exception as exc:
        if coordinator.closed:
            raise
        # Lazy import avoids a circular import at module load time.
        from .capture_discard import discard_unmarked_capture

        print(f"Warning: Could not mark the capture as discarded: {exc}", file=sys.stderr)
        discard_unmarked_capture(coordinator)
        return session_dir
    try:
        coordinator.close()
    except Exception:
        pass
    discard_capture_session(session_dir)
    return session_dir


def is_discarded_manifest_data(data: Any) -> bool:
    """True when a loaded manifest payload is marked discarded."""
    return isinstance(data, dict) and data.get("state") == "discarded"


def _normalize_dtype(dtype: str) -> str:
    raw = str(dtype).strip()
    aliases = {
        "i2": "<i2",
        "int16": "<i2",
        "f4": "<f4",
        "float32": "<f4",
        "<i2": "<i2",
        "<f4": "<f4",
    }
    normalized = aliases.get(raw, raw)
    if normalized not in SUPPORTED_DTYPES:
        raise CaptureManifestError(f"Unsupported capture dtype: {dtype!r}")
    return normalized


def _validate_segment_name(name: str) -> str:
    if not isinstance(name, str) or not name:
        raise CaptureManifestError("Segment names must be non-empty relative strings")
    if os.path.isabs(name) or "\\" in name or "/" in name or ".." in name:
        raise CaptureManifestError(f"Unsafe capture segment path: {name!r}")
    if not _SAFE_SEGMENT_RE.match(name):
        raise CaptureManifestError(f"Invalid capture segment name: {name!r}")
    return name


def _validate_frame_count(value: Any, *, field_name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise CaptureManifestError(f"{field_name} must be an integral int")
    if value < 0:
        raise CaptureManifestError(f"{field_name} must be non-negative")
    return value


def validate_started_at_iso(value: Any) -> Optional[str]:
    """Return a normalized ISO string or None when malformed (discovery-safe)."""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    # Accept trailing Z or explicit offset; do not invent wall time from stems.
    if not re.match(
        r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$",
        text,
    ):
        return None
    return text


def _validate_track_dict(name: str, track: Any) -> Dict[str, Any]:
    if not isinstance(name, str) or not name:
        raise CaptureManifestError(f"Invalid track name: {name!r}")
    if not isinstance(track, dict):
        raise CaptureManifestError(f"Track {name!r} must be an object")
    for field in _REQUIRED_TRACK_FIELDS:
        if field not in track:
            raise CaptureManifestError(f"Track {name!r} missing field: {field}")
    if not isinstance(track["sampleRate"], int) or track["sampleRate"] <= 0:
        raise CaptureManifestError(f"Track {name!r} has invalid sampleRate")
    if not isinstance(track["channels"], int) or track["channels"] <= 0:
        raise CaptureManifestError(f"Track {name!r} has invalid channels")
    _normalize_dtype(track["dtype"])
    _validate_frame_count(track["committedFrames"], field_name="committedFrames")
    segments = track["segments"]
    if not isinstance(segments, list):
        raise CaptureManifestError(f"Track {name!r} segments must be a list")
    for item in segments:
        _validate_segment_name(item)
    if "firstFrameMonotonicNs" in track and track["firstFrameMonotonicNs"] is not None:
        _validate_frame_count(
            track["firstFrameMonotonicNs"],
            field_name="firstFrameMonotonicNs",
        )
    return track


def coerce_transcription_selection(value: Any) -> Optional[Dict[str, Any]]:
    """Bounded capture-time selection. Absent means a legacy manifest."""
    if value is None:
        return None
    try:
        return normalize_transcription_request(value, require_explicit=True)
    except TranscriptionMetadataError as exc:
        raise CaptureManifestError(exc.code) from exc


def parse_transcription_selection_argument(raw: Optional[str]) -> Optional[Dict[str, Any]]:
    if raw is None or str(raw).strip() == "":
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise CaptureManifestError("INVALID_TRANSCRIPTION_REQUEST") from exc
    return coerce_transcription_selection(parsed)


def validate_manifest_data(data: Any) -> Dict[str, Any]:
    """Validate a loaded manifest payload (used by open/reload and Task 10 discovery)."""
    if not isinstance(data, dict):
        raise CaptureManifestError("Capture manifest must be a JSON object")
    for field in _REQUIRED_TOP_LEVEL:
        if field not in data:
            raise CaptureManifestError(f"Missing capture manifest field: {field}")
    if data.get("schemaVersion") != MANIFEST_SCHEMA_VERSION:
        raise CaptureManifestError(
            f"Unsupported capture manifest schemaVersion: {data.get('schemaVersion')!r}"
        )
    if data["state"] not in VALID_STATES:
        raise CaptureManifestError(f"Invalid capture state: {data['state']!r}")
    if not isinstance(data["outputStem"], str) or not data["outputStem"]:
        raise CaptureManifestError("outputStem must be a non-empty string")
    stem = data["outputStem"]
    if (
        os.path.isabs(stem)
        or "/" in stem
        or "\\" in stem
        or ".." in stem
        or not _SAFE_RELATIVE_FILE_RE.match(stem)
    ):
        raise CaptureManifestError(f"Unsafe outputStem: {stem!r}")
    if _WINDOWS_RESERVED_STEM_RE.match(stem):
        raise CaptureManifestError(f"Unsafe outputStem (Windows reserved): {stem!r}")
    _validate_frame_count(data["startedAtMonotonicNs"], field_name="startedAtMonotonicNs")
    # Malformed ISO is discovery-safe as null via validate_started_at_iso; keep the
    # raw string in the payload so recovery can report it without blocking open.
    if not isinstance(data["startedAtIso"], str):
        raise CaptureManifestError("startedAtIso must be a string")
    tracks = data["tracks"]
    if not isinstance(tracks, dict):
        raise CaptureManifestError("tracks must be an object")
    for name, track in tracks.items():
        _validate_track_dict(name, track)
    if "primaryTrack" in data and data["primaryTrack"] is not None:
        primary_track = data["primaryTrack"]
        if primary_track not in ("mic", "desktop"):
            raise CaptureManifestError(f"Invalid primaryTrack: {primary_track!r}")
        if primary_track not in tracks:
            raise CaptureManifestError(
                f"primaryTrack {primary_track!r} is missing from capture tracks"
            )
    if "processingProfile" in data and data["processingProfile"] is not None:
        if data["processingProfile"] not in VALID_PROCESSING_PROFILES:
            raise CaptureManifestError(
                f"Invalid processingProfile: {data['processingProfile']!r}"
            )
    if "finalRelativePath" in data and data["finalRelativePath"] is not None:
        rel = data["finalRelativePath"]
        if not isinstance(rel, str) or not rel or "/" in rel or "\\" in rel or ".." in rel:
            raise CaptureManifestError(f"Unsafe finalRelativePath: {rel!r}")
        if not _SAFE_RELATIVE_FILE_RE.match(rel):
            raise CaptureManifestError(f"Invalid finalRelativePath: {rel!r}")
    if "mix" in data and data["mix"] is not None:
        mix = data["mix"]
        if not isinstance(mix, dict):
            raise CaptureManifestError("mix must be an object")
        for key in ("micVolume", "desktopVolume", "micBoost"):
            if key in mix and not isinstance(mix[key], (int, float)):
                raise CaptureManifestError(f"mix.{key} must be a number")
    if "alignment" in data and data["alignment"] is not None:
        alignment = data["alignment"]
        if not isinstance(alignment, dict):
            raise CaptureManifestError("alignment must be an object")
        for key in (
            "desktopTrimFrames",
            "desktopLeadingPadFrames",
            "micLeadingPadFrames",
        ):
            if key in alignment and alignment[key] is not None:
                _validate_frame_count(alignment[key], field_name=key)
    if "includeDesktop" in data and data["includeDesktop"] is not None:
        if not isinstance(data["includeDesktop"], bool):
            raise CaptureManifestError("includeDesktop must be a bool")
    for key in ("audioOnly", "keepDesktopTrack"):
        if data.get(key) is not None and not isinstance(data[key], bool):
            raise CaptureManifestError(f"{key} must be a bool")
    if "transcriptionSelection" in data:
        data["transcriptionSelection"] = coerce_transcription_selection(data.get("transcriptionSelection"))
        if data["transcriptionSelection"] is None:
            data.pop("transcriptionSelection", None)
    return data


_WINDOWS_SHARING_WINERRORS = frozenset({5, 32, 33})
_MANIFEST_REPLACE_BACKOFF_S = (0.01, 0.02, 0.04, 0.08)


def _is_retryable_replace_error(exc: OSError) -> bool:
    if isinstance(exc, PermissionError):
        return True
    return getattr(exc, "winerror", None) in _WINDOWS_SHARING_WINERRORS


def _replace_manifest_with_retry(src: Path, dst: Path) -> None:
    """Replace ``dst`` with ``src``, tolerating transient Windows sharing locks."""
    for delay in _MANIFEST_REPLACE_BACKOFF_S:
        try:
            os.replace(src, dst)
            return
        except OSError as exc:
            if not _is_retryable_replace_error(exc):
                raise
            time.sleep(delay)
    os.replace(src, dst)


@contextmanager
def _creation_lock(recordings_dir: Path) -> Iterator[None]:
    """Keep the orphan clean-up away from a folder that has no manifest yet.

    The clean-up holds this lock for a moment only. A recording starts even without it.
    """
    lock = FileLock(str(recordings_dir / CAPTURE_CREATION_LOCK))
    try:
        lock.acquire(timeout=CREATION_LOCK_WAIT_SECONDS)
    except (Timeout, OSError, NotImplementedError) as exc:
        print(f"Warning: Creating the capture without the creation lock: {exc}", file=sys.stderr)
    try:
        yield
    finally:
        lock.release()


class CaptureManifestCoordinator:
    """Process-owned capture manifest with thread-serialized RMW commits.

    Holds ``session.lock`` for the recorder process's capture/finalization
    lifetime. Recovery should call ``open_existing(..., lock_timeout=0)`` and
    skip on ``filelock.Timeout``.
    """

    def __init__(
        self,
        session_dir: Path,
        data: Dict[str, Any],
        *,
        file_lock: FileLock,
        persisted: bool = False,
    ) -> None:
        self._session_dir = Path(session_dir)
        self._manifest_path = self._session_dir / MANIFEST_FILENAME
        self._temp_manifest_path = self._session_dir / f"{MANIFEST_FILENAME}.tmp"
        self._data = data
        self._persisted_data: Optional[Dict[str, Any]] = (
            copy.deepcopy(data) if persisted else None
        )
        self._file_lock = file_lock
        self._thread_lock = threading.RLock()
        self._batch_depth = 0
        self._batch_dirty = False
        self._closed = False
        self._live_settings_source: Optional[Callable[[], Dict[str, Any]]] = None

    @property
    def session_dir(self) -> Path:
        return self._session_dir

    @property
    def started_at_iso(self) -> Optional[str]:
        return validate_started_at_iso(self._data.get("startedAtIso"))

    @property
    def started_at_monotonic_ns(self) -> int:
        return int(self._data["startedAtMonotonicNs"])

    @property
    def closed(self) -> bool:
        return self._closed

    @property
    def state(self) -> str:
        return str(self._data["state"])

    @classmethod
    def create(
        cls,
        output_path: PathLike,
        started_at_ns: int,
        started_at_iso: str,
        transcription_selection: Optional[Dict[str, Any]] = None,
        audio_only: bool = False,
    ) -> "CaptureManifestCoordinator":
        output = Path(output_path)
        output.parent.mkdir(parents=True, exist_ok=True)
        with _creation_lock(output.parent):
            return cls._create(output, started_at_ns, started_at_iso, transcription_selection, audio_only)

    @classmethod
    def _create(
        cls,
        output: Path,
        started_at_ns: int,
        started_at_iso: str,
        transcription_selection: Optional[Dict[str, Any]],
        audio_only: bool,
    ) -> "CaptureManifestCoordinator":
        # Lazy import avoids a circular import at module load time.
        from .whole_copy import require_free_name

        # A save and a recovery take a file with this name for their own, and may write over it.
        require_free_name(output)
        session_dir = capture_session_dir_for_output(output)
        session_dir.mkdir(exist_ok=False)

        lock: Optional[FileLock] = None
        try:
            iso = validate_started_at_iso(started_at_iso)
            if iso is None:
                raise CaptureManifestError(f"Invalid startedAtIso: {started_at_iso!r}")
            started_ns = _validate_frame_count(started_at_ns, field_name="startedAtMonotonicNs")

            data = {
                "schemaVersion": MANIFEST_SCHEMA_VERSION,
                "state": "recording",
                "outputStem": output.stem,
                "startedAtMonotonicNs": started_ns,
                "startedAtIso": iso,
                "tracks": {},
            }
            selection = coerce_transcription_selection(transcription_selection)
            if selection is not None:
                data["transcriptionSelection"] = selection
            # The user chose to keep the audio without transcribing it. Absent means a normal recording.
            if audio_only:
                data["audioOnly"] = True
            lock = FileLock(str(session_dir / SESSION_LOCK_FILENAME))
            lock.acquire()
            coordinator = cls(session_dir, data, file_lock=lock)
            coordinator._write_atomic_unlocked()
            return coordinator
        except Exception:
            if lock is not None:
                try:
                    lock.release()
                except Exception:
                    pass
            discard_capture_session(session_dir)
            raise

    @classmethod
    def open_existing(
        cls,
        session_dir: PathLike,
        *,
        lock_timeout: Optional[float] = None,
    ) -> "CaptureManifestCoordinator":
        session_path = Path(session_dir)
        manifest_path = session_path / MANIFEST_FILENAME
        if not manifest_path.is_file():
            raise CaptureManifestError(f"Missing capture manifest: {manifest_path}")

        lock = FileLock(str(session_path / SESSION_LOCK_FILENAME))
        try:
            if lock_timeout is None:
                lock.acquire()
            else:
                lock.acquire(timeout=lock_timeout)
        except Timeout as exc:
            raise Timeout(str(exc)) from exc

        try:
            data = json.loads(manifest_path.read_text(encoding="utf-8"))
            validate_manifest_data(data)
        except Exception:
            try:
                lock.release()
            except Exception:
                pass
            raise

        return cls(session_path, data, file_lock=lock, persisted=True)

    @contextmanager
    def batch(self) -> Iterator["CaptureManifestCoordinator"]:
        """Coalesce multiple manifest mutations into a single atomic fsync+replace.

        If any mutation or the final atomic write fails, in-memory state is
        rolled back to the pre-batch snapshot so partial updates never leak.
        """
        with self._thread_lock:
            self._ensure_open()
            snapshot = copy.deepcopy(self._data) if self._batch_depth == 0 else None
            self._batch_depth += 1
            succeeded = False
            try:
                yield self
                succeeded = True
            finally:
                self._batch_depth -= 1
                if not succeeded and self._batch_depth == 0:
                    self._batch_dirty = False
                    if snapshot is not None:
                        self._data = snapshot
            if self._batch_depth == 0 and self._batch_dirty:
                self._batch_dirty = False
                try:
                    self._write_atomic_unlocked()
                except BaseException:
                    if snapshot is not None:
                        self._data = snapshot
                    raise

    def add_track(
        self,
        name: str,
        sample_rate: int,
        channels: int,
        dtype: str,
        *,
        first_frame_monotonic_ns: Optional[int] = None,
    ) -> None:
        with self._thread_lock:
            self._ensure_open()
            if not isinstance(name, str) or not name or "/" in name or "\\" in name or ".." in name:
                raise CaptureManifestError(f"Invalid track name: {name!r}")
            if name in self._data["tracks"]:
                raise CaptureManifestError(f"Track already exists: {name}")
            if not isinstance(sample_rate, int) or sample_rate <= 0:
                raise CaptureManifestError("sample_rate must be a positive int")
            if not isinstance(channels, int) or channels <= 0:
                raise CaptureManifestError("channels must be a positive int")
            normalized = _normalize_dtype(dtype)
            track = {
                "sampleRate": sample_rate,
                "channels": channels,
                "dtype": normalized,
                "firstFrameMonotonicNs": first_frame_monotonic_ns,
                "committedFrames": 0,
                "segments": [],
            }
            self._data["tracks"][name] = track
            self._persist_unlocked()

    def set_live_settings_source(self, source: Callable[[], Dict[str, Any]]) -> None:
        """Ask ``source`` at every track commit for top-level values to write along with it."""
        with self._thread_lock:
            self._live_settings_source = source

    def _live_settings_unlocked(self) -> Dict[str, Any]:
        if self._live_settings_source is None:
            return {}
        try:
            return dict(self._live_settings_source())
        except Exception as exc:  # noqa: BLE001 - audio is worth more than these values
            print(f"Warning: Could not read live capture settings: {exc}", file=sys.stderr)
            return {}

    def commit_track(
        self,
        name: str,
        segments: List[str],
        committed_frames: int,
        *,
        first_frame_monotonic_ns: Optional[int] = None,
    ) -> None:
        with self._thread_lock:
            self._ensure_open()
            track = self._data["tracks"].get(name)
            if track is None:
                raise CaptureManifestError(f"Unknown track: {name}")
            safe_segments = [_validate_segment_name(item) for item in segments]
            frames = _validate_frame_count(committed_frames, field_name="committedFrames")
            validated_first_ns = None
            if first_frame_monotonic_ns is not None:
                validated_first_ns = _validate_frame_count(
                    first_frame_monotonic_ns,
                    field_name="firstFrameMonotonicNs",
                )
            persisted_track = (
                self._persisted_data.get("tracks", {}).get(name)
                if self._persisted_data is not None
                else None
            )
            matches_persisted = (
                persisted_track is not None
                and persisted_track.get("segments") == safe_segments
                and persisted_track.get("committedFrames") == frames
                and (
                    validated_first_ns is None
                    or persisted_track.get("firstFrameMonotonicNs") == validated_first_ns
                )
            )
            matches_current = (
                track["segments"] == safe_segments
                and track["committedFrames"] == frames
                and (
                    validated_first_ns is None
                    or track.get("firstFrameMonotonicNs") == validated_first_ns
                )
            )
            live = self._live_settings_unlocked()
            if matches_persisted and matches_current and all(
                self._persisted_data.get(key) == value for key, value in live.items()
            ):
                return
            self._data.update(live)
            track["segments"] = safe_segments
            track["committedFrames"] = frames
            if validated_first_ns is not None:
                track["firstFrameMonotonicNs"] = validated_first_ns
            self._persist_unlocked()

    def set_state(self, state: str) -> None:
        with self._thread_lock:
            self._ensure_open()
            if state not in VALID_STATES:
                raise CaptureManifestError(f"Invalid capture state: {state!r}")
            self._data["state"] = state
            self._persist_unlocked()

    def set_transcription_selection(self, selection: Dict[str, Any]) -> None:
        """Replace the request in one write. When that fails, the one before it stays, here and on disk."""
        checked = coerce_transcription_selection(selection)
        if checked is None:
            raise CaptureManifestError("INVALID_TRANSCRIPTION_REQUEST")
        with self._thread_lock:
            self._ensure_open()
            self._data["transcriptionSelection"] = checked
            self._persist_unlocked()

    def set_processing_profile(self, profile: str) -> None:
        with self._thread_lock:
            self._ensure_open()
            if profile not in VALID_PROCESSING_PROFILES:
                raise CaptureManifestError(f"Invalid processingProfile: {profile!r}")
            self._data["processingProfile"] = profile
            self._persist_unlocked()

    def set_mix_params(
        self,
        *,
        mic_volume: float = 1.0,
        desktop_volume: float = 1.0,
        mic_boost: float = 2.0,
    ) -> None:
        with self._thread_lock:
            self._ensure_open()
            self._data["mix"] = {
                "micVolume": float(mic_volume),
                "desktopVolume": float(desktop_volume),
                "micBoost": float(mic_boost),
            }
            self._persist_unlocked()

    def set_alignment(
        self,
        *,
        desktop_trim_frames: int = 0,
        desktop_leading_pad_frames: int = 0,
        mic_leading_pad_frames: int = 0,
    ) -> None:
        with self._thread_lock:
            self._ensure_open()
            self._data["alignment"] = {
                "desktopTrimFrames": _validate_frame_count(
                    int(desktop_trim_frames), field_name="desktopTrimFrames"
                ),
                "desktopLeadingPadFrames": _validate_frame_count(
                    int(desktop_leading_pad_frames),
                    field_name="desktopLeadingPadFrames",
                ),
                "micLeadingPadFrames": _validate_frame_count(
                    int(mic_leading_pad_frames), field_name="micLeadingPadFrames"
                ),
            }
            self._persist_unlocked()

    def set_include_desktop(self, include: bool) -> None:
        with self._thread_lock:
            self._ensure_open()
            self._data["includeDesktop"] = bool(include)
            self._persist_unlocked()

    def write_mix_settings(self, **values: Any) -> None:
        """Write ``includeDesktop``, ``alignment`` or ``keepDesktopTrack`` in one commit.

        ``keepDesktopTrack`` keeps the capture after the save, because it holds desktop audio
        that the finished file does not.
        """
        with self._thread_lock:
            self._ensure_open()
            self._data.update(values)
            self._persist_unlocked()

    def set_primary_track(self, name: str) -> None:
        """Persist the source that defines one-track finalization geometry."""
        with self._thread_lock:
            self._ensure_open()
            if name not in ("mic", "desktop"):
                raise CaptureManifestError(f"Invalid primaryTrack: {name!r}")
            if name not in self._data["tracks"]:
                raise CaptureManifestError(
                    f"primaryTrack {name!r} is missing from capture tracks"
                )
            self._data["primaryTrack"] = name
            self._persist_unlocked()

    def set_final_relative_path(self, relative_path: str) -> None:
        with self._thread_lock:
            self._ensure_open()
            if (
                not isinstance(relative_path, str)
                or not relative_path
                or "/" in relative_path
                or "\\" in relative_path
                or ".." in relative_path
            ):
                raise CaptureManifestError(f"Unsafe finalRelativePath: {relative_path!r}")
            if not _SAFE_RELATIVE_FILE_RE.match(relative_path):
                raise CaptureManifestError(f"Invalid finalRelativePath: {relative_path!r}")
            self._data["finalRelativePath"] = relative_path
            self._persist_unlocked()

    def get_track(self, name: str) -> Dict[str, Any]:
        with self._thread_lock:
            track = self._data["tracks"].get(name)
            if track is None:
                raise CaptureManifestError(f"Unknown track: {name}")
            return dict(track)

    def has_track(self, name: str) -> bool:
        with self._thread_lock:
            return name in self._data["tracks"]

    def to_dict(self) -> Dict[str, Any]:
        with self._thread_lock:
            return copy.deepcopy(self._data)

    def close(self) -> None:
        with self._thread_lock:
            if self._closed:
                return
            self._closed = True
            try:
                self._file_lock.release()
            except Exception:
                pass

    def _ensure_open(self) -> None:
        if self._closed:
            raise CaptureManifestError("Capture manifest coordinator is closed")

    def _persist_unlocked(self) -> None:
        if self._batch_depth > 0:
            self._batch_dirty = True
            return
        try:
            self._write_atomic_unlocked()
        except Exception:
            if self._persisted_data is not None:
                self._data = copy.deepcopy(self._persisted_data)
            raise

    def _write_atomic_unlocked(self) -> None:
        payload = json.dumps(self._data, indent=2, sort_keys=True) + "\n"
        with open(self._temp_manifest_path, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(payload)
            handle.flush()
            sync_handle(handle.fileno())
        _replace_manifest_with_retry(self._temp_manifest_path, self._manifest_path)
        self._persisted_data = copy.deepcopy(self._data)
