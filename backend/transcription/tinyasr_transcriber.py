"""One recording with the bundled tinyasr-cli: sound, words, speakers, transcript and captions.

Main has checked the program and the model files before it starts this job, and has run the speaker program, which has
ended by then. Nothing here imports onnxruntime. The program reads the whole recording in one pass on the processor.
"""

from __future__ import annotations

import argparse
import json
import logging
import re
import signal
import sys
import wave
from datetime import datetime, timezone
from itertools import groupby
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence

from diarization.guided_transcription import _nearest_turn, _turns_near, normalize_speaker_turns

from .captions import (
    build_caption_cues,
    build_captions_payload,
    hash_transcript_text,
    write_captions_sidecar_atomic,
    write_text_atomic,
)
from .evened_engines import EVENED_OUT
from .formatting import build_transcript_markdown, read_recorded_at
from .parakeet_segments import InvalidParakeetOutput, assemble, build_caption_words
from .qwen3_asr_bootstrap import configure_utf8_stdio, emit_progress
from .qwen3_asr_chunking import SAMPLE_RATE, Qwen3AsrChunkingError, decode_wav_chunk, run_program

_LOGGER = logging.getLogger(__name__)

ENGINE = "tinyasr"
ENGINE_LABEL = "TinyASR"
# Main ends a job by the length of the recording, so this only has to be longer than any of its limits.
LONGEST_RUN_SEC = 25 * 60 * 60.0
CHECK_TIMEOUT_SEC = 60.0
# In languages without spaces a "word" of the program can be a whole phrase. Its times are those of a segment.
LONGEST_WORD_SEC = 2.0
# The end marks of the scripts that the models write, with those that the program knows (native/tinyasr-cli/src/text.rs).
SENTENCE_END_RE = re.compile("[.!?…؟。｡？！।॥។።։۔။]$")

# What the program says about a failure, as the code that main knows. A model that does not load is no damaged file: main
# has just compared its bytes, so a Repair would find nothing to do.
_PROGRAM_CODES = {"audio": "TINYASR_AUDIO_INVALID"}


class TinyAsrError(RuntimeError):
    """A failure with the code that main stores."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class TinyAsrCancelledError(RuntimeError):
    """The person or the app ended the job."""


CancelCheck = Callable[[], None]


def prepare_sound(audio_path: str, temp_dir: str, *, ffmpeg_path: str, cancel_check: CancelCheck) -> Path:
    """The one place where the sound for TinyASR is made: 16 kHz, mono, 16 bit, in the folder of the job.

    Quiet speech is raised in this file, a block at a time. The recording itself is only read, and the language detector
    makes its own sound from it. If the sound cannot be evened out, TinyASR hears it as it was recorded. If that stops in
    the middle, for example on a full disk, the job ends like one whose sound could not be made.
    """
    try:
        sound = decode_wav_chunk(
            audio_path, Path(temp_dir) / "sound.wav", ffmpeg_path=ffmpeg_path, timeout=LONGEST_RUN_SEC, cancel_check=cancel_check)
    except Qwen3AsrChunkingError as exc:
        raise TinyAsrError("TINYASR_AUDIO_INVALID", str(exc)) from exc
    if not EVENED_OUT[ENGINE]:
        return sound
    try:
        from .evened_sound import PartlyEvenedError, even_out_wav

        try:
            even_out_wav(sound, cancel_check)
        except PartlyEvenedError as exc:
            raise TinyAsrError("TINYASR_AUDIO_INVALID", str(exc)) from exc
    except (TinyAsrCancelledError, TinyAsrError):
        raise
    except Exception as exc:
        _LOGGER.warning("Quiet speech is not raised: %s", type(exc).__name__)
    return sound


def run_tinyasr(
    program: str, sound: Path, model: str, detector: str, code: str, *, timeout: float, cancel_check: CancelCheck,
) -> Dict[str, Any]:
    """Run tinyasr-cli and return its answer, ``{"duration", "words", ...}``, or raise with the code of the failure."""
    done = run_program([program, str(sound), model, detector, code], timeout=timeout, cancel_check=cancel_check)
    try:
        answer = json.loads(done.stdout)
    except ValueError:
        answer = None
    if not isinstance(answer, dict):
        raise TinyAsrError("TINYASR_PROCESS_FAILED", f"tinyasr-cli ended with {done.returncode} and without an answer.")
    if done.returncode != 0 or answer.get("success") is not True:
        failure = str(answer.get("code") or "")
        raise TinyAsrError(_PROGRAM_CODES.get(failure, "TINYASR_PROCESS_FAILED"), f"{failure}: {answer.get('error')}")
    duration, words = answer.get("duration"), answer.get("words")
    if answer.get("language") != code or not isinstance(words, list) or not isinstance(duration, (int, float)) or duration < 0:
        raise TinyAsrError("TINYASR_INVALID_OUTPUT", "tinyasr-cli gave an answer that does not fit.")
    return answer


def assign_speakers(words: List[Dict[str, Any]], turns: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Give each word to whoever speaks for most of its time. Every word stays, with its own times.

    A "word" can be a phrase of up to 20 seconds with a short interjection in it, so the turns of one person count
    together. A word beside a turn belongs to it, because the two programs time a sound a little differently. A word with
    nobody near it has no speaker.
    """
    long_turns = normalize_speaker_turns(turns["speakerSegments"])
    known = {turn["speaker"] for turn in long_turns}
    # A speaker with only turns too short to transcribe is more often noise than one more person.
    brief_turns = [turn for turn in normalize_speaker_turns(turns.get("briefSpeakerSegments") or [], min_turn_seconds=0.0)
                   if turn["speaker"] in known]
    all_turns = sorted([*long_turns, *brief_turns], key=lambda turn: (turn["start"], turn["end"], turn["speaker"]))
    turns_near = _turns_near(all_turns)
    assigned = []
    for word in words:
        start, end = word["start"], word["end"]
        near = turns_near(start, end)
        spoken: Dict[str, float] = {}
        for turn in near:
            overlap = min(end, turn["end"]) - max(start, turn["start"])
            if overlap > 0:
                spoken[turn["speaker"]] = spoken.get(turn["speaker"], 0.0) + overlap
        if spoken:
            # Of two who speak equally long, the one who began first.
            assigned.append({**word, "speaker": max(spoken, key=lambda speaker: spoken[speaker])})
            continue
        turn = _nearest_turn(start, end, near)
        assigned.append({**word, "speaker": turn["speaker"]} if turn else word)
    return assigned


