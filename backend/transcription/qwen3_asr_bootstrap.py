"""CLI entrypoint for Qwen3-ASR transcription and runtime validation.

Zero ``onnxruntime`` imports. Configures UTF-8 stdio on Windows, emits
structured progress JSON lines on stderr (matching ``parseAiBackendProgressLine``),
writes the final JSON result on stdout, and on SIGTERM/SIGINT lets the job stop
its child process and remove its temp directory.
"""

from __future__ import annotations

import argparse
import json
import os
import signal
import sys
from pathlib import Path
from typing import Any, Dict, Optional, Sequence

if __package__:
    from .qwen3_asr_transcriber import (
        DEFAULT_CHUNK_TIMEOUT_SEC,
        DEFAULT_MODEL_ID,
        Qwen3AsrCancelledError,
        Qwen3AsrError,
        Qwen3AsrTranscriber,
        sanitize_context_terms,
    )
    from .qwen3_asr_chunking import DEFAULT_MAX_CHUNK_SEC
else:
    # Support direct script invocation without package context.
    _backend_dir = str(Path(__file__).resolve().parent.parent)
    if _backend_dir not in sys.path:
        sys.path.insert(0, _backend_dir)
    from transcription.qwen3_asr_transcriber import (  # type: ignore
        DEFAULT_CHUNK_TIMEOUT_SEC,
        DEFAULT_MODEL_ID,
        Qwen3AsrCancelledError,
        Qwen3AsrError,
        Qwen3AsrTranscriber,
        sanitize_context_terms,
    )
    from transcription.qwen3_asr_chunking import DEFAULT_MAX_CHUNK_SEC  # type: ignore


