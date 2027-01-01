"""Which language a recording is spoken in, asked of tinyasr-cli after a transcript was saved.

It only reports what was heard. Main owns the rule and decides whether there is a doubt about the chosen language. The
sound is made from the recording itself, as it was recorded: the engines raise quiet speech, and the rule was measured
without that.
"""

from __future__ import annotations

import argparse
import json
import signal
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

from .qwen3_asr_bootstrap import configure_utf8_stdio
from .qwen3_asr_chunking import decode_wav_chunk, run_program

# Main ends the check by the length of the recording, so this only has to be longer than its limit.
LONGEST_RUN_SEC = 25 * 60 * 60.0


class CheckCancelledError(RuntimeError):
    """The person or the app ended the check."""


def detect(args: argparse.Namespace, cancel_check) -> Dict[str, Any]:
    """The likeliest language with the detector's own code, or None when nothing was heard."""
    sound = decode_wav_chunk(
        args.audio_path, Path(args.temp_root) / "language.wav", ffmpeg_path=args.ffmpeg_path, timeout=LONGEST_RUN_SEC,
        cancel_check=cancel_check)
    done = run_program(
        [args.program, "detect", str(sound), args.language_path, args.speech_path], timeout=LONGEST_RUN_SEC,
        cancel_check=cancel_check)
    answer = json.loads(done.stdout)
    if done.returncode != 0 or answer.get("success") is not True:
        raise RuntimeError(f"tinyasr-cli ended with {done.returncode}: {answer.get('error')}")
    first = answer["languages"][0] if answer["languages"] else {}
    return {"language": first.get("language"), "certainty": first.get("certainty"), "speechSeconds": answer["speech"]}


def main(argv: Optional[Sequence[str]] = None) -> int:
    configure_utf8_stdio()
    parser = argparse.ArgumentParser(description="Tell which language a recording is spoken in")
    for name in ("--audio-path", "--ffmpeg-path", "--program", "--language-path", "--speech-path", "--temp-root"):
        parser.add_argument(name, required=True)
    args = parser.parse_args(argv)
    # A signal handler may take no lock, so it only sets this. `run_program` looks at it while a child runs.
    received: List[int] = []

    def cancel_check() -> None:
        if received:
            raise CheckCancelledError("The language check was cancelled.")

    for name in ("SIGTERM", "SIGINT"):
        signal.signal(getattr(signal, name), lambda signum, _frame: received.append(signum))
    try:
        result = detect(args, cancel_check)
    except Exception as exc:
        sys.stderr.write(f"ERROR: {exc}\n")
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    from common.app_watch import end_with_app
    from common.process_priority import lower_process_priority
    end_with_app()
    lower_process_priority()
    raise SystemExit(main())
