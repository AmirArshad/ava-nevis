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
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, Iterator, Tuple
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
# The raw exception still goes to stderr for the log.
DOWNLOAD_ERROR_PREFIX = "Download failed: "
DEFAULT_DOWNLOAD_HOST = "huggingface.co"

_CONNECT_FAILURE_NAMES = frozenset({
    "ConnectTimeout",
    "ConnectTimeoutError",
    "ConnectionRefusedError",
    "MaxRetryError",
    "NameResolutionError",
    "NewConnectionError",
    "ProxyError",
    "gaierror",
    "herror",
})
_CONNECT_FAILURE_ERRNOS = frozenset(
    getattr(errno, name)
    for name in ("ECONNREFUSED", "EHOSTUNREACH", "ENETDOWN", "ENETUNREACH", "EHOSTDOWN")
    if hasattr(errno, name)
)
_INTERRUPTED_NAMES = frozenset({
    "BrokenPipeError",
    "ChunkedEncodingError",
    "ConnectionAbortedError",
    "ConnectionResetError",
    "IncompleteRead",
    "ProtocolError",
    "ReadTimeout",
    "ReadTimeoutError",
    "Timeout",
    "TimeoutError",
})
_INTERRUPTED_ERRNOS = frozenset(
    getattr(errno, name)
    for name in ("ECONNRESET", "ECONNABORTED", "EPIPE", "ETIMEDOUT")
    if hasattr(errno, name)
)


def _download_host() -> str:
    """The host the user is told about: the configured HF endpoint."""
    endpoint = os.environ.get("HF_ENDPOINT") or ""
    try:
        host = urlsplit(endpoint).hostname
    except ValueError:
        host = None
    return host or DEFAULT_DOWNLOAD_HOST


def _exception_chain(exc: BaseException) -> Iterator[BaseException]:
    """The exception and everything it was raised from, innermost last."""
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        yield current
        current = current.__cause__ or current.__context__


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


def describe_download_failure(exc: BaseException) -> Tuple[str, str]:
    """Map a download exception to the Node downloader's (code, message) pair."""
    if isinstance(exc, _ArtifactIntegrityError):
        text = str(exc).lower()
        if "checksum" in text:
            return "CHECKSUM_MISMATCH", "the file checksum does not match the expected value. Try again."
        if "larger" in text:
            return "CHECKSUM_MISMATCH", "the file is larger than expected. Try again later."
        return "CHECKSUM_MISMATCH", "could not verify the file. Try again."

    chain = list(_exception_chain(exc))
    for error in chain:
        status = _http_status_code(error)
        if status is not None:
            return "HTTP_ERROR", f"{_download_host()} returned HTTP {status}. Try again later."
    for error in chain:
        if getattr(error, "errno", None) == errno.ENOSPC:
            return "DISK_SPACE", "not enough free disk space. Free up space and try again."
    for error in chain:
        name = type(error).__name__
        errno_value = getattr(error, "errno", None)
        # The connection was made and then broke: the same wording the Node
        # downloader uses once a response stream exists.
        if name in _INTERRUPTED_NAMES or errno_value in _INTERRUPTED_ERRNOS:
            return "CONNECTION_INTERRUPTED", "the connection was interrupted. Check your connection and try again."
        # Never reached the host at all (DNS, offline, refused).
        if name in _CONNECT_FAILURE_NAMES or errno_value in _CONNECT_FAILURE_ERRNOS:
            return (
                "CONNECTION_FAILED",
                f"could not connect to {_download_host()}. Check your connection and try again.",
            )
    for error in chain:
        # requests.ConnectionError and urllib3 errors that carry no usable
        # detail still mean the transfer never completed.
        if "Connection" in type(error).__name__ or "Timeout" in type(error).__name__:
            return "CONNECTION_INTERRUPTED", "the connection was interrupted. Check your connection and try again."
    if isinstance(exc, OSError):
        return (
            "FILE_WRITE",
            "could not save the file. Check free disk space and folder permissions, then try again.",
        )
    return "", ""


def download_failure_event(exc: BaseException) -> Dict[str, Any]:
    """The stdout error event for a failed download: plain message, no raw network text."""
    code, message = describe_download_failure(exc)
    if not message:
        return {"type": "error", "message": _safe_error(exc)}
    event: Dict[str, Any] = {"type": "error", "message": f"{DOWNLOAD_ERROR_PREFIX}{message}"}
    if code:
        event["code"] = code
    return event


def _emit(event: Dict[str, Any]) -> None:
    print(json.dumps(event, ensure_ascii=True), flush=True)


def _build_progress_tracker(
    expected_size: int = 0,
    interval_seconds: float = PROGRESS_INTERVAL_SECONDS,
    clock=time.monotonic,
):
    # Do not subclass huggingface_hub.utils.tqdm: _create_progress_bar disables
    # subclasses of huggingface_hub.utils.tqdm when HF_HUB_DISABLE_PROGRESS_BARS=1.
    class _DownloadProgressBar:
        def __init__(self, *args: Any, total: int | None = None, initial: int = 0, **kwargs: Any) -> None:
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

    # Preserve existing download_dir so interrupted HF downloads can resume from
    # .cache/huggingface/download/*.incomplete on retry. Explicit cancellation
    # cleans up download_dir from the main process, and integrity failures wipe
    # it below.
    download_dir.mkdir(parents=True, exist_ok=True)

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
            tqdm_class=_build_progress_tracker(expected_size),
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
        )
        _emit({"type": "result", **result})
    except Exception as exc:
        # The user sees the plain message; the raw error stays on stderr (log).
        _emit(download_failure_event(exc))
        print(f"ERROR: {_safe_error(exc)}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