def configure_utf8_stdio() -> None:
    """Ensure stdout and stderr use UTF-8 on Windows so Farsi/Unicode never crashes."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def emit_progress(
    *,
    phase: str,
    message: str,
    percent: Optional[int] = None,
    chunk_index: Optional[int] = None,
    chunk_total: Optional[int] = None,
    status: Optional[str] = None,
) -> None:
    """Write one structured progress JSON line to stderr for ``parseAiBackendProgressLine``."""
    payload: Dict[str, Any] = {
        "type": "progress",
        "feature": "transcription",
        "phase": phase,
        "message": message,
    }
    if percent is not None:
        payload["percent"] = max(0, min(100, int(percent)))
    if chunk_index is not None:
        payload["chunkIndex"] = int(chunk_index)
    if chunk_total is not None:
        payload["chunkTotal"] = int(chunk_total)
    if status:
        payload["status"] = status
    sys.stderr.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stderr.flush()


def _load_context_terms(context_terms: str, context_file: str) -> str:
    parts = []
    if context_terms:
        parts.append(context_terms)
    if context_file:
        path = Path(context_file)
        if not path.is_file():
            raise Qwen3AsrError(f"Context file not found: {context_file}")
        parts.append(path.read_text(encoding="utf-8", errors="replace"))
    return sanitize_context_terms(" ".join(parts))


def _end_children_with_this_process() -> None:
    """On Windows, let the children end with this process, however it ends.

    A cancel there ends the process tree by force. A child that starts at that
    moment is not in the tree yet and would go on alone.
    """
    if sys.platform != "win32":
        return
    try:
        from summary_process_tree import join_kill_on_close_job, windows_api
        join_kill_on_close_job(windows_api())
    except OSError:
        pass


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="AvaNevis Qwen3-ASR CrispASR bootstrap CLI")
    parser.add_argument(
        "--mode",
        choices=("transcribe", "validate"),
        default="transcribe",
        help="Run transcription or runtime smoke validation.",
    )
    parser.add_argument("--runtime-bin", required=True, help="Path to crispasr executable.")
    parser.add_argument("--model-path", required=True, help="Path to Qwen3-ASR GGUF model file.")
    parser.add_argument(
        "--model-id",
        default=DEFAULT_MODEL_ID,
        help="Model ID (qwen3-asr-0.6b or qwen3-asr-1.7b).",
    )
    parser.add_argument(
        "--device",
        default="cpu",
        help="Compute device (cpu, cuda, metal).",
    )
    parser.add_argument("--audio-path", default="", help="Input audio path (required for transcribe).")
    parser.add_argument("--language", default="auto", help="Language hint (auto or ISO code like fa, en).")
    parser.add_argument("--context-terms", default="", help="Optional custom vocabulary / medical terms.")
    parser.add_argument("--context-file", default="", help="Optional UTF-8 file containing context terms.")
    parser.add_argument("--ffmpeg-path", default="", help="Optional explicit FFmpeg binary path.")
    parser.add_argument("--temp-root", default="", help="Optional path-jailed temp root directory.")
    parser.add_argument("--threads", type=int, default=None, help="Optional CPU thread count.")
    parser.add_argument("--output-markdown", default="", help="Optional output transcript Markdown path.")
    parser.add_argument("--output-captions", default="", help="Optional output captions sidecar JSON path.")
    parser.add_argument("--title", default="", help="Optional recording title metadata.")
    parser.add_argument(
        "--max-chunk-sec",
        type=float,
        default=DEFAULT_MAX_CHUNK_SEC,
        help="Maximum chunk duration in seconds (clamped <= 30s).",
    )
    parser.add_argument(
        "--chunk-timeout-sec",
        type=float,
        default=DEFAULT_CHUNK_TIMEOUT_SEC,
        help="Per-chunk CrispASR timeout in seconds.",
    )
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    configure_utf8_stdio()
    if sys.platform == "win32" and os.environ.get("AVANEVIS_PACKAGED") == "1":
        # CrispASR runs outside the bundle. Its loader needs Python's app-local
        # VC++ and OpenMP DLLs for both validation and transcription.
        os.environ["PATH"] = str(Path(sys.executable).parent) + os.pathsep + os.environ.get("PATH", "")
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    transcriber: Optional[Qwen3AsrTranscriber] = None
    received_signal: Dict[str, Optional[int]] = {"signum": None}

    def _handle_signal(signum: int, _frame: Any) -> None:
        received_signal["signum"] = signum
        if transcriber is not None:
            transcriber.cancel()

    prev_sigterm = None
    prev_sigint = None
    try:
        if hasattr(signal, "SIGTERM"):
            prev_sigterm = signal.signal(signal.SIGTERM, _handle_signal)
        if hasattr(signal, "SIGINT"):
            prev_sigint = signal.signal(signal.SIGINT, _handle_signal)
    except ValueError:
        # signal.signal only works on the main thread (e.g., if called from a worker thread in tests).
        pass

    try:
        context = _load_context_terms(args.context_terms, args.context_file)
        transcriber = Qwen3AsrTranscriber(
            runtime_bin=args.runtime_bin,
            model_path=args.model_path,
            model_id=args.model_id,
            device=args.device,
            language=args.language,
            context_terms=context,
            ffmpeg_path=args.ffmpeg_path or None,
            temp_root=args.temp_root or None,
            threads=args.threads,
            max_chunk_sec=args.max_chunk_sec,
            chunk_timeout_sec=args.chunk_timeout_sec,
        )
        if received_signal["signum"] is not None:
            transcriber.cancel()

        if args.mode == "validate":
            emit_progress(phase="validating", message="Validating Qwen3-ASR runtime...", percent=10)
            validation = transcriber.validate_runtime()
            emit_progress(phase="validating", message="Qwen3-ASR runtime ready.", percent=100, status="ready")
            sys.stdout.write(json.dumps(validation, ensure_ascii=False, allow_nan=False) + "\n")
            sys.stdout.flush()
            return 0

        if not args.audio_path:
            sys.stderr.write("ERROR: --audio-path is required when --mode transcribe\n")
            return 2

        emit_progress(phase="preparing", message="Preparing audio chunks...", percent=0)

        def _on_progress(done_chunks: int, total_chunks: int, percent: int) -> None:
            if total_chunks <= 0:
                emit_progress(phase="transcribing", message="No audio to transcribe.", percent=100)
                return
            if done_chunks == 0:
                emit_progress(
                    phase="transcribing",
                    message=f"Transcribing {total_chunks} audio chunk(s)...",
                    percent=0,
                    chunk_index=0,
                    chunk_total=total_chunks,
                )
            else:
                emit_progress(
                    phase="transcribing",
                    message=f"Transcribed chunk {done_chunks} of {total_chunks}...",
                    percent=percent,
                    chunk_index=done_chunks,
                    chunk_total=total_chunks,
                )

        result = transcriber.transcribe_file(
            args.audio_path,
            output_path=args.output_markdown or None,
            save_markdown=bool(args.output_markdown),
            captions_output_path=args.output_captions or None,
            progress_callback=_on_progress,
        )
        if args.title:
            result["title"] = args.title

        sys.stdout.write(json.dumps(result, ensure_ascii=False, allow_nan=False) + "\n")
        sys.stdout.flush()
        return 0
    except Qwen3AsrCancelledError as exc:
        sys.stderr.write(f"ERROR: {exc}\n")
        signum = received_signal["signum"]
        return (128 + signum) if signum else 130
    except Qwen3AsrError as exc:
        sys.stderr.write(f"ERROR: {exc}\n")
        return 1
    except Exception as exc:
        sys.stderr.write(f"ERROR: Unexpected Qwen3-ASR failure: {exc}\n")
        return 1
    finally:
        if transcriber is not None:
            transcriber.unload_model()
        try:
            if prev_sigterm is not None:
                signal.signal(signal.SIGTERM, prev_sigterm)
            if prev_sigint is not None:
                signal.signal(signal.SIGINT, prev_sigint)
        except ValueError:
            pass


if __name__ == "__main__":
    _end_children_with_this_process()
    raise SystemExit(main())
