"""Download pinned Hugging Face summary model artifacts.

This wrapper lets the Electron main process use Hugging Face's
``huggingface_hub`` HTTP download path for large GGUF files while keeping
the app's catalog pinning and checksum verification in JavaScript.
"""

from __future__ import annotations

import argparse
import errno
import hashlib
import json
import math
import os
import re
import shutil
import socket
import ssl
import sys
import threading
import time
from itertools import islice
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, Tuple
from urllib.parse import urlsplit

from common.sensitive_text import redact_sensitive_text

PROGRESS_INTERVAL_SECONDS = 0.25
SPEED_SMOOTHING_ALPHA = 0.25
SPEED_MIN_SAMPLE_SECONDS = 0.15


class _ArtifactIntegrityError(RuntimeError):
    """Raised when a downloaded artifact fails path, size, or checksum validation."""


# Plain download failure messages, word for word the ones the Node downloader
# shows (src/ai-addon/download-helpers.js: createDownloadError and friends), so
# a bundled-Python download and a Node download fail the same way for the user.
# The raw exception chain goes to stderr, which Node logs.
DOWNLOAD_ERROR_PREFIX = "Download failed: "
DEFAULT_DOWNLOAD_HOST = "huggingface.co"

# huggingface_hub 2.x uses httpx2; requirements also allow versions built on the
# other clients. Any exception type from these packages is a network failure.
_HTTP_CLIENT_PACKAGES = frozenset({"httpx2", "httpcore2", "httpx", "httpcore", "requests", "urllib3", "h11", "h2"})
# huggingface_hub wraps "could not reach the Hub" in types that subclass
# FileNotFoundError or OSError, so they must never be read as disk errors.
_HUB_UNREACHABLE_NAMES = frozenset({"FileMetadataError", "LocalEntryNotFoundError", "OfflineModeIsEnabled"})
_HUB_INCOMPLETE_DOWNLOAD_TEXT = "Consistency check failed"
_NETWORK_ERRNOS = frozenset(
    getattr(errno, name)
    for name in (
        "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EHOSTDOWN", "EHOSTUNREACH",
        "ENETDOWN", "ENETRESET", "ENETUNREACH", "ENOTCONN", "EPIPE", "ETIMEDOUT",
    )
    if hasattr(errno, name)
)
_WINDOWS_DISK_FULL_ERRORS = frozenset({39, 112})
_MAX_LOGGED_CAUSES = 6


def _download_host() -> str:
    """The host the user is told about: the configured HF endpoint."""
    endpoint = os.environ.get("HF_ENDPOINT") or ""
    try:
        host = urlsplit(endpoint).hostname
    except ValueError:
        host = None
    return host or DEFAULT_DOWNLOAD_HOST


def _exception_chain(exc: BaseException) -> Iterator[BaseException]:
    """The exception and what it was raised from, outermost first, as a traceback shows it."""
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        yield current
        if current.__cause__ is not None:
            current = current.__cause__
        else:
            current = None if current.__suppress_context__ else current.__context__


def _http_status_code(error: BaseException) -> int | None:
    response = getattr(error, "response", None)
    for value in (getattr(response, "status_code", None), getattr(error, "status_code", None)):
        try:
            status = int(value)
        except (TypeError, ValueError):
            continue
        if 400 <= status <= 599:
            return status
    return None


def _is_network_error(error: BaseException) -> bool:
    if any(base.__module__.split(".")[0] in _HTTP_CLIENT_PACKAGES for base in type(error).__mro__):
        return True
    if isinstance(error, (ConnectionError, TimeoutError, ssl.SSLError, socket.gaierror, socket.herror)):
        return True
    if not isinstance(error, OSError):
        return False
    winerror = getattr(error, "winerror", None)
    return (
        error.errno in _NETWORK_ERRNOS
        or (isinstance(winerror, int) and 10000 <= winerror <= 11999)
        or _HUB_INCOMPLETE_DOWNLOAD_TEXT in str(error)
    )