def _read_words(answer: Dict[str, Any]) -> List[Dict[str, Any]]:
    words = []
    for word in answer["words"]:
        if not isinstance(word, dict) or not isinstance(word.get("text"), str):
            raise TinyAsrError("TINYASR_INVALID_OUTPUT", "tinyasr-cli gave a word without text.")
        words.append({"start": word.get("start"), "end": word.get("end"), "text": word["text"], "join": word.get("join") is True})
    return words


def _build_captions(words: List[Dict[str, Any]], names: Dict[str, str], duration: float) -> tuple[List[Dict[str, Any]], str]:
    entries = build_caption_words(words, speaker_names=names)
    runs = [{"words": list(run)} for _speaker, run in groupby(entries, key=lambda entry: entry.get("speaker"))]
    cues, precision = build_caption_cues(runs, audio_duration=duration)
    has_phrases = any(word["end"] - word["start"] > LONGEST_WORD_SEC for word in words)
    return cues, "segment" if has_phrases else precision


def _describe_speakers(turns: Dict[str, Any], audio_path: str, segments: List[Dict[str, Any]]) -> Dict[str, Any]:
    """What is saved about the speakers, in the shape of the other engines."""
    speaker_segments = turns["speakerSegments"]
    return {
        "status": "completed",
        "model": str(turns.get("modelRef") or ""),
        "completedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "audioPath": audio_path,
        "speakerCount": int(turns.get("speakerCount") or len({turn["speaker"] for turn in speaker_segments})),
        "annotationSource": str(turns.get("annotationSource") or ""),
        "device": str(turns.get("device") or ""),
        "speakerSegments": speaker_segments,
        "segments": segments,
    }


