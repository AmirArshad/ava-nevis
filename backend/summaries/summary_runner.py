"""User-triggered local summary generation runner."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional

from common.sensitive_text import redact_sensitive_text
from meetings.normalization import normalize_recording_tag
from meetings.speaker_names import normalize_speaker_names, speaker_names_hash

from .llama_runtime import (
    LLAMA_API_KEY_ENV,
    LLAMA_CONTEXT_TOKENS,
    LLAMA_SERVER_URL_ENV,
    LlamaServerHttpError,
    SUMMARY_ERROR_CONTEXT_OVERFLOW,
    SummaryRuntimeError,
    apply_inference_descriptor,
    build_summary_progress_event,
    count_llama_server_messages_tokens,
    fetch_llama_server_facts,
    llama_build_from_folder,
    load_summary_prompt_messages,
    resolve_llama_runtime,
    run_llama_prompt,
    smoke_test_llama_runtime,
    validate_loopback_server_url,
)
from .summary_language import (
    LANGUAGE_NAMES,
    LANGUAGE_POLICY_VERSION,
    OTHER_LANGUAGE,
    PASSED,
    UNSURE,
    SummaryLanguageError,
    check_output_language,
    is_model_language_supported,
    language_instruction,
    language_reminder,
    weekday_rule,
)
from .run_stats import SummaryRunStats
from .sidecar_io import save_summary_outputs, sidecar_paths
from .templates import RETRY_TEXT_LIMITS, TEMPLATE_VERSION, build_summary_json_schema, get_template, resolve_template_id
from .summary_pipeline import (
    SummaryOutputTruncatedError,
    SummaryValidationError,
    assert_summary_grounded_in_transcript,
    may_deny_transcript,
    build_chunk_summary_messages,
    build_final_merge_messages,
    chunk_transcript,
    clear_summary_timestamps,
    end_limited_texts,
    estimate_diarized_token_count,
    get_summary_profile,
    normalize_transcript_segments,
    parse_markdown_transcript,
    repair_summary_json,
    sanitize_prompt_control_tokens,
    validate_summary_json,
    summary_json_schema_instruction,
)


DEFAULT_PROFILE = "balanced"
# Who named the summary language: it follows the recording, or a person picked one.
LANGUAGE_SOURCES = ("recording", "chosen")
TRANSCRIPT_CHANGED_MESSAGE = "The transcript changed. Open Prepare summary and try again."
MAX_SUMMARY_REPAIR_ATTEMPTS = 1
UNGROUNDED_RETRY_MESSAGE = "Regenerating summary after ungrounded model output."
MAX_CHUNK_OVERFLOW_SPLITS = 3
MAX_CHUNK_CALIBRATION_PASSES = 3
MAX_TOKEN_COUNT_FAILURES = 3
CHUNK_PROMPT_TOKEN_RESERVE = 6000
CONTEXT_SAFETY_MARGIN_TOKENS = 512
# Second try after a reply that was cut off. 6 is only safe together with RETRY_TEXT_LIMITS: without them, long
# recordings were cut off again and got no summary.
RETRY_SECTION_ITEMS = 6
JSON_REPAIR_OUTPUT_BYTE_LIMIT = 12000


def _safe_message(message: Any) -> str:
    return redact_sensitive_text(message)


def emit_progress(
    meeting_id: str,
    phase: str,
    message: str,
    *,
    chunk_index: Optional[int] = None,
    chunk_total: Optional[int] = None,
    error_code: Optional[str] = None,
    error_details: Optional[Dict[str, Any]] = None,
) -> None:
    event = {
        "type": "progress",
        "feature": "summary",
        **build_summary_progress_event(
            meeting_id=meeting_id,
            phase=phase,
            message=_safe_message(message),
            chunk_index=chunk_index,
            chunk_total=chunk_total,
            error_code=error_code,
            error_details=error_details,
        ),
    }
    print(json.dumps(event), file=sys.stderr, flush=True)


def hash_transcript_text(transcript_text: str) -> str:
    return f"sha256:{hashlib.sha256(str(transcript_text or '').encode('utf-8')).hexdigest()}"


def read_transcript_text(transcript_path: str) -> str:
    return Path(transcript_path).read_text(encoding="utf-8", errors="replace")


def _is_speaker_segment(segment: Any) -> bool:
    return (isinstance(segment, dict) and isinstance(segment.get("text"), str)
            and isinstance(segment.get("speaker"), (str, type(None))))


def load_summary_segments(transcript_path: str, speakers_json_path: Optional[str] = None, speaker_names: Optional[Dict[str, str]] = None) -> List[Dict[str, Any]]:
    transcript_text = read_transcript_text(transcript_path)
    normalized_names = normalize_speaker_names(speaker_names)
    if speakers_json_path:
        try:
            payload = json.loads(Path(speakers_json_path).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            payload = None  # Missing or damaged. The transcript holds the same words.
        segments = payload.get("segments") if isinstance(payload, dict) else None
        if (isinstance(segments, list) and segments and all(map(_is_speaker_segment, segments))
                and payload.get('sourceTranscriptHash') == hash_transcript_text(transcript_text)):
            return [{**segment, "speaker": normalized_names.get(segment.get("speaker")) or segment.get("speaker")}
                    for segment in segments]

    return [{**segment, "speaker": normalized_names.get(segment.get("speaker")) or segment.get("speaker")}
            for segment in parse_markdown_transcript(transcript_text)]


def write_prompt(
    path: Path,
    prompt: str,
    *,
    messages: Optional[List[Dict[str, str]]] = None,
    response_format: Optional[Dict[str, Any]] = None,
) -> None:
    path.write_text(prompt, encoding="utf-8")
    messages_path = path.with_name(f"{path.name}.messages.json")
    if messages is not None:
        messages_path.write_text(json.dumps(messages, ensure_ascii=False), encoding="utf-8")
    elif messages_path.exists():
        try:
            messages_path.unlink()
        except OSError:
            pass
    schema_path = path.with_name(f"{path.name}.schema.json")
    if response_format is not None:
        schema_path.write_text(json.dumps(response_format, ensure_ascii=False), encoding="utf-8")
    elif schema_path.exists():
        try:
            schema_path.unlink()
        except OSError:
            pass


def build_truncation_retry_messages(prompt_path: Path) -> List[Dict[str, str]]:
    """Build structured [system, user] messages to regenerate more concisely after truncation.

    Never quotes the truncated runaway output back to the model; preserves
    system/user role isolation from the original grounded prompt.
    """
    brevity_directive = (
        "The previous response reached the output token limit before completing the JSON object. "
        "Regenerate a tighter, more concise compact single-line JSON summary from the transcript: "
        "keep each summary or detail to one short sentence, merge repeated points into unique items, "
        f"keep at most {RETRY_SECTION_ITEMS} items per section, and include at most 2 key timestamps per item."
    )
    original_messages = load_summary_prompt_messages(str(prompt_path))
    if original_messages and original_messages[0].get("role") == "system":
        return [
            {
                "role": "system",
                "content": f"{original_messages[0]['content']}\n\n{brevity_directive}",
            },
            *original_messages[1:],
        ]
    return [
        {"role": "system", "content": brevity_directive},
        *original_messages,
    ]


def build_json_repair_messages(
    raw_output: str,
    language: Optional[str] = None,
    grounded_prompt: str = "",
    *,
    transcript_language: Optional[str] = None,
    tag: Optional[str] = None,
    output_byte_limit: int = JSON_REPAIR_OUTPUT_BYTE_LIMIT,
) -> List[Dict[str, str]]:
    """Build structured [system, user] messages for JSON repair.

    Untrusted transcript/grounded source and malformed model output stay
    strictly in ``role: user`` so injected delimiters can never cross into
    ``role: system`` (H6).
    """
    template = get_template(tag, fallback="meeting")
    system_text = "\n\n".join([
        template["repair_persona"],
        "Return only a corrected JSON object using the required summary schema. Do not include markdown or commentary.",
        language_instruction(language) if language else "Preserve the transcript language.",
        summary_json_schema_instruction(template["template_id"]),
    ])
    bounded_limit = max(0, int(output_byte_limit))
    # The weekdays move from the end of the quoted prompt to the end of this one. A merge has none.
    weekdays = weekday_rule(language, transcript_language)
    if not grounded_prompt.endswith(weekdays):
        transcript_language = None
    grounded_prompt = grounded_prompt.removesuffix(weekdays)
    user_text = "\n\n".join([
        "Original grounded instructions and source (keep to their evidence):",
        grounded_prompt,
        "Invalid model output (quoted data):",
        # Match the byte-based chunk estimate: at most 3,000 estimated tokens
        # of quoted output, leaving reserve for instructions/template overhead.
        sanitize_prompt_control_tokens(raw_output).encode("utf-8")[:bounded_limit].decode("utf-8", errors="ignore"),
        *([language_reminder(language, transcript_language)] if language else []),
    ])
    return [
        {"role": "system", "content": system_text},
        {"role": "user", "content": user_text},
    ]


def build_json_repair_prompt(
    raw_output: str,
    language: Optional[str] = None,
    grounded_prompt: str = "",
    *,
    tag: Optional[str] = None,
) -> str:
    messages = build_json_repair_messages(raw_output, language, grounded_prompt, tag=tag)
    return "\n\n".join(msg["content"] for msg in messages)


def _overflow_error(prompt_tokens: int, context_tokens: Optional[int]) -> LlamaServerHttpError:
    details: Dict[str, Any] = {"promptTokens": int(prompt_tokens)}
    if isinstance(context_tokens, int) and not isinstance(context_tokens, bool) and context_tokens > 0:
        details["contextTokens"] = context_tokens
        message = (
            f"Local summary prompt ({details['promptTokens']} tokens) "
            f"exceeds the model context ({context_tokens} tokens)."
        )
    else:
        message = "Local summary prompt exceeds the model context size."
    return LlamaServerHttpError(message, code=SUMMARY_ERROR_CONTEXT_OVERFLOW, details=details)


def run_summary_prompt_with_repair(
    *,
    meeting_id: str,
    runtime: Dict[str, Any],
    prompt_path: Path,
    max_tokens: int,
    run_prompt: Callable[[Dict[str, Any], str, int], str],
    work_path: Path,
    repair_name: str,
    chunk_text: str = "",
    language: Optional[str] = None,
    transcript_language: Optional[str] = None,
    tag: Optional[str] = None,
    count_tokens: Optional[Callable[[List[Dict[str, str]]], int]] = None,
    max_prompt_tokens: Optional[int] = None,
    context_tokens: Optional[int] = None,
) -> tuple[Dict[str, Any], Optional[str]]:
    """Return the summary and what its language check says: PASSED, UNSURE, or None without a language.

    A summary that does not pass gets one more try, within the same budget as a repair. After
    that the better of the two is kept as UNSURE: a finished summary is never thrown away.
    A first reply that mentions a missing transcript gets the same second try. It is used only
    when that try gives nothing better, and never when it is a refusal and little else.
    """

    def language_verdict(summary: Dict[str, Any]) -> str:
        return check_output_language(
            summary,
            language,
            runtime,
            run_prompt,
            work_path,
            repair_name,
            tag=template_id,
            transcript_language=transcript_language,
            count_tokens=count_tokens,
            max_prompt_tokens=max_prompt_tokens,
        )

    current_prompt_path = prompt_path
    last_error: Optional[ValueError] = None
    doubtful: Optional[Dict[str, Any]] = None
    held: Optional[Dict[str, Any]] = None
    template_id = resolve_template_id(tag, fallback="meeting") if tag is not None else None
    summary_schema = build_summary_json_schema(template_id or "meeting")

    for attempt in range(0, MAX_SUMMARY_REPAIR_ATTEMPTS + 1):
        raw_output = ""
        try:
            raw_output = run_prompt(runtime, str(current_prompt_path), max_tokens)
            summary = repair_summary_json(raw_output, tag=template_id)
            if isinstance(last_error, SummaryOutputTruncatedError):
                summary = end_limited_texts(summary, RETRY_TEXT_LIMITS)
            summary = assert_summary_grounded_in_transcript(summary, chunk_text, tag=template_id)
            if attempt == 0 and may_deny_transcript(summary, chunk_text, tag=template_id):
                held = summary
                emit_progress(meeting_id, "json-repair", UNGROUNDED_RETRY_MESSAGE)
                continue
            if not language:
                return summary, None
            verdict = language_verdict(summary)
            if verdict == PASSED:
                return summary, PASSED
            # The later one, unless it is certainly in another language.
            if doubtful is None or verdict != OTHER_LANGUAGE:
                doubtful = summary
            if attempt >= MAX_SUMMARY_REPAIR_ATTEMPTS:
                break
            emit_progress(
                meeting_id, "json-repair",
                f"Trying again to write the summary in {LANGUAGE_NAMES.get(language, language)}…",
            )
            current_prompt_path = prompt_path
        except (SummaryRuntimeError, OSError, subprocess.SubprocessError):
            # The second try failed or timed out: the first summary is kept.
            if doubtful is None and held is None:
                raise
            break
        except SummaryValidationError as exc:
            last_error = exc
            if attempt >= MAX_SUMMARY_REPAIR_ATTEMPTS:
                break

            truncated = isinstance(exc, SummaryOutputTruncatedError)
            denied_transcript = "denied transcript content" in str(exc)
            emit_progress(
                meeting_id,
                "json-repair",
                "Regenerating a more concise summary after reaching the output length limit."
                if truncated
                else UNGROUNDED_RETRY_MESSAGE
                if denied_transcript
                else "Repairing malformed summary JSON.",
            )
            if denied_transcript:
                # Re-run the original grounded prompt; repairing the denial JSON
                # just teaches the model to polish an empty summary.
                current_prompt_path = prompt_path
                continue

            if truncated:
                # Never quote a truncated/runaway reply back into repair: it invites
                # the model to repeat the same runaway list and hit the limit again.
                retry_prompt_path = work_path / f"{repair_name}-retry-{attempt + 1}.prompt.txt"
                retry_messages = build_truncation_retry_messages(prompt_path)
                if count_tokens is not None and max_prompt_tokens is not None:
                    retry_tokens = count_tokens(retry_messages)
                    if retry_tokens > max_prompt_tokens:
                        raise _overflow_error(retry_tokens, context_tokens)
                write_prompt(
                    retry_prompt_path,
                    "\n\n".join(msg["content"] for msg in retry_messages),
                    messages=retry_messages,
                    response_format=build_summary_json_schema(
                        template_id or "meeting",
                        max_timestamps=2,
                        max_section_items=RETRY_SECTION_ITEMS,
                        text_limits=RETRY_TEXT_LIMITS,
                    ),
                )
                current_prompt_path = retry_prompt_path
                continue

            repair_prompt_path = work_path / f"{repair_name}-repair-{attempt + 1}.prompt.txt"
            grounded_prompt = prompt_path.read_text(encoding="utf-8")
            output_limit = JSON_REPAIR_OUTPUT_BYTE_LIMIT
            repair_messages = build_json_repair_messages(
                raw_output,
                language,
                grounded_prompt,
                transcript_language=transcript_language,
                tag=template_id,
                output_byte_limit=output_limit,
            )
            if count_tokens is not None and max_prompt_tokens is not None:
                repair_tokens = count_tokens(repair_messages)
                while repair_tokens > max_prompt_tokens and output_limit > 0:
                    output_limit = output_limit // 2 if output_limit > 64 else 0
                    repair_messages = build_json_repair_messages(
                        raw_output,
                        language,
                        grounded_prompt,
                        transcript_language=transcript_language,
                        tag=template_id,
                        output_byte_limit=output_limit,
                    )
                    repair_tokens = count_tokens(repair_messages)
                if repair_tokens > max_prompt_tokens:
                    raise _overflow_error(repair_tokens, context_tokens)
            write_prompt(
                repair_prompt_path,
                "\n\n".join(msg["content"] for msg in repair_messages),
                messages=repair_messages,
                response_format=summary_schema,
            )
            current_prompt_path = repair_prompt_path

    if held is not None:
        # The second try failed, was a refusal, or is in doubt about its language.
        if not language:
            return held, None
        if language_verdict(held) == PASSED:
            return held, PASSED
        doubtful = doubtful or held
    if doubtful is not None:
        return doubtful, UNSURE
    raise last_error or SummaryValidationError("summary JSON repair failed")


def _context_safety_margin(context_tokens: int) -> int:
    return min(CONTEXT_SAFETY_MARGIN_TOKENS, max(16, int(context_tokens) // 16))


def _make_chunk_from_segments(segments: List[Dict[str, Any]], index: int) -> Dict[str, Any]:
    text = "\n".join(item["line"] for item in segments)
    return {
        "index": index,
        "start": segments[0]["start"],
        "end": segments[-1]["end"],
        "text": text,
        "segments": [dict(item) for item in segments],
        "estimatedTokens": estimate_diarized_token_count(text),
    }


def _split_chunk_in_half(chunk: Dict[str, Any]) -> Optional[tuple[Dict[str, Any], Dict[str, Any]]]:
    segments = list(chunk.get("segments") or [])
    if len(segments) >= 2:
        mid = len(segments) // 2
        return (
            _make_chunk_from_segments(segments[:mid], int(chunk.get("index") or 1)),
            _make_chunk_from_segments(segments[mid:], int(chunk.get("index") or 1)),
        )
    if len(segments) != 1:
        return None
    seg = segments[0]
    raw_text = str(seg.get("text") or "")
    if len(raw_text) <= 1:
        return None
    mid = len(raw_text) // 2
    split_pos = raw_text.rfind(" ", 1, mid + max(1, mid // 4))
    if split_pos <= 0:
        split_pos = raw_text.find(" ", mid)
    if split_pos <= 0 or split_pos >= len(raw_text) - 1:
        split_pos = mid
    left_text = raw_text[:split_pos].strip()
    right_text = raw_text[split_pos:].strip()
    if not left_text or not right_text:
        return None
    full_line = str(seg.get("line") or "")
    prefix = full_line[:-len(raw_text)] if raw_text and full_line.endswith(raw_text) else ""
    left_seg = {**seg, "text": left_text, "line": prefix + left_text}
    right_seg = {**seg, "text": right_text, "line": prefix + right_text}
    return (
        _make_chunk_from_segments([left_seg], int(chunk.get("index") or 1)),
        _make_chunk_from_segments([right_seg], int(chunk.get("index") or 1)),
    )


def _merge_chunk_summaries(
    *,
    meeting_id: str,
    chunk_summaries: List[Dict[str, Any]],
    runtime: Dict[str, Any],
    profile: str,
    profile_config: Dict[str, Any],
    language: Optional[str],
    transcript_language: Optional[str],
    template_id: str,
    timed: bool,
    run_prompt: Callable[[Dict[str, Any], str, int], str],
    work_path: Path,
    count_tokens: Optional[Callable[[List[Dict[str, str]]], int]],
    max_prompt_tokens: Optional[int],
    context_tokens: Optional[int],
    run_stats: SummaryRunStats,
) -> tuple[Dict[str, Any], Optional[str]]:
    """Return the final summary and the language check of the merge that wrote it."""
    summary_schema = build_summary_json_schema(template_id)
    max_output_tokens = int(profile_config["max_output_tokens"])
    merge_counter = 0
    language_check: Optional[str] = None

    def run_one_merge(items: List[Dict[str, Any]], overflow_depth: int = 0) -> Dict[str, Any]:
        nonlocal merge_counter, language_check
        merge_counter += 1
        repair_name = "final-merge" if len(items) == len(chunk_summaries) and merge_counter == 1 else f"merge-{merge_counter}"
        merge_messages = build_final_merge_messages(items, profile=profile, language=language, tag=template_id)
        merge_prompt_path = work_path / f"{repair_name}.prompt.txt"
        write_prompt(
            merge_prompt_path,
            "\n\n".join(msg["content"] for msg in merge_messages),
            messages=merge_messages,
            response_format=summary_schema,
        )
        try:
            merged, language_check = run_summary_prompt_with_repair(
                meeting_id=meeting_id,
                runtime=runtime,
                prompt_path=merge_prompt_path,
                max_tokens=max_output_tokens,
                run_prompt=run_prompt,
                work_path=work_path,
                repair_name=repair_name,
                language=language,
                transcript_language=transcript_language,
                chunk_text="\n".join(str((item or {}).get("summary") or "") for item in items),
                tag=template_id,
                count_tokens=count_tokens,
                max_prompt_tokens=max_prompt_tokens,
                context_tokens=context_tokens,
            )
        except LlamaServerHttpError as exc:
            if (
                exc.code != SUMMARY_ERROR_CONTEXT_OVERFLOW
                or overflow_depth >= MAX_CHUNK_OVERFLOW_SPLITS
                or len(items) < 3
            ):
                raise
            run_stats.add("splits")
            mid = len(items) // 2
            left = run_one_merge(items[:mid], overflow_depth + 1) if mid >= 2 else items[0]
            right = run_one_merge(items[mid:], overflow_depth + 1) if len(items) - mid >= 2 else items[-1]
            return run_one_merge([left, right], overflow_depth + 1)
        run_stats.add("merges")
        if not timed:
            merged = clear_summary_timestamps(merged, tag=template_id)
        return merged

    def fits_merge(items: List[Dict[str, Any]]) -> tuple[bool, int]:
        if count_tokens is None or max_prompt_tokens is None:
            return True, 0
        msgs = build_final_merge_messages(items, profile=profile, language=language, tag=template_id)
        tokens = count_tokens(msgs)
        return tokens <= max_prompt_tokens, tokens

    current = list(chunk_summaries)
    emit_progress(meeting_id, "final-merge", "Merging chunk summaries.")
    while len(current) > 1:
        fits, total_tokens = fits_merge(current)
        if fits:
            return run_one_merge(current), language_check

        # Partition into maximal fitting batches (k >= 2), carrying lone items forward.
        next_level: List[Dict[str, Any]] = []
        pos = 0
        merged_any = False
        first_fail_tokens = total_tokens
        while pos < len(current):
            remaining = len(current) - pos
            if remaining == 1:
                next_level.append(current[pos])
                break
            pair_fits, pair_tokens = fits_merge(current[pos:pos + 2])
            if not pair_fits:
                first_fail_tokens = pair_tokens
                next_level.append(current[pos])
                pos += 1
                continue
            low, high = 2, remaining
            while low < high:
                mid = (low + high + 1) // 2
                ok, _ = fits_merge(current[pos:pos + mid])
                if ok:
                    low = mid
                else:
                    high = mid - 1
            batch = current[pos:pos + low]
            pos += low
            next_level.append(run_one_merge(batch))
            merged_any = True

        # Strict-progress guard: if no batch of >= 2 items fit, fail cleanly.
        if not merged_any or len(next_level) >= len(current):
            raise _overflow_error(first_fail_tokens, context_tokens)
        current = next_level

    return current[0], language_check


def resolve_chunk_token_budget(runtime: Dict[str, Any], profile_config: Dict[str, Any]) -> int:
    profile_budget = int(profile_config["chunk_tokens"])
    context_tokens = int(runtime.get("contextTokens") or 0)
    max_output_tokens = int(profile_config["max_output_tokens"])
    if context_tokens <= 0:
        return profile_budget

    context_budget = context_tokens - max_output_tokens - CHUNK_PROMPT_TOKEN_RESERVE
    if context_budget <= 0:
        return profile_budget
    return max(profile_budget, context_budget)


def _build_server_token_counter(
    runtime: Dict[str, Any],
    run_stats: SummaryRunStats,
) -> tuple[Optional[Callable[[List[Dict[str, str]]], int]], Optional[int]]:
    server_url = str(runtime.get("serverUrl") or "").strip()
    if not server_url:
        return None, None
    server_token = str(runtime.get("serverToken") or "")
    effective_context, build = fetch_llama_server_facts(server_url, server_token)
    run_stats.set_runtime(build=build, context_tokens=effective_context)
    if effective_context is None:
        raw_ctx = runtime.get("contextTokens")
        effective_context = int(raw_ctx) if isinstance(raw_ctx, int) and not isinstance(raw_ctx, bool) and raw_ctx > 0 else LLAMA_CONTEXT_TOKENS

    # One failed count falls back to the estimate for that prompt only. Counting
    # stops for the rest of the job after several failures in a row, so a dead
    # endpoint cannot spend the job's time budget on timeouts.
    state = {"failures": 0}
    template_state: Dict[str, Any] = {}

    def count_tokens(messages: List[Dict[str, str]]) -> int:
        if state["failures"] < MAX_TOKEN_COUNT_FAILURES:
            try:
                tokens = count_llama_server_messages_tokens(
                    runtime,
                    messages,
                    server_url=server_url,
                    server_token=server_token,
                    template_state=template_state,
                )
                state["failures"] = 0
                if template_state.get("exact"):
                    run_stats.remember_tokens(messages, tokens)
                return tokens
            except SummaryRuntimeError:
                state["failures"] += 1
        return sum(estimate_diarized_token_count(str(m.get("content") or "")) + 16 for m in messages)

    return count_tokens, effective_context


def _rechunk_to_measured_budget(
    segments: List[Dict[str, Any]],
    chunks: List[Dict[str, Any]],
    *,
    measure_chunk: Callable[[Dict[str, Any]], int],
    max_prompt_tokens: int,
    overhead_tokens: int,
) -> List[Dict[str, Any]]:
    """Chunk again with a smaller budget when measured prompts are too big.

    The byte estimate undercounts some text (dense scripts, some languages).
    Halving each oversized chunk would leave every chunk half empty and nearly
    double the number of model calls, so shrink the budget by the worst measured
    tokens-per-estimate ratio and chunk the transcript again. Chunks that already
    fit are left exactly as they are.
    """
    text_budget = max_prompt_tokens - overhead_tokens
    for _ in range(MAX_CHUNK_CALIBRATION_PASSES):
        # Only chunks that are over the budget set the ratio. A short chunk
        # that fits can have a noisy ratio and must not shrink the others.
        worst_density = 0.0
        for chunk in chunks:
            measured = measure_chunk(chunk)
            if measured <= max_prompt_tokens:
                continue
            estimated = max(1, int(chunk.get("estimatedTokens") or 1))
            worst_density = max(worst_density, (measured - overhead_tokens) / estimated)
        if worst_density <= 0:
            break
        current_budget = max(int(chunk.get("estimatedTokens") or 1) for chunk in chunks)
        calibrated = int(text_budget / worst_density * 0.98)
        if calibrated < 1 or calibrated >= current_budget:
            break
        chunks = chunk_transcript(
            segments,
            max_tokens=calibrated,
            overlap_segments=1,
            token_estimator=estimate_diarized_token_count,
        )
    return chunks


def generate_summary_from_segments(
    *,
    meeting_id: str,
    segments: Iterable[Dict[str, Any]],
    runtime: Dict[str, Any],
    profile: str = DEFAULT_PROFILE,
    language: Optional[str] = None,
    transcript_language: Optional[str] = None,
    tag: Optional[str] = None,
    run_prompt: Callable[[Dict[str, Any], str, int], str],
    run_stats: Optional[SummaryRunStats] = None,
) -> tuple[Dict[str, Any], Optional[str]]:
    """Return the summary, written in `language`, and the language check of its final text.

    Only the text the user gets counts: a doubtful chunk is merged into a new text, which is
    checked again. `transcript_language` is a hint for the prompt and for the check.
    """
    run_stats = run_stats or SummaryRunStats()
    run_prompt = run_stats.watch(run_prompt)
    segments = list(segments)
    template_id = resolve_template_id(tag, fallback="other")
    profile_config = get_summary_profile(profile)
    max_output_tokens = int(profile_config["max_output_tokens"])

    def chunk_prompt(chunk: Dict[str, Any]) -> List[Dict[str, str]]:
        return build_chunk_summary_messages(
            chunk, profile=profile, language=language, transcript_language=transcript_language, tag=template_id,
        )

    count_tokens, effective_context = _build_server_token_counter(runtime, run_stats)
    max_prompt_tokens: Optional[int] = None
    if count_tokens is not None and effective_context is not None:
        safety_margin = _context_safety_margin(effective_context)
        max_prompt_tokens = effective_context - max_output_tokens - safety_margin
        overhead_tokens = count_tokens(chunk_prompt({"index": 1, "text": ""}))
        if max_prompt_tokens <= 0 or overhead_tokens > max_prompt_tokens:
            raise _overflow_error(overhead_tokens, effective_context)
        initial_chunk_budget = max(1, max_prompt_tokens - overhead_tokens)
    else:
        initial_chunk_budget = resolve_chunk_token_budget(runtime, profile_config)

    chunks = chunk_transcript(
        segments,
        max_tokens=initial_chunk_budget,
        overlap_segments=1,
        token_estimator=estimate_diarized_token_count,
    )
    if not chunks:
        raise SummaryValidationError("Transcript has no summary-ready segments.")
    if count_tokens is not None and max_prompt_tokens is not None:
        chunks = _rechunk_to_measured_budget(
            segments,
            chunks,
            measure_chunk=lambda chunk: count_tokens(chunk_prompt(chunk)),
            max_prompt_tokens=max_prompt_tokens,
            overhead_tokens=overhead_tokens,
        )

    # Prompt rules alone do not stop small models from inventing times for untimed speech.
    timed = any(segment.get("start") is not None and segment.get("end") is not None for segment in segments)

    chunk_summaries: List[Dict[str, Any]] = []
    language_check: Optional[str] = None
    with tempfile.TemporaryDirectory(prefix="avanevis-summary-") as work_dir:
        work_path = Path(work_dir)
        summary_schema = build_summary_json_schema(template_id)
        pending: List[tuple[Dict[str, Any], int]] = [(chunk, 0) for chunk in chunks]
        while pending:
            chunk, overflow_depth = pending.pop(0)
            # Pre-flight exact token measurement: split before sending if over budget.
            if count_tokens is not None and max_prompt_tokens is not None:
                candidate = dict(chunk)
                candidate["index"] = len(chunk_summaries) + 1
                actual_tokens = count_tokens(chunk_prompt(candidate))
                if actual_tokens > max_prompt_tokens:
                    halves = _split_chunk_in_half(chunk)
                    if halves is None:
                        raise _overflow_error(actual_tokens, effective_context)
                    run_stats.add("splits")
                    pending.insert(0, (halves[1], overflow_depth))
                    pending.insert(0, (halves[0], overflow_depth))
                    continue

            # Number by finished chunks, so a chunk that is split and retried
            # does not use up a number and report "3 of 2".
            active_chunk = {**chunk, "index": len(chunk_summaries) + 1}
            chunk_total = len(chunk_summaries) + 1 + len(pending)
            emit_progress(
                meeting_id,
                "chunk-summary",
                "Summarizing transcript chunk.",
                chunk_index=active_chunk["index"],
                chunk_total=chunk_total,
            )
            prompt_path = work_path / f"chunk-{active_chunk['index']}.prompt.txt"
            chunk_messages = chunk_prompt(active_chunk)
            write_prompt(
                prompt_path,
                "\n\n".join(msg["content"] for msg in chunk_messages),
                messages=chunk_messages,
                response_format=summary_schema,
            )
            try:
                chunk_summary, language_check = run_summary_prompt_with_repair(
                    meeting_id=meeting_id,
                    runtime=runtime,
                    prompt_path=prompt_path,
                    max_tokens=max_output_tokens,
                    run_prompt=run_prompt,
                    work_path=work_path,
                    repair_name=f"chunk-{active_chunk['index']}",
                    language=language,
                    transcript_language=transcript_language,
                    chunk_text=str(active_chunk.get("text") or ""),
                    tag=template_id,
                    count_tokens=count_tokens,
                    max_prompt_tokens=max_prompt_tokens,
                    context_tokens=effective_context,
                )
            except LlamaServerHttpError as exc:
                if exc.code != SUMMARY_ERROR_CONTEXT_OVERFLOW or overflow_depth >= MAX_CHUNK_OVERFLOW_SPLITS:
                    raise
                halves = _split_chunk_in_half(active_chunk)
                if halves is None:
                    raise
                run_stats.add("splits")
                emit_progress(meeting_id, "chunk-summary", "Splitting transcript chunk to fit model context.")
                pending.insert(0, (halves[1], overflow_depth + 1))
                pending.insert(0, (halves[0], overflow_depth + 1))
                continue
            if not timed:
                chunk_summary = clear_summary_timestamps(chunk_summary, tag=template_id)
            chunk_summaries.append(chunk_summary)
            run_stats.add("chunks")

        if len(chunk_summaries) == 1:
            return validate_summary_json(chunk_summaries[0], tag=template_id), language_check

        final_summary, language_check = _merge_chunk_summaries(
            meeting_id=meeting_id,
            chunk_summaries=chunk_summaries,
            runtime=runtime,
            profile=profile,
            profile_config=profile_config,
            language=language,
            transcript_language=transcript_language,
            template_id=template_id,
            timed=timed,
            run_prompt=run_prompt,
            work_path=work_path,
            count_tokens=count_tokens,
            max_prompt_tokens=max_prompt_tokens,
            context_tokens=effective_context,
            run_stats=run_stats,
        )

    return validate_summary_json(final_summary, tag=template_id), language_check


def generate_summary(
    *,
    meeting_id: str,
    transcript_path: str,
    runtime_dir: str,
    model_path: str,
    output_json: Optional[str] = None,
    output_markdown: Optional[str] = None,
    speakers_json_path: Optional[str] = None,
    profile: str = DEFAULT_PROFILE,
    language: Optional[str] = None,
    language_source: str = "chosen",
    transcript_language: Optional[str] = None,
    tag: Optional[str] = None,
    template: Optional[str] = None,
    speaker_names: Optional[Dict[str, str]] = None,
    model_label: str = "local-summary-model",
    model_id: Optional[str] = None,
    source_transcript_hash: Optional[str] = None,
    platform: Optional[str] = None,
    arch: Optional[str] = None,
    run_prompt: Optional[Callable[[Dict[str, Any], str, int], str]] = None,
    inference_descriptor: Optional[Dict[str, Any]] = None,
    server_url: Optional[str] = None,
    server_token: Optional[str] = None,
) -> Dict[str, Any]:
    run_stats = SummaryRunStats()
    emit_progress(meeting_id, "loading-transcript", "Loading transcript for local summary.")
    normalized_tag = normalize_recording_tag(tag, strict=False)
    normalized_template = normalize_recording_tag(template, strict=True) if template is not None else None
    if template is not None and (not isinstance(template, str) or normalized_template is None or normalized_template != template):
        raise ValueError("Unsupported summary format.")
    template_id = resolve_template_id(normalized_template or normalized_tag, fallback="other")
    transcript_text = read_transcript_text(transcript_path)
    source_hash = hash_transcript_text(transcript_text)
    if source_transcript_hash is not None and source_hash != source_transcript_hash:
        raise SummaryLanguageError(TRANSCRIPT_CHANGED_MESSAGE)
    segments = load_summary_segments(transcript_path, speakers_json_path, speaker_names)
    if not normalize_transcript_segments(segments):
        raise SummaryValidationError("No speech was found in this recording, so there is nothing to summarize.")
    runtime = apply_inference_descriptor(resolve_llama_runtime(runtime_dir=runtime_dir, model_path=model_path, platform=platform, arch=arch), inference_descriptor)
    if server_url and str(server_url).strip():
        validated_url, _port = validate_loopback_server_url(str(server_url))
        runtime = {
            **runtime,
            "serverUrl": validated_url,
            "serverToken": str(server_token or ""),
        }
    run_stats.set_runtime(build=llama_build_from_folder(runtime))

    prompt_runner = run_prompt or (lambda resolved_runtime, prompt_path, max_tokens: run_llama_prompt(
        resolved_runtime,
        prompt_path=prompt_path,
        max_tokens=max_tokens,
    ))

    summary, language_check = generate_summary_from_segments(
        meeting_id=meeting_id,
        segments=segments,
        runtime=runtime,
        profile=profile,
        language=language,
        transcript_language=transcript_language,
        tag=template_id,
        run_prompt=prompt_runner,
        run_stats=run_stats,
    )

    generated_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    metadata = {
        "profile": profile,
        "model": model_label,
        "generatedAt": generated_at,
        "sourceTranscriptHash": source_hash,
        "speakerNamesHash": speaker_names_hash(speaker_names or {}),
        "tag": normalized_tag,
        "template": template_id,
        "templateVersion": TEMPLATE_VERSION,
    }
    if language:
        metadata.update(
            language=language,
            languageSource=language_source,
            **({"transcriptLanguage": transcript_language} if transcript_language else {}),
            languageCheck=language_check,
            modelId=model_id,
            languagePolicyVersion=LANGUAGE_POLICY_VERSION,
        )
    if source_transcript_hash is not None and hash_transcript_text(read_transcript_text(transcript_path)) != source_transcript_hash:
        raise SummaryLanguageError(TRANSCRIPT_CHANGED_MESSAGE)
    paths = sidecar_paths(transcript_path)
    emit_progress(meeting_id, "saving", "Saving local summary.")
    saved_paths = save_summary_outputs(
        summary=summary,
        metadata=metadata,
        json_path=output_json or paths["jsonPath"],
        markdown_path=output_markdown or paths["markdownPath"],
        run_stats=run_stats.to_block(),
    )
    emit_progress(meeting_id, "completed", "Local summary completed.")

    return {
        "status": "completed",
        "meetingId": meeting_id,
        "summary": summary,
        "metadata": metadata,
        **saved_paths,
    }


def read_speaker_names_file(path: Optional[str]) -> Dict[str, str]:
    if not path:
        return {}
    try:
        names = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        # Without the cause: it can quote the file.
        raise ValueError("The speaker names for this summary could not be read.") from None
    return normalize_speaker_names(names, strict=True)


def validate_summary_runtime(
    *,
    runtime_dir: str,
    model_path: str,
    platform: Optional[str] = None,
    arch: Optional[str] = None,
    inference_descriptor: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    runtime = apply_inference_descriptor(resolve_llama_runtime(runtime_dir=runtime_dir, model_path=model_path, platform=platform, arch=arch), inference_descriptor)
    smoke_test_llama_runtime(runtime)
    return {
        "status": "ready",
        "runtime": runtime["runtime"],
        "acceleration": runtime["acceleration"],
        "executable": runtime["executable"],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate a local AvaNevis meeting summary")
    parser.add_argument("--meeting-id", default="setup-validation")
    parser.add_argument("--transcript")
    parser.add_argument("--runtime-dir", required=True)
    parser.add_argument("--model-path", required=True)
    parser.add_argument("--output-json")
    parser.add_argument("--output-markdown")
    parser.add_argument("--speakers-json")
    parser.add_argument("--speaker-names-file", help="JSON file with the names; never an argument, other accounts can read those")
    parser.add_argument("--profile", default=DEFAULT_PROFILE)
    parser.add_argument("--language", help="Language of the summary")
    parser.add_argument("--language-source", choices=LANGUAGE_SOURCES, default="chosen")
    parser.add_argument("--transcript-language", choices=tuple(LANGUAGE_NAMES), help="What the recording is mainly in")
    parser.add_argument("--tag", default=None)
    parser.add_argument("--template")
    parser.add_argument("--source-transcript-hash")
    parser.add_argument("--model-id")
    parser.add_argument("--inference-json", default="{}")
    parser.add_argument("--model-label", default="local-summary-model")
    parser.add_argument("--platform")
    parser.add_argument("--arch")
    parser.add_argument("--validate-runtime", action="store_true", help="Validate llama.cpp runtime and model paths without generating a summary")
    args = parser.parse_args()

    try:
        if args.validate_runtime:
            result = validate_summary_runtime(
                runtime_dir=args.runtime_dir,
                model_path=args.model_path,
                platform=args.platform,
                arch=args.arch,
                inference_descriptor=json.loads(args.inference_json),
            )
            print(json.dumps(result, ensure_ascii=True))
            return

        if not args.transcript:
            raise ValueError("--transcript is required unless --validate-runtime is used.")

        if not args.language or not args.source_transcript_hash or not args.model_id:
            raise SummaryLanguageError("Summary language, transcript hash and model ID are required.")
        language_instruction(args.language)
        if not is_model_language_supported(args.model_id, args.language, args.platform, args.arch):
            raise SummaryLanguageError("This model can’t write a summary in that language. Choose another language or model.")
        normalized_tag = normalize_recording_tag(args.tag, strict=True) if args.tag is not None else None
        normalized_template = normalize_recording_tag(args.template, strict=True) if args.template is not None else None
        if args.template is not None and (normalized_template is None or normalized_template != args.template):
            raise ValueError("Unsupported summary format.")
        speaker_names = read_speaker_names_file(args.speaker_names_file)
        server_url = os.environ.get(LLAMA_SERVER_URL_ENV, "").strip() or None
        server_token = os.environ.get(LLAMA_API_KEY_ENV, "").strip() or None
        result = generate_summary(
            meeting_id=args.meeting_id,
            transcript_path=args.transcript,
            runtime_dir=args.runtime_dir,
            model_path=args.model_path,
            output_json=args.output_json,
            output_markdown=args.output_markdown,
            speakers_json_path=args.speakers_json,
            speaker_names=speaker_names,
            profile=args.profile,
            model_label=args.model_label,
            language=args.language,
            language_source=args.language_source,
            transcript_language=args.transcript_language,
            tag=normalized_tag,
            template=normalized_template,
            source_transcript_hash=args.source_transcript_hash,
            model_id=args.model_id,
            inference_descriptor=json.loads(args.inference_json),
            platform=args.platform,
            arch=args.arch,
            server_url=server_url,
            server_token=server_token,
        )
        print(json.dumps(result, ensure_ascii=True))
    except Exception as exc:
        error_code = getattr(exc, "code", None) if isinstance(exc, SummaryRuntimeError) else None
        error_details = getattr(exc, "details", None) if isinstance(exc, SummaryRuntimeError) else None
        emit_progress(
            args.meeting_id,
            "error",
            "Local summary generation failed.",
            error_code=error_code if isinstance(error_code, str) and error_code else None,
            error_details=error_details if isinstance(error_details, dict) else None,
        )
        token = os.environ.get(LLAMA_API_KEY_ENV, "").strip()
        safe_err = _safe_message(exc)
        if token:
            safe_err = safe_err.replace(token, "<redacted>")
        print(f"ERROR: {safe_err}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    from common.app_watch import end_with_app
    end_with_app()
    main()