def describe_download_failure(exc: BaseException, *, response_started: bool = False) -> Tuple[str, str]:
    """Map a download exception to the Node downloader's (code, message) pair.

    ``response_started`` says whether the file had begun to arrive. As in the
    Node downloader, a network failure before that means the host could not be
    reached, and one after it means the connection was interrupted.
    """
    if isinstance(exc, _ArtifactIntegrityError):
        text = str(exc).lower()
        if "checksum" in text:
            return "CHECKSUM_MISMATCH", "the file checksum does not match the expected value. Try again."
        if "larger" in text:
            return "CHECKSUM_MISMATCH", "the file is larger than expected. Try again later."
        return "CHECKSUM_MISMATCH", "could not verify the file. Try again."

    network_failure = (
        ("CONNECTION_INTERRUPTED", "the connection was interrupted. Check your connection and try again.")
        if response_started
        else (
            "CONNECTION_FAILED",
            f"could not connect to {_download_host()}. Check your connection and try again.",
        )
    )
    write_failure = (
        "FILE_WRITE",
        "could not save the file. Check free disk space and folder permissions, then try again.",
    )
    hub_unreachable = False
    unspecific_os_error = False
    # The outermost error that says what went wrong wins: an error raised while
    # handling an earlier one is the reason the download stopped.
    for error in _exception_chain(exc):
        status = _http_status_code(error)
        if status is not None:
            return "HTTP_ERROR", f"{_download_host()} returned HTTP {status}. Try again later."
        if any(base.__name__ in _HUB_UNREACHABLE_NAMES for base in type(error).__mro__):
            hub_unreachable = True
            continue
        if _is_network_error(error):
            return network_failure
        if isinstance(error, OSError):
            if error.errno == errno.ENOSPC or getattr(error, "winerror", None) in _WINDOWS_DISK_FULL_ERRORS:
                return "DISK_SPACE", "not enough free disk space. Free up space and try again."
            if error.errno is not None:
                return write_failure
            unspecific_os_error = True
    if hub_unreachable:
        return network_failure
    if unspecific_os_error:
        return write_failure
    return "", ""


def download_failure_event(exc: BaseException, *, response_started: bool = False) -> Dict[str, Any]:
    """The stdout error event for a failed download: plain message, no raw network text."""
    code, message = describe_download_failure(exc, response_started=response_started)
    if not message:
        return {"type": "error", "message": _safe_error(exc)}
    return {"type": "error", "message": f"{DOWNLOAD_ERROR_PREFIX}{message}", "code": code}


def download_failure_log_line(exc: BaseException) -> str:
    """One redacted line naming the error and its causes, for the app log."""
    parts = [
        f"{type(error).__name__}: {_safe_error(error)}"
        for error in islice(_exception_chain(exc), _MAX_LOGGED_CAUSES)
    ]
    return " <- ".join(parts)


def _emit(event: Dict[str, Any]) -> None:
    print(json.dumps(event, ensure_ascii=True), flush=True)


