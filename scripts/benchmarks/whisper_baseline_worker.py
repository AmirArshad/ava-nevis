#!/usr/bin/env python3
"""Fresh-process Whisper baseline worker for v0.5.0 performance measurement.

Invokes the unmodified production ``TranscriberService`` from
``backend/transcription/faster_whisper_transcriber.py`` (or
``backend/transcription/mlx_whisper_transcriber.py`` for ``--device mps``)
inside an isolated process and emits stage timings, CPU time, peak RSS, and
output metadata without retaining any transcript text or local user identifiers.
"""

from __future__ import annotations

import argparse
import json
import os
import resource
import sys
import time
from pathlib import Path
from typing import Any


def read_proc_status_bytes(status_path: Path = Path("/proc/self/status")) -> dict[str, int | None]:
    """Read VmRSS and VmHWM from /proc/self/status in bytes when available."""
    result: dict[str, int | None] = {"vm_rss_bytes": None, "vm_hwm_bytes": None}
    try:
        text = status_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return result
    for line in text.splitlines():
        if line.startswith("VmRSS:") or line.startswith("VmHWM:"):
            parts = line.split()
            if len(parts) >= 2:
                try:
                    kib = int(parts[1])
                    key = "vm_rss_bytes" if line.startswith("VmRSS:") else "vm_hwm_bytes"
                    result[key] = kib * 1024
                except ValueError:
                    pass
    return result


def peak_rss_bytes() -> int | None:
    """Return process peak resident set size in bytes."""
    try:
        value = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return int(value if sys.platform == "darwin" else value * 1024)
    except (AttributeError, OSError):
        return None


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--audio", required=True, type=Path, help="Input WAV audio path")
    parser.add_argument("--output", required=True, type=Path, help="Output Markdown transcript path")
    parser.add_argument("--model", default="small", help="Whisper model size (default: small)")
    parser.add_argument("--language", default="en", help="Language code (default: en)")
    parser.add_argument("--device", default="cpu", choices=("cpu", "cuda", "mps"), help="Target device")
    return parser.parse_args(argv)


def run_trial(args: argparse.Namespace) -> dict[str, Any]:
    from common.process_priority import lower_process_priority

    lower_process_priority()

    baseline_proc = read_proc_status_bytes()
    baseline_ru_maxrss = peak_rss_bytes()
    cpu_before = time.process_time()
    t_start = time.perf_counter()

    t_import0 = time.perf_counter()
    if args.device == "mps":
        from transcription.mlx_whisper_transcriber import TranscriberService
    else:
        from transcription.faster_whisper_transcriber import TranscriberService

    t_import1 = time.perf_counter()

    transcriber = TranscriberService(
        model_size=args.model,
        language=args.language,
        device=args.device,
    )

    t_load0 = time.perf_counter()
    transcriber.load_model()
    t_load1 = time.perf_counter()

    t_decode0 = time.perf_counter()
    results = transcriber.transcribe_file(
        str(args.audio),
        output_path=str(args.output),
        save_markdown=True,
    )
    t_decode1 = time.perf_counter()

    transcriber.cleanup()
    t_end = time.perf_counter()

    cpu_time_ms = (time.process_time() - cpu_before) * 1000.0
    after_proc = read_proc_status_bytes()
    ru_maxrss = peak_rss_bytes()

    versions: dict[str, Any] = {
        "python": sys.version.split()[0],
        "packaged_env": os.environ.get("AVANEVIS_PACKAGED") == "1",
        "hf_offline": os.environ.get("HF_HUB_OFFLINE") == "1",
    }
    if args.device == "mps":
        import importlib.metadata
        import mlx  # type: ignore[import-not-found]
        import mlx.core as mx  # type: ignore[import-not-found]
        import mlx_whisper  # type: ignore[import-not-found]

        versions["mlx_whisper"] = getattr(mlx_whisper, "__version__", "unavailable")
        mlx_version = getattr(mx, "__version__", None) or getattr(mlx, "__version__", None)
        if not mlx_version:
            try:
                mlx_version = importlib.metadata.version("mlx")
            except importlib.metadata.PackageNotFoundError:
                mlx_version = "unavailable"
        versions["mlx"] = mlx_version
    else:
        import ctranslate2  # type: ignore[import-not-found]
        import faster_whisper  # type: ignore[import-not-found]

        versions["faster_whisper"] = getattr(faster_whisper, "__version__", "unavailable")
        versions["ctranslate2"] = getattr(ctranslate2, "__version__", "unavailable")

    duration_s = float(results.get("duration") or 0.0)
    segments = results.get("segments") or []
    text = str(results.get("text") or "")
    raw_device = results.get("device", transcriber.device)
    normalized_device = "mps" if raw_device in ("metal", "mps") else raw_device

    return {
        "outcome": "success" if args.output.is_file() and len(segments) > 0 else "failed",
        "measurements_ms": {
            "import_ms": (t_import1 - t_import0) * 1000.0,
            "model_load_ms": (t_load1 - t_load0) * 1000.0,
            "decode_ms": (t_decode1 - t_decode0) * 1000.0,
            "worker_total_ms": (t_end - t_start) * 1000.0,
            "cpu_time_ms": cpu_time_ms,
        },
        "resources": {
            "baseline_ru_maxrss_bytes": baseline_ru_maxrss,
            "peak_rss_bytes": ru_maxrss,
            "baseline_vm_rss_bytes": baseline_proc["vm_rss_bytes"],
            "vm_hwm_bytes": after_proc["vm_hwm_bytes"],
            "vm_rss_after_bytes": after_proc["vm_rss_bytes"],
        },
        "output": {
            "duration_s": duration_s,
            "segment_count": len(segments),
            "text_char_count": len(text),
            "language": results.get("language"),
            "device": normalized_device,
            "compute_type": results.get("computeType", transcriber.compute_type),
            "output_bytes": args.output.stat().st_size if args.output.is_file() else 0,
        },
        "versions": versions,
    }


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    payload = run_trial(args)
    print(json.dumps(payload, sort_keys=True), flush=True)
    return 0 if payload["outcome"] == "success" else 1


if __name__ == "__main__":
    raise SystemExit(main())