def transcribe(args: argparse.Namespace, cancel_check: CancelCheck) -> Dict[str, Any]:
    """Write the transcript and its captions, and return the result for main."""
    turns = json.loads(Path(args.speaker_turns_json).read_text(encoding="utf-8")) if args.speaker_turns_json else None
    emit_progress(phase="preparing", message="Preparing audio for TinyASR...")
    sound = prepare_sound(args.audio_path, args.temp_root, ffmpeg_path=args.ffmpeg_path, cancel_check=cancel_check)
    emit_progress(phase="transcribing", message="Transcribing with TinyASR...")
    answer = run_tinyasr(
        args.program, sound, args.model_path, args.detector_path, args.language_code,
        timeout=LONGEST_RUN_SEC, cancel_check=cancel_check)

    duration = float(answer["duration"])
    words = _read_words(answer)
    try:
        assemble(words, duration, SENTENCE_END_RE)    # refuses times that are no numbers or outside the recording
        if turns is not None:
            words = assign_speakers(words, turns)
        segments = assemble(words, duration, SENTENCE_END_RE)
    except InvalidParakeetOutput as exc:
        raise TinyAsrError("TINYASR_INVALID_OUTPUT", str(exc)) from exc
    speakers = sorted({segment["speaker"] for segment in segments if segment.get("speaker")})
    names = {speaker: f"Speaker {index + 1}" for index, speaker in enumerate(speakers)}
    for segment in segments:
        if segment.get("speaker"):
            segment["speaker"] = names[segment["speaker"]]
    cues, precision = _build_captions(words, names, duration)

    markdown = build_transcript_markdown(
        audio_path=args.audio_path,
        language_label=args.language_name,
        duration=duration,
        segments=segments,
        engine_label=ENGINE_LABEL,
        include_speakers=turns is not None,
        dated_at=read_recorded_at(args.recorded_at),
    )
    if not segments:
        markdown += "\nNo speech transcribed.\n"
    captions = build_captions_payload(
        source_transcript_hash=hash_transcript_text(markdown), engine=ENGINE, cues=cues, timing_precision=precision)

    # The last moment for a cancel. From here on the transcript is written, and it stays.
    cancel_check()
    write_text_atomic(args.output_markdown, markdown)
    if cues:
        write_captions_sidecar_atomic(args.output_captions, captions)
    return {
        "engine": ENGINE,
        "modelId": args.model_id,
        "device": "cpu",
        "duration": duration,
        "text": " ".join(segment["text"] for segment in segments),
        "segments": segments,
        "captionCues": cues,
        "captionTimingPrecision": precision,
        **({"diarization": _describe_speakers(turns, args.audio_path, segments)} if turns is not None else {}),
    }


def check(args: argparse.Namespace, cancel_check: CancelCheck) -> Dict[str, Any]:
    """Whether the program loads the model and the detector: one second of silence."""
    sound = Path(args.temp_root) / "silence.wav"
    with wave.open(str(sound), "wb") as out:
        out.setparams((1, 2, SAMPLE_RATE, 0, "NONE", ""))
        out.writeframes(bytes(2 * SAMPLE_RATE))
    run_tinyasr(
        args.program, sound, args.model_path, args.detector_path, args.language_code,
        timeout=CHECK_TIMEOUT_SEC, cancel_check=cancel_check)
    return {"ok": True, "engine": ENGINE, "modelId": args.model_id}


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Transcribe one recording with tinyasr-cli")
    parser.add_argument("--mode", choices=("transcribe", "validate"), required=True)
    parser.add_argument("--program", required=True, help="tinyasr-cli")
    parser.add_argument("--model-path", required=True)
    parser.add_argument("--model-id", required=True)
    parser.add_argument("--detector-path", required=True)
    parser.add_argument("--language-code", required=True, help="The code that the model file has")
    parser.add_argument("--temp-root", required=True, help="The folder of this job; main removes it")
    parser.add_argument("--language-name", default="", help="For the header of the transcript")
    parser.add_argument("--audio-path", default="")
    parser.add_argument("--ffmpeg-path", default="ffmpeg")
    parser.add_argument("--speaker-turns-json", default="")
    parser.add_argument("--output-markdown", default="")
    parser.add_argument("--output-captions", default="")
    parser.add_argument("--recorded-at", default="")
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    configure_utf8_stdio()
    args = build_arg_parser().parse_args(argv)
    # A signal handler may take no lock, so it only sets this. `run_program` looks at it while a child runs.
    received: List[int] = []

    def cancel_check() -> None:
        if received:
            raise TinyAsrCancelledError("TinyASR transcription was cancelled.")

    for name in ("SIGTERM", "SIGINT"):
        signal.signal(getattr(signal, name), lambda signum, _frame: received.append(signum))
    try:
        result = (check if args.mode == "validate" else transcribe)(args, cancel_check)
    except TinyAsrCancelledError as exc:
        sys.stderr.write(f"ERROR: {exc}\n")
        return 128 + received[0]
    except TinyAsrError as exc:
        sys.stderr.write(f"ERROR: {exc.code}: {exc}\n")
        return 1
    except Exception as exc:
        sys.stderr.write(f"ERROR: TINYASR_PROCESS_FAILED: {exc}\n")
        return 1
    sys.stdout.write(json.dumps(result, ensure_ascii=False, allow_nan=False) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    from common.app_watch import end_with_app
    from common.process_priority import lower_process_priority
    end_with_app()
    lower_process_priority()
    raise SystemExit(main())