def _build_progress_tracker(
    expected_size: int = 0,
    interval_seconds: float = PROGRESS_INTERVAL_SECONDS,
    clock=time.monotonic,
    on_response_started: Callable[[], None] | None = None,
):
    # Do not subclass huggingface_hub.utils.tqdm: _create_progress_bar disables
    # subclasses of huggingface_hub.utils.tqdm when HF_HUB_DISABLE_PROGRESS_BARS=1.
    class _DownloadProgressBar:
        def __init__(self, *args: Any, total: int | None = None, initial: int = 0, **kwargs: Any) -> None:
            # The hub creates the bar once the file response has arrived.
            if on_response_started is not None:
                on_response_started()
            resolved_total = int(total) if total and int(total) > 0 else (
                int(expected_size) if expected_size and int(expected_size) > 0 else None
            )
            self.total = resolved_total
            self.n = max(0, int(initial or 0))
            self._lock = threading.Lock()
            self._last_emit_time = 0.0
            self._last_emitted_n = -1
            self._emitted_nonzero = False
            self._closed = False
            self._last_speed_time = clock()
            self._last_speed_bytes = self.n
            self._smoothed_speed: float | None = None

        def __enter__(self) -> "_DownloadProgressBar":
            return self

        def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> bool:
            self.close()
            return False

        def update(self, n: int | float = 1) -> None:
            with self._lock:
                if self._closed:
                    return
                delta = int(n or 0)
                now = clock()
                self.n = max(0, self.n + delta)
                if delta < 0:
                    # Rollback (e.g. Range 200 retry): reset speed baseline cleanly.
                    self._last_speed_bytes = self.n
                    self._last_speed_time = now
                    self._smoothed_speed = None
                elif delta > 0:
                    elapsed = now - self._last_speed_time
                    transferred = self.n - self._last_speed_bytes
                    if elapsed >= SPEED_MIN_SAMPLE_SECONDS and transferred > 0:
                        instant_rate = transferred / elapsed
                        if self._smoothed_speed is None:
                            self._smoothed_speed = instant_rate
                        else:
                            self._smoothed_speed = (
                                (SPEED_SMOOTHING_ALPHA * instant_rate)
                                + ((1.0 - SPEED_SMOOTHING_ALPHA) * self._smoothed_speed)
                            )
                        self._last_speed_bytes = self.n
                        self._last_speed_time = now
                self._maybe_emit(force=delta < 0, now=now)

        def update_transfer(self, n: int | float = 1) -> None:
            return None

        def set_transfer_postfix_str(self, *args: Any, **kwargs: Any) -> None:
            return None

        def close(self) -> None:
            with self._lock:
                if self._closed:
                    return
                self._closed = True
                if self.n != self._last_emitted_n:
                    self._maybe_emit(force=True)

        def refresh(self, *args: Any, **kwargs: Any) -> None:
            return None

        def set_description(self, *args: Any, **kwargs: Any) -> None:
            return None

        def set_postfix_str(self, *args: Any, **kwargs: Any) -> None:
            return None

        def clear(self, *args: Any, **kwargs: Any) -> None:
            return None

        def reset(self, total: int | None = None) -> None:
            with self._lock:
                self.n = 0
                if total is not None:
                    self.total = int(total) if int(total) > 0 else None
                self._last_speed_bytes = 0
                self._last_speed_time = clock()
                self._smoothed_speed = None

        @property
        def format_dict(self) -> Dict[str, Any]:
            return {"rate": self._smoothed_speed}

        def _maybe_emit(self, *, force: bool = False, now: float | None = None) -> None:
            total_bytes = self.total or (expected_size if expected_size > 0 else None)
            downloaded = min(self.n, total_bytes) if total_bytes else self.n
            complete = bool(total_bytes and downloaded >= total_bytes)
            first_nonzero = downloaded > 0 and not self._emitted_nonzero
            current_time = clock() if now is None else now
            if (
                not force
                and not complete
                and not first_nonzero
                and (
                    downloaded == self._last_emitted_n
                    or (self._last_emit_time and current_time - self._last_emit_time < interval_seconds)
                )
            ):
                return

            percent = round(min(100.0, (downloaded / total_bytes) * 100.0), 2) if total_bytes else None
            speed_bytes_per_sec = (
                round(self._smoothed_speed)
                if self._smoothed_speed is not None and math.isfinite(self._smoothed_speed) and self._smoothed_speed > 0
                else None
            )
            eta_seconds: int | None = None
            if speed_bytes_per_sec and total_bytes:
                remaining = max(0, total_bytes - downloaded)
                eta_seconds = 0 if remaining == 0 else max(1, math.ceil(remaining / speed_bytes_per_sec))
            payload: Dict[str, Any] = {
                "type": "progress",
                "phase": "downloading",
                "message": "Downloading the Summaries & Chat model…",
                "downloadedBytes": downloaded,
                "totalBytes": total_bytes,
                "percent": percent,
            }
            if speed_bytes_per_sec is not None:
                payload["speedBytesPerSec"] = speed_bytes_per_sec
            if eta_seconds is not None:
                payload["etaSeconds"] = eta_seconds
            _emit(payload)
            self._last_emit_time = current_time
            self._last_emitted_n = downloaded
            if downloaded > 0:
                self._emitted_nonzero = True

    return _DownloadProgressBar


def _safe_error(exc: BaseException) -> str:
    return redact_sensitive_text(exc, max_length=500)


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _is_path_inside(path: Path, directory: Path) -> bool:
    if path == directory:
        return True
    try:
        path.relative_to(directory)
        return True
    except ValueError:
        return False


def _parse_safe_hf_repo_path(filename: str) -> Path:
    """Validate a Hugging Face repo-relative POSIX file path (basename or safe subfolder path)."""
    if (
        not isinstance(filename, str)
        or not filename
        or "\x00" in filename
        or ":" in filename
        or "\\" in filename
        or filename.startswith("/")
        or filename.endswith("/")
    ):
        raise ValueError("Hugging Face artifact filename must be a safe basename or relative path.")
    parts = filename.split("/")
    if any(not part or part in {".", ".."} or Path(part).name != part for part in parts):
        raise ValueError("Hugging Face artifact filename must be a safe basename or relative path.")
    return Path(*parts)


def _remove_unfinished_downloads(download_dir: Path, relative_path: Path) -> None:
    """Delete the partial files of earlier attempts that were killed.

    huggingface_hub gives every attempt its own ``*.incomplete`` name and never reads
    an older one, so each leftover only takes up disk space, up to the model's size.
    They sit in one folder. Nothing is deleted when a link or a junction leads to it,
    because the files could then be someone else's.
    """
    root = str(download_dir)
    if os.name == "nt" and not root.startswith("\\\\"):
        # The names are long enough to pass MAX_PATH.
        root = f"\\\\?\\{root}"
    folder = Path(root)
    for part in (".cache", "huggingface", "download", *relative_path.parent.parts):
        folder = folder / part
        if os.path.islink(folder) or os.path.isjunction(folder):
            return
    for leftover in folder.glob("*.incomplete"):
        try:
            leftover.unlink()
        except OSError:
            pass  # Still held by a process that is ending; the next attempt removes it.


def download_hugging_face_file(
    *,
    repo: str,
    revision: str,
    filename: str,
    destination: str,
    destination_root: str,
    expected_size: int = 0,
    expected_sha256: str = "",
    cache_root: str | None = None,
    on_response_started: Callable[[], None] | None = None,
) -> Dict[str, Any]:
    expected_relative_path = _parse_safe_hf_repo_path(filename)
    if not re.fullmatch(r"[a-fA-F0-9]{64}", expected_sha256 or ""):
        raise ValueError("Pinned Hugging Face artifact checksum is required.")

    destination_path = Path(destination).resolve()
    destination_root_path = Path(destination_root).resolve()
    if not _is_path_inside(destination_path, destination_root_path):
        raise ValueError("Hugging Face artifact destination is outside the expected cache directory.")

    destination_path.parent.mkdir(parents=True, exist_ok=True)
    download_dir = Path(f"{destination_path}.hf-download").resolve()
    if not _is_path_inside(download_dir, destination_root_path):
        raise ValueError("Hugging Face artifact temporary download directory is outside the expected cache directory.")

    from huggingface_hub import hf_hub_download  # type: ignore[import-not-found]

    # Keep an existing download_dir: it can hold a file that arrived in full before
    # the process ended. Explicit cancellation cleans up download_dir from the main
    # process, and integrity failures wipe it below.
    download_dir.mkdir(parents=True, exist_ok=True)
    _remove_unfinished_downloads(download_dir, expected_relative_path)

    _emit({
        "type": "progress",
        "phase": "downloading",
        "message": "Downloading the Summaries & Chat model…",
        "downloadedBytes": 0,
        "totalBytes": expected_size or None,
        "percent": 0,
    })

    try:
        downloaded_path = hf_hub_download(
            repo_id=repo,
            filename=filename,
            revision=revision,
            local_dir=str(download_dir),
            token=False,
            tqdm_class=_build_progress_tracker(expected_size, on_response_started=on_response_started),
        )
        source_path = Path(downloaded_path).resolve()
        expected_source_path = (download_dir / expected_relative_path).resolve()
        if not _is_path_inside(source_path, download_dir):
            raise _ArtifactIntegrityError("Hugging Face download resolved outside the temporary download directory.")
        if source_path != expected_source_path or source_path.name != expected_relative_path.name:
            raise _ArtifactIntegrityError("Hugging Face download did not produce the expected filename.")
        if not source_path.exists() or not source_path.is_file():
            raise _ArtifactIntegrityError("Hugging Face download did not produce the expected file.")
        size = source_path.stat().st_size
        if expected_size and size > int(expected_size * 1.1):
            raise _ArtifactIntegrityError("Hugging Face download is larger than the pinned expected size.")
        _emit({
            "type": "progress",
            "phase": "validating",
            "message": "Verifying the Summaries & Chat model download…",
            "downloadedBytes": size,
            "totalBytes": expected_size or size,
            "percent": 100,
        })
        actual_sha256 = _sha256_file(source_path)
        if actual_sha256.lower() != expected_sha256.lower():
            raise _ArtifactIntegrityError("Hugging Face download checksum does not match the pinned checksum.")
        if destination_path.exists():
            destination_path.unlink()
        shutil.move(str(source_path), str(destination_path))
    except _ArtifactIntegrityError:
        shutil.rmtree(download_dir, ignore_errors=True)
        raise
    except KeyboardInterrupt:
        shutil.rmtree(download_dir, ignore_errors=True)
        raise
    else:
        shutil.rmtree(download_dir, ignore_errors=True)

    final_size = destination_path.stat().st_size
    _emit({
        "type": "progress",
        "phase": "downloaded",
        "message": "Downloaded the Summaries & Chat model.",
        "downloadedBytes": final_size,
        "totalBytes": expected_size or final_size,
        "percent": 100,
    })
    return {"status": "ok", "path": str(destination_path), "sizeBytes": final_size}


def main() -> None:
    parser = argparse.ArgumentParser(description="Download a pinned Hugging Face summary model artifact")
    parser.add_argument("--repo", required=True)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--filename", required=True)
    parser.add_argument("--destination", required=True)
    parser.add_argument("--destination-root", required=True)
    parser.add_argument("--expected-size", type=int, default=0)
    parser.add_argument("--expected-sha256", required=True)
    parser.add_argument("--cache-root")
    args = parser.parse_args()

    if args.cache_root:
        cache_root = Path(args.cache_root).resolve()
        cache_root.mkdir(parents=True, exist_ok=True)
        os.environ.setdefault("HF_HOME", str(cache_root))
        os.environ.setdefault("HF_HUB_CACHE", str(cache_root / "hub"))
        os.environ.setdefault("HF_XET_CACHE", str(cache_root / "xet"))

    os.environ.setdefault("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1")
    os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
    os.environ.setdefault("DO_NOT_TRACK", "1")
    os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
    os.environ.setdefault("HF_HUB_DISABLE_XET", "1")

    response_started = threading.Event()
    try:
        result = download_hugging_face_file(
            repo=args.repo,
            revision=args.revision,
            filename=args.filename,
            destination=args.destination,
            destination_root=args.destination_root,
            expected_size=args.expected_size,
            expected_sha256=args.expected_sha256,
            cache_root=args.cache_root,
            on_response_started=response_started.set,
        )
        _emit({"type": "result", **result})
    except Exception as exc:
        # The user sees the plain message; Node logs the raw chain from stderr.
        _emit(download_failure_event(exc, response_started=response_started.is_set()))
        print(f"ERROR: {download_failure_log_line(exc)}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
