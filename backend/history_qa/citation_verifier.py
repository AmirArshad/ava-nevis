"""Fail-closed citation verification for local History Q&A responses."""

from __future__ import annotations

import json
import re
import unicodedata
from typing import AbstractSet, Any, Dict, Iterator, List, Optional, Sequence, Set, Tuple

from summaries.language_label_data import WEEKDAYS

from .answer_language import QUOTED_RE

INSUFFICIENT_EVIDENCE_MESSAGE = (
    "Not enough matching information in the selected transcripts "
    "or summaries to answer that."
)
NO_MATCHING_EXCERPTS_MESSAGE = (
    "No matching excerpts were found in the selected recordings for that question."
)
VERIFICATION_FAILED_MESSAGE = (
    "The local model returned a response whose citations could not be verified "
    "against the retrieved transcripts."
)
JSON_REPAIR_BYTE_CAP = 12_000

_THINK_BLOCK_RE = re.compile(r"<think>[\s\S]*?</think>", re.IGNORECASE)
_UNCLOSED_THINK_RE = re.compile(r"^\s*<think>[\s\S]*$", re.IGNORECASE)
_GEMMA_THOUGHT_BLOCK_RE = re.compile(
    r"<\|channel>thought[\s\S]*?<channel\|>",
    re.IGNORECASE,
)
_UNCLOSED_GEMMA_THOUGHT_RE = re.compile(
    r"^\s*<\|channel>thought[\s\S]*$",
    re.IGNORECASE,
)
_INKLING_THINK_BLOCK_RE = re.compile(r"\[Start thinking\][\s\S]*?\[End thinking\]", re.IGNORECASE)
_UNCLOSED_INKLING_THINK_RE = re.compile(r"^\s*\[Start thinking\][\s\S]*$", re.IGNORECASE)
_CODE_FENCE_RE = re.compile(r"^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$", re.IGNORECASE)
_EVIDENCE_MARKER_RE = re.compile(r"\[(E\d+(?:\s*[,;/،؛]\s*E\d+)*)\]")
_SINGLE_EVIDENCE_RE = re.compile(r"\[(E\d+)\]")
_CITATION_CLUSTER_RE = re.compile(r"\[E\d+\](?:[ \t]*\[E\d+\])+")

_ATX_HEADING_RE = re.compile(r"^\s{0,3}#{1,6}(?:\s+.*|\s*)$")
_HR_RE = re.compile(r"^\s*([-*_])(?:\s*\1){2,}\s*$")
_FENCE_LINE_RE = re.compile(r"^\s{0,3}(`{3,}|~{3,})")
_LIST_ITEM_START_RE = re.compile(r"^\s*(?:[-+*]|\d+[.)])\s+")
_BLOCKQUOTE_LINE_RE = re.compile(r"^\s*>")
_TABLE_SEP_MULTI_RE = re.compile(
    r"^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$"
)
_TABLE_SEP_SINGLE_RE = re.compile(r"^\s*\|\s*:?-{1,}:?\s*\|\s*$")
_BOLD_LEAD_IN_RE = re.compile(r"^\*\*[^*\n]{1,120}\*\*:?$")
_CLOSING_MARK_RE = re.compile(r"(?<=[^\s.!?؟。۔])[.!?؟。۔]$")
_BETWEEN_WEEKDAYS_RE = re.compile(r"[|=:→()（）]|\s[-–—]\s|->")
# What `leave_out_lines` reads from the shape of a text, after NFKC. None of it is about what a word means.
_OPENING = r"""[*_~"'“”„«»‘’「『(¿¡]*"""
# A bullet, "2.", "b)", "B:", "Step 2", "Option B", "Phase II", "Correction:" or "Remarque –", and a letter alone as a heading.
_ENTRY_START_RE = re.compile(
    rf"{_OPENING}(?:[^\W\d_]{{1,3}}[*_~]*[.)、]|[^\W\d_](?:[-‐‑]|\W*$)|[^\s\d]{{1,20}}(?:[\s\W_]{{0,4}}\d|[\s\W_]{{1,4}}(?:[A-Z]|[IVX]+)(?!['’\w]))"
    r"|(?:\S+\s+){0,5}\S*(?::(?!\d)|[–—―]|[-‐‑](?=[\s*_~]|$)))"
)
_FIRST_LETTER_RE = re.compile(rf"{_OPENING}([^\W\d_])")
# The last characters of a line: how it ends, with the closing marks around that.
_STOPS, _NO_STOPS = r".!。۔։।॥።။។៕", r"?؟՞፧;؛:,،、…–—―‐‑\-"
_AT_LINE_END = rf"[{_STOPS}{_NO_STOPS}\s*_~`|\"'“”«»‘’」』)\]]"
_LINE_END_RE = re.compile(rf"(?<!{_AT_LINE_END}){_AT_LINE_END}*$")
_SINGLE_QUOTED_RE = re.compile(r"(?<!\w)'(?=\S)[^\n]+?(?<=\S)'(?!\w)")
_BRACKETS_RE = re.compile(r"\([^()]*\)")
_OPEN_QUOTE_RE = re.compile(r"""["“”„«»‘‚‹›「」『』《》〈〉【】❛❜❝❞()\[\]{}]|(?<!\w)'(?=\S)|(?<=[^\w\s])['’](?!\w)""")
# "Dr." or "J." at the end of a line, and "am 3."
_SHORT_WORD_RE = re.compile(r"(?<![\w'’])[^\W\d_]{1,4}$")
_SHORT_NUMBER_RE = re.compile(r"(?<!\S)[^\w\s]*\d{1,2}$")
# "Agenda item B", in the first words of a line.
_LETTER_AS_NUMBER_RE = re.compile(r"(?<=[^\W\d_] )(?:[A-Z]|[IVX]+)(?![\w'’-])")
# The marks that plain text can have, each with the letter that stands for it in `_PLAIN_TEXT_RE`.
_PLAIN_MARKS = {**dict.fromkeys(_STOPS, "."), **dict.fromkeys(",،", ","), **dict.fromkeys(";؛、", ";"), **dict.fromkeys("'’-‐‑\u200c\u200d", "j"), "\t": " "}
_PLAIN_WORD = r"(?:am*|0)+(?:j(?:am*|0)+)*"
# After the first word comes the next one, or a comma. "B," is the letter of an entry.
_PLAIN_TEXT_RE = re.compile(rf"(?!a,){_PLAIN_WORD}(?: +|, *){_PLAIN_WORD}(?:[ .,;]+{_PLAIN_WORD})*[ .,;]*")
# shortcut: a longer answer is refused, because some patterns take quadratic time. Raise it when real answers get this long.
_MAX_SHORTENED_ANSWER = 6_000
_MAX_SHOWN_LINE = 300
_MAX_LINE_SOURCES = 3
# A reply that names the sources of more lines than this is longer than a new answer.
_MAX_UNCITED_LINES = 40


def strip_reasoning_blocks(raw_text: Any) -> str:
    """Remove Qwen/Gemma/Inkling reasoning blocks while preserving Markdown content and fences."""
    cleaned = str(raw_text or "").strip()
    cleaned = _THINK_BLOCK_RE.sub("", cleaned)
    cleaned = _GEMMA_THOUGHT_BLOCK_RE.sub("", cleaned)
    cleaned = _INKLING_THINK_BLOCK_RE.sub("", cleaned)
    cleaned = _UNCLOSED_THINK_RE.sub("", cleaned)
    cleaned = _UNCLOSED_GEMMA_THOUGHT_RE.sub("", cleaned)
    cleaned = _UNCLOSED_INKLING_THINK_RE.sub("", cleaned).strip()
    return cleaned


def strip_model_artifacts(raw_text: Any) -> str:
    """Remove Qwen/Gemma reasoning blocks and outer Markdown code fences."""
    cleaned = strip_reasoning_blocks(raw_text)
    fence_match = _CODE_FENCE_RE.match(cleaned)
    if fence_match:
        cleaned = fence_match.group(1).strip()
    return cleaned


def _marker_ids(group: str) -> List[str]:
    """The IDs in one mark. A Persian or Arabic answer can have its own comma and digits there: "E۳۱، E۳۲"."""
    plain = "".join(str(unicodedata.decimal(character, character)) for character in group)
    return re.split(r"\s*[,;/،؛]\s*", plain)


def _strip_invalid_markers(text: str, valid_ids: Optional[set[str]] = None) -> str:
    def keep_valid(match: re.Match[str]) -> str:
        if not valid_ids:
            return ""
        return " ".join(f"[{eid}]" for eid in _marker_ids(match.group(1)) if eid in valid_ids)

    # Removing an inner marker can expose another complete marker.
    while True:
        cleaned = _EVIDENCE_MARKER_RE.sub(keep_valid, text)
        if cleaned == text:
            return cleaned
        text = cleaned


def strip_stray_evidence_markers(markdown: Any) -> str:
    """Strip all [Ek] and grouped [E1, E2] markers cleanly while preserving Markdown structure."""
    out_lines: List[str] = []
    close_fence_re: Optional[re.Pattern[str]] = None
    for line in str(markdown or "").splitlines():
        if close_fence_re is not None and close_fence_re.match(line):
            close_fence_re = None
            out_lines.append(line)
            continue

        fence_match = _FENCE_LINE_RE.match(line) if close_fence_re is None else None
        if fence_match:
            fence_char = fence_match.group(1)[0]
            fence_len = len(fence_match.group(1))
            close_fence_re = re.compile(rf"^\s{{0,3}}{re.escape(fence_char)}{{{fence_len},}}\s*$")

        sanitized_line = _strip_invalid_markers(line)
        if close_fence_re is None and sanitized_line != line:
            sanitized_line = re.sub(r"(?<=\S)[ \t]+([.,;:!?])", r"\1", sanitized_line)
            sanitized_line = re.sub(r"(?<=\S)[ \t]{2,}", " ", sanitized_line).rstrip()
        out_lines.append(sanitized_line)

    return "\n".join(out_lines).strip()


def _dedupe_citation_cluster(match: re.Match[str]) -> str:
    ids = _SINGLE_EVIDENCE_RE.findall(match.group(0))
    return " ".join(f"[{eid}]" for eid in dict.fromkeys(ids))


def _extract_balanced_json_object(text: str) -> Optional[str]:
    start = text.find("{")
    while start != -1:
        depth = 0
        in_string = False
        escape = False
        for idx in range(start, len(text)):
            ch = text[idx]
            if in_string:
                if escape:
                    escape = False
                elif ch == "\\":
                    escape = True
                elif ch == '"':
                    in_string = False
                continue
            if ch == '"':
                in_string = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    return text[start : idx + 1]
        start = text.find("{", start + 1)
    return None


def json_objects(raw_text: Any) -> Iterator[Dict[str, Any]]:
    cleaned = strip_model_artifacts(raw_text)
    for candidate in (cleaned, _extract_balanced_json_object(cleaned)):
        if not candidate:
            continue
        try:
            parsed = json.loads(candidate)
        except json.JSONDecodeError:
            continue
        if isinstance(parsed, dict):
            yield parsed


def parse_qa_json(raw_text: Any) -> Optional[Dict[str, Any]]:
    """Parse strict Q&A JSON output after stripping thinking/code chrome."""
    for parsed in json_objects(raw_text):
        if "insufficientEvidence" in parsed and not isinstance(parsed["insufficientEvidence"], bool):
            continue
        if "answerMarkdown" in parsed and not isinstance(parsed["answerMarkdown"], str):
            continue
        if "answerMarkdown" in parsed or "insufficientEvidence" in parsed:
            return parsed
    return None


def _normalize_inline_citations(markdown: str, valid_ids: set[str]) -> Tuple[str, bool]:
    """Expand grouped citations and detect citation-only lines before stripping invalid IDs."""
    out_lines: List[str] = []
    standalone_citation = False
    close_fence_re: Optional[re.Pattern[str]] = None
    for line in str(markdown or "").splitlines():
        if close_fence_re is not None and close_fence_re.match(line):
            close_fence_re = None
            out_lines.append(line)
            continue

        fence_match = _FENCE_LINE_RE.match(line) if close_fence_re is None else None
        if fence_match:
            fence_char = fence_match.group(1)[0]
            fence_len = len(fence_match.group(1))
            close_fence_re = re.compile(rf"^\s{{0,3}}{re.escape(fence_char)}{{{fence_len},}}\s*$")

        expanded = _EVIDENCE_MARKER_RE.sub(lambda m: " ".join(f"[{eid}]" for eid in _marker_ids(m.group(1))), line)
        body = re.sub(r"^\s*(?:>\s*)+", "", expanded)
        body = _LIST_ITEM_START_RE.sub("", body, count=1)
        # Table cells are handled as blocks, including the header exemption.
        if "|" not in body and _SINGLE_EVIDENCE_RE.search(body) and not _block_has_factual_text(body):
            standalone_citation = True

        sanitized_line = _strip_invalid_markers(expanded, valid_ids)
        if close_fence_re is None:
            sanitized_line = _CITATION_CLUSTER_RE.sub(_dedupe_citation_cluster, sanitized_line)
            # Collapse spaces left by removed citations without changing indentation.
            sanitized_line = re.sub(r"(?<=\S)[ \t]+([.,;:!?])", r"\1", sanitized_line)
            sanitized_line = re.sub(r"(?<=\S)[ \t]{2,}", " ", sanitized_line).rstrip()
        out_lines.append(sanitized_line)

    return "\n".join(out_lines).strip("\n"), standalone_citation


def _is_table_separator(line: str) -> bool:
    return not _HR_RE.match(line) and bool(_TABLE_SEP_MULTI_RE.match(line) or _TABLE_SEP_SINGLE_RE.match(line))


def _is_lead_in_line(text: str) -> bool:
    stripped = str(text or "").strip()
    if not stripped or _SINGLE_EVIDENCE_RE.search(stripped):
        return False
    without_trailing_markup = re.sub(r"[*_~`]+$", "", stripped)
    if without_trailing_markup.endswith(":") and len(stripped) <= 200:
        return True
    return bool(_BOLD_LEAD_IN_RE.match(stripped))


def _is_pipe_row(line: str) -> bool:
    stripped = line.strip()
    return "|" in stripped and not _ATX_HEADING_RE.match(stripped) and not _LIST_ITEM_START_RE.match(stripped)


def _block_has_factual_text(text: str) -> bool:
    stripped = _SINGLE_EVIDENCE_RE.sub("", text)
    return bool(re.search(r"\w", stripped, re.UNICODE))


def _parse_markdown_blocks(markdown: str) -> List[Dict[str, Any]]:
    """Parse Markdown into logical structural and factual blocks. `end` is the last line of a factual one."""
    lines = markdown.splitlines()
    blocks: List[Dict[str, Any]] = []
    i = 0
    n = len(lines)

    while i < n:
        line = lines[i]
        stripped = line.strip()
        if not stripped:
            i += 1
            continue

        # 1. Fenced code block
        fence_match = _FENCE_LINE_RE.match(line)
        if fence_match:
            fence_char = fence_match.group(1)[0]
            fence_len = len(fence_match.group(1))
            code_lines = []
            i += 1
            close_re = re.compile(rf"^\s{{0,3}}{re.escape(fence_char)}{{{fence_len},}}\s*$")
            while i < n:
                if close_re.match(lines[i]):
                    i += 1
                    break
                code_lines.append(lines[i])
                i += 1
            blocks.append({"type": "code", "text": "\n".join(code_lines)})
            continue

        # 2. Horizontal rule
        if _HR_RE.match(line):
            blocks.append({"type": "hr", "text": stripped})
            i += 1
            continue

        # 3. ATX heading
        if _ATX_HEADING_RE.match(line):
            blocks.append({"type": "heading", "text": stripped})
            i += 1
            continue

        # 4. GFM table (header row followed by separator row)
        if i + 1 < n and _is_pipe_row(line) and _is_table_separator(lines[i + 1]):
            blocks.append({"type": "table_header", "text": line})
            blocks.append({"type": "table_sep", "text": lines[i + 1]})
            i += 2
            while i < n:
                row_line = lines[i]
                row_stripped = row_line.strip()
                if (
                    not row_stripped
                    or _FENCE_LINE_RE.match(row_line)
                    or _ATX_HEADING_RE.match(row_line)
                    or _HR_RE.match(row_line)
                    or _LIST_ITEM_START_RE.match(row_line)
                    or _BLOCKQUOTE_LINE_RE.match(row_line)
                    or "|" not in row_stripped
                ):
                    break
                blocks.append({"type": "table_row", "text": row_line, "end": i})
                i += 1
            continue

        # 5. List item (ordered or unordered) with indented continuation lines
        if _LIST_ITEM_START_RE.match(line):
            item_lines = [line]
            i += 1
            while i < n:
                cont = lines[i]
                cont_stripped = cont.strip()
                if (
                    not cont_stripped
                    or _FENCE_LINE_RE.match(cont)
                    or _ATX_HEADING_RE.match(cont)
                    or _HR_RE.match(cont)
                    or _LIST_ITEM_START_RE.match(cont)
                    or _BLOCKQUOTE_LINE_RE.match(cont)
                ):
                    break
                if i + 1 < n and _is_pipe_row(cont) and _is_table_separator(lines[i + 1]):
                    break
                item_lines.append(cont)
                i += 1
            blocks.append({"type": "list_item", "text": "\n".join(item_lines), "end": i - 1})
            continue

        # 6. Blockquote (split on blank blockquote lines)
        if _BLOCKQUOTE_LINE_RE.match(line):
            quote_lines: List[str] = []
            while i < n and _BLOCKQUOTE_LINE_RE.match(lines[i]):
                inner = re.sub(r"^\s*>\s?", "", lines[i]).strip()
                if not inner:
                    if quote_lines:
                        blocks.append({"type": "blockquote", "text": "\n".join(quote_lines), "end": i - 1})
                        quote_lines = []
                    i += 1
                    continue
                quote_lines.append(inner)
                i += 1
            if quote_lines:
                blocks.append({"type": "blockquote", "text": "\n".join(quote_lines), "end": i - 1})
            continue

        # 7. Paragraph (contiguous plain lines)
        para_lines = [line]
        i += 1
        while i < n:
            nxt = lines[i]
            nxt_stripped = nxt.strip()
            if (
                not nxt_stripped
                or _FENCE_LINE_RE.match(nxt)
                or _ATX_HEADING_RE.match(nxt)
                or _HR_RE.match(nxt)
                or _LIST_ITEM_START_RE.match(nxt)
                or _BLOCKQUOTE_LINE_RE.match(nxt)
            ):
                break
            if i + 1 < n and _is_pipe_row(nxt) and _is_table_separator(lines[i + 1]):
                break
            para_lines.append(nxt)
            i += 1

        last_stripped = para_lines[-1].strip()
        if _is_lead_in_line(last_stripped):
            if len(para_lines) > 1:
                blocks.append({"type": "paragraph", "text": "\n".join(para_lines[:-1]), "end": i - 2})
            blocks.append({"type": "lead_in_candidate", "text": last_stripped, "end": i - 1})
        else:
            blocks.append({"type": "paragraph", "text": "\n".join(para_lines), "end": i - 1})

    return blocks


def _introduced_lines(blocks: Sequence[Dict[str, Any]], index: int) -> List[str]:
    """The list items or table rows that a short line like "Decisions:" introduces."""
    block = blocks[index]
    if block["type"] == "lead_in_candidate":
        lines, structure = ("list_item", "table_row"), ("table_header", "table_sep")
    elif block["type"] == "list_item" and "\n" not in block["text"].strip() and _is_lead_in_line(
        _LIST_ITEM_START_RE.sub("", block["text"].strip(), count=1)
    ):
        lines, structure = ("list_item",), ()
    else:
        return []
    introduced: List[str] = []
    for follow in blocks[index + 1 :]:
        if follow["type"] in lines:
            introduced.append(follow["text"])
        elif follow["type"] not in structure:
            break
    return introduced


def _weekday_letters(name: str) -> str:
    return "".join(filter(str.isalnum, unicodedata.normalize("NFKC", name).casefold()))


# From Monday to Sunday, what the day is called in every language.
_WEEKDAY_NAMES: List[Set[str]] = [set(map(_weekday_letters, names)) for names in zip(*(days.split(" | ") for days in WEEKDAYS.values()))]


def _is_weekday_table(lines: Sequence[str]) -> bool:
    """Whether these are the seven days in their order, each only with its name in two or more languages."""
    names = [list(filter(None, map(_weekday_letters, _BETWEEN_WEEKDAYS_RE.split(line)))) for line in lines]
    return (
        len(names) == len(_WEEKDAY_NAMES)
        and all(len(day) > 1 and known.issuperset(day) for day, known in zip(names, _WEEKDAY_NAMES))
        # Related languages share some of the names, but never all.
        and any(len(set(day)) > 1 for day in names)
    )


def _drop_copied_weekdays(markdown: str) -> str:
    """The answer without a table or list of all seven weekdays in two languages.

    The prompt ends with such a table (`weekday_rule`), and a small model can copy it into its answer.
    Fewer days, or a day with anything else beside it, can be what was said, and stay.
    """
    lines = markdown.splitlines()
    blocks = _parse_markdown_blocks(markdown)
    dropped: Set[int] = set()
    index = 0
    while index < len(blocks):
        kind = blocks[index]["type"]
        end = index + 1
        while end < len(blocks) and kind in ("table_row", "list_item") and blocks[end]["type"] == kind:
            end += 1
        run = blocks[index:end]
        if _is_weekday_table([_LIST_ITEM_START_RE.sub("", block["text"], count=1) for block in run]):
            # A table has two lines above its first row, and a line like "The weekdays:" can introduce either.
            before = index - (2 if kind == "table_row" else 0) - 1
            first = run[0]["end"] - (2 if kind == "table_row" else 0)
            if before >= 0 and blocks[before]["type"] == "lead_in_candidate":
                first = blocks[before]["end"]
            dropped.update(range(first, run[-1]["end"] + 1))
        index = end
    if not dropped:
        return markdown
    kept = [line for number, line in enumerate(lines) if number not in dropped and not (number - 1 in dropped and not line.strip())]
    return "\n".join(kept).strip("\n")


def verify_grounded_response(
    raw_text: Any,
    evidence_items: Sequence[Dict[str, Any]],
) -> Dict[str, Any]:
    """Verify Q&A JSON output strictly against the immutable retrieved evidence map.

    The LLM can NEVER invent meeting IDs, meeting titles, timestamps, or excerpts:
    every returned citation object is populated exclusively from ``evidence_items``.
    """
    evidence_map: Dict[str, Dict[str, Any]] = {}
    for item in evidence_items:
        if isinstance(item, dict) and item.get("evidenceId"):
            evidence_map[str(item["evidenceId"])] = dict(item)

    if not evidence_map:
        return {
            "ok": True,
            "needsRepair": False,
            "status": "no_matching_excerpts",
            "answerMarkdown": NO_MATCHING_EXCERPTS_MESSAGE,
            "citations": [],
            "reason": "no_matching_excerpts",
        }

    parsed = parse_qa_json(raw_text)
    if parsed is None:
        return {
            "ok": False,
            "needsRepair": True,
            "status": "verification_failed",
            "answerMarkdown": "",
            "citations": [],
            "reason": "malformed_json",
        }

    if parsed.get("insufficientEvidence") is True:
        raw_explanation = strip_stray_evidence_markers(parsed.get("answerMarkdown", ""))
        return {
            "ok": True,
            "needsRepair": False,
            "status": "insufficient_evidence",
            "answerMarkdown": raw_explanation or INSUFFICIENT_EVIDENCE_MESSAGE,
            "citations": [],
        }

    raw_answer = str(parsed.get("answerMarkdown") or "").strip()
    if not raw_answer:
        return {
            "ok": True,
            "needsRepair": False,
            "status": "insufficient_evidence",
            "answerMarkdown": INSUFFICIENT_EVIDENCE_MESSAGE,
            "citations": [],
        }

    cleaned_answer, standalone_citation = _normalize_inline_citations(raw_answer, set(evidence_map))
    cleaned_answer = _drop_copied_weekdays(cleaned_answer)
    blocks = _parse_markdown_blocks(cleaned_answer)

    has_content = False
    unsupported = standalone_citation
    only_marks_missing = not standalone_citation
    uncited: List[Dict[str, Any]] = []
    ordered_valid_ids: Dict[str, None] = {}
    exempt_types = {"heading", "table_header", "table_sep", "hr"}

    for idx, block in enumerate(blocks):
        btype = block["type"]
        if btype in exempt_types:
            continue

        # A short lead-in line needs no mark when the list or table after it has one.
        introduced = _introduced_lines(blocks, idx)
        if any(map(_SINGLE_EVIDENCE_RE.search, introduced)):
            continue

        body = block["text"]
        if btype == "list_item":
            body = _LIST_ITEM_START_RE.sub("", body, count=1)
        ids = _SINGLE_EVIDENCE_RE.findall(body)
        if not _block_has_factual_text(body):
            unsupported |= bool(ids)
            only_marks_missing &= not ids
            continue

        has_content = True
        if not ids:
            unsupported = True
            only_marks_missing &= "end" in block
            if not introduced:
                uncited.append({"line": block.get("end"), "text": body.strip()})
            continue
        ordered_valid_ids.update(dict.fromkeys(ids))

    if not has_content and not unsupported:
        return {
            "ok": False,
            "needsRepair": True,
            "status": "verification_failed",
            "answerMarkdown": "",
            "citations": [],
            "reason": "empty_answer",
        }

    if not ordered_valid_ids or unsupported:
        return {
            "ok": False,
            "needsRepair": True,
            "status": "verification_failed",
            "answerMarkdown": "",
            "citations": [],
            "reason": "missing_citations",
            # What a second try has to name the sources of. Empty when the answer must be written again.
            "draft": cleaned_answer,
            "uncited": uncited if only_marks_missing and len(uncited) <= _MAX_UNCITED_LINES else [],
        }

    citations: List[Dict[str, Any]] = []
    for eid in ordered_valid_ids:
        ev = evidence_map[eid]
        citations.append(
            {
                "evidenceId": eid,
                "meetingId": ev["meetingId"],
                "meetingTitle": ev["meetingTitle"],
                **({"passageKey": ev["passageKey"]} if "passageKey" in ev else {}),
                "meetingDate": ev.get("meetingDate") or "",
                "startSec": ev.get("startSec"),
                "endSec": ev.get("endSec"),
                "speaker": ev.get("speaker") or "",
                "tag": ev.get("tag") or "",
                "kind": ev.get("kind") or "",
                "excerpt": ev.get("excerpt") or "",
                "sourceTranscriptHash": ev.get("sourceTranscriptHash") or "",
            }
        )

    return {
        "ok": True,
        "needsRepair": False,
        "status": "answered",
        "answerMarkdown": cleaned_answer,
        "citations": citations,
    }


def verify_general_response(raw_text: Any) -> Dict[str, Any]:
    """Sanitize general-chat Markdown output (no recordings attached, zero citations)."""
    cleaned = strip_stray_evidence_markers(strip_reasoning_blocks(raw_text))
    if not cleaned:
        return {
            "ok": False,
            "needsRepair": False,
            "status": "verification_failed",
            "answerMarkdown": "",
            "citations": [],
            "reason": "empty_answer",
        }
    return {
        "ok": True,
        "needsRepair": False,
        "status": "answered",
        "answerMarkdown": cleaned,
        "citations": [],
    }


def clip_repair_output(raw_output: Any) -> str:
    """Strip reasoning artifacts and clip invalid output to the 12 KB UTF-8 repair budget."""
    cleaned = strip_model_artifacts(raw_output)
    source = cleaned if cleaned else str(raw_output or "")
    return (
        source
        .encode("utf-8", errors="ignore")[:JSON_REPAIR_BYTE_CAP]
        .decode("utf-8", errors="ignore")
    )


# A small model leaves the marks out of a translated answer, and repeats that when it writes the answer again.
_FOREIGN_SOURCE = "A passage in another language than the answer is its source all the same: compare what it means."


def build_sources_prompt(uncited: Sequence[Dict[str, Any]], evidence_items: Sequence[Dict[str, Any]]) -> str:
    """Ask which passages say the lines that have no mark, instead of asking for the whole answer again."""
    lines = []
    for number, item in enumerate(uncited, start=1):
        text = " ".join(item["text"].split())
        lines.append(f"{number}. {text if len(text) <= _MAX_SHOWN_LINE else text[:_MAX_SHOWN_LINE] + '…'}")
    valid_ids = ", ".join(str(item["evidenceId"]) for item in evidence_items if item.get("evidenceId"))
    return "\n\n".join([
        "Your previous JSON answer omitted valid inline [Ek] citation markers on these lines:",
        "\n".join(lines),
        f"Do not write the answer again. Name for every line number the passages that say it, {_MAX_LINE_SOURCES} at most. {_FOREIGN_SOURCE} "
        "Leave the list of a line empty when no passage says it.",
        f"Valid evidence IDs: {valid_ids}",
        "Reply ONLY with valid JSON in this form, with every line number:",
        '{"sources": {"1": ["<evidence ID>"], "2": ["<evidence ID>", "<evidence ID>"]}}',
    ])


def sources_response_format(uncited: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    numbers = [str(number) for number in range(1, len(uncited) + 1)]
    ids = {"type": "array", "items": {"type": "string", "pattern": "^E[0-9]+$"}, "maxItems": _MAX_LINE_SOURCES}
    sources = {"type": "object", "properties": {number: ids for number in numbers}, "required": numbers, "additionalProperties": False}
    schema = {"type": "object", "properties": {"sources": sources}, "required": ["sources"], "additionalProperties": False}
    return {"type": "json_schema", "json_schema": {"name": "line_sources", "strict": True, "schema": schema}}


def _read_sources(reply: Any) -> Dict[str, Any]:
    """What the second try said about each line, or nothing when it wrote a whole answer instead."""
    if parse_qa_json(reply) is not None:
        return {}
    return next((parsed["sources"] for parsed in json_objects(reply) if isinstance(parsed.get("sources"), dict)), {})


def add_sources(raw_output: Any, failed: Dict[str, Any], reply: Any) -> str:
    """The first answer with the marks that the second try named. The result is verified like any answer.

    A line whose source is not named stays as it is, so the answer does not pass.
    """
    if parse_qa_json(reply) is not None:
        return str(reply)
    sources = _read_sources(reply)
    lines = failed["draft"].splitlines()
    for number, item in enumerate(failed["uncited"], start=1):
        named = sources.get(str(number))
        named = named if isinstance(named, list) else [named]
        ids = re.findall(r"\bE\d+\b", " ".join(name for name in named if isinstance(name, str)))
        if not ids:
            continue
        marks = " ".join(f"[{eid}]" for eid in dict.fromkeys(ids))
        line = lines[item["line"]].rstrip()
        cell = "|" if line.lstrip().startswith("|") and line.endswith("|") else ""
        text = line.removesuffix(cell).rstrip()
        closing = _CLOSING_MARK_RE.search(text)
        end = closing.start() if closing else len(text)
        lines[item["line"]] = f"{text[:end]} {marks}{text[end:]}{f' {cell}' if cell else ''}"
    return json.dumps({**(parse_qa_json(raw_output) or {}), "answerMarkdown": "\n".join(lines)}, ensure_ascii=False)


def _shape(text: str) -> str:
    return unicodedata.normalize("NFKC", _SINGLE_EVIDENCE_RE.sub("", text)).strip()


def _is_finished(text: str) -> bool:
    """Whether this ends with a full stop or an exclamation mark after a whole word, and with no question mark, colon, comma or dash near it."""
    text = _shape(text)
    # A question mark can stand behind a character that is not visible.
    visible = "".join(char for char in text if unicodedata.category(char) != "Cf")
    for line in (text, visible):
        end = _LINE_END_RE.search(line)
        if not re.search(rf"[{_STOPS}]", end[0]) or re.search(rf"[{_NO_STOPS}]|\.\.", end[0]):
            return False
    words = "".join(char for char in visible[: end.start()] if unicodedata.category(char)[0] != "M")
    if not words[-1:].isalnum() or "." in words.split()[-1] or _SHORT_NUMBER_RE.search(words):
        return False
    # "Dr." waits for a name.
    short = _SHORT_WORD_RE.search(words)
    return not short or not (short[0][0].isupper() or (len(short[0]) == 1 and short[0].upper() != short[0].lower()))


def _is_plain_text(line: str) -> bool:
    """Whether this is a line of plain text: words, spaces, commas, semicolons and full stops, and none of the first words a number."""
    # A sign like "Ⓑ" or "①" is a letter or a digit after NFKC.
    if line[:1].isspace() or any(unicodedata.category(char) in ("Sm", "Sc", "Sk", "So", "Nl", "No") for char in line):
        return False
    text = _shape(line)
    kinds = []
    for char in text:
        category = unicodedata.category(char)
        kind = "a" if category[0] == "L" else {"Nd": "0", "Mn": "m", "Mc": "m", "Zs": " "}.get(category) or _PLAIN_MARKS.get(char)
        if kind is None:
            return False
        kinds.append(kind)
    first = " ".join(text.split()[:4])
    return (
        bool(_PLAIN_TEXT_RE.fullmatch("".join(kinds)))
        and ".." not in text
        and not re.search(r"\d", first)
        and not _LETTER_AS_NUMBER_RE.search(first)
    )


def _starts_a_sentence(text: str) -> bool:
    """Whether this starts with a word, with a capital in a script that has them, and not like an entry of a series."""
    text = _shape(text)
    first = _FIRST_LETTER_RE.match(text)
    return bool(first) and first[1] == first[1].title() and not _ENTRY_START_RE.match(text)


def _has_open_quote(text: str) -> bool:
    """Whether a quotation mark or a bracket has no other half. A mark that only looks like one counts too."""
    text = _shape(text).replace("\n", " ")
    for pairs in (QUOTED_RE, _SINGLE_QUOTED_RE, _BRACKETS_RE):
        text = pairs.sub(" ", text)
    return bool(_OPEN_QUOTE_RE.search(text)) or any(unicodedata.category(char) in ("Ps", "Pe", "Pi") for char in text)


def leave_out_lines(draft: str, unsourced: AbstractSet[int]) -> Optional[Tuple[str, int]]:
    """The answer without the paragraphs that no passage says, and how many these are. None when it has to be refused.

    `unsourced` has the last line of each such paragraph. No line that stays may read differently without them, so:

    - Only paragraphs at the end can go. Whatever follows a paragraph can refer to it ("But that was cancelled"),
      also in the next section ("Because of that").
    - What goes is plain text and nothing else, see `_is_plain_text`. A heading, list, table, quote, emphasis,
      quotation mark, bracket or label can belong to what stays, so with any of these the answer is refused.
    - What stays is whole: it ends with a finished sentence and a blank line, and leaves no quote open.

    What only the meaning tells is not seen: a last paragraph that corrects or limits the ones before it
    ("However, that approval was withdrawn"), and an entry in plain words ("Step two is …", "Third, …").
    The result still has to pass `verify_grounded_response`.
    """
    if len(draft) > _MAX_SHORTENED_ANSWER:
        return None
    lines = draft.splitlines()
    blocks = _parse_markdown_blocks(draft)
    last = max((index for index, block in enumerate(blocks) if "end" in block and _SINGLE_EVIDENCE_RE.search(block["text"])), default=None)
    if last is None:
        return None
    cut = blocks[last]["end"] + 1
    if "".join(lines[cut : cut + 1]).strip():
        return None
    gone = blocks[last + 1 :]
    if any(block["type"] != "paragraph" for block in gone) or not all(_is_plain_text(line) and _starts_a_sentence(line) for line in lines[cut:] if line.strip()):
        return None
    if any(_SINGLE_EVIDENCE_RE.search(block["text"]) or _has_open_quote(block["text"]) for block in gone):
        return None
    if not _is_finished(blocks[last]["text"]) or any(_has_open_quote(block["text"]) for block in blocks[: last + 1]):
        return None
    left_out = {block["end"] for block in gone}
    # Also when one of them stands further up.
    if not left_out or left_out != unsourced:
        return None
    return "\n".join(lines[:cut]), len(left_out)


def verify_repaired_response(
    raw_output: Any, failed: Dict[str, Any], reply: Any, evidence_items: Sequence[Dict[str, Any]],
) -> Dict[str, Any]:
    """Verify the first answer with the sources that the second try named.

    When it found none for the last paragraphs, the answer is verified once more without them, and
    `leftOutLines` says how many they were.
    """
    verified = verify_grounded_response(add_sources(raw_output, failed, reply), evidence_items)
    if verified["ok"] or not verified.get("uncited"):
        return verified
    sources = _read_sources(reply)
    # Only an empty list says that there is no source. A line without a reply, or with a passage that does not exist, stays.
    unsourced = {item["line"] for number, item in enumerate(failed["uncited"], start=1) if sources.get(str(number)) == []}
    kept = leave_out_lines(verified["draft"], unsourced)
    if kept is None:
        return verified
    shortened = verify_grounded_response(json.dumps({"answerMarkdown": kept[0]}, ensure_ascii=False), evidence_items)
    return {**shortened, "leftOutLines": kept[1]} if shortened["status"] == "answered" else verified


def build_repair_prompt(
    raw_output: Any,
    evidence_items: Sequence[Dict[str, Any]],
    *,
    reason: str = "malformed_json",
    include_previous_output: bool = True,
) -> str:
    """Build a bounded single-retry JSON/citation-repair user message (max 12 KB quoted output)."""
    valid_ids = ", ".join(str(item["evidenceId"]) for item in evidence_items if item.get("evidenceId"))
    if reason == "missing_citations":
        header = (
            "Your previous JSON answer omitted valid inline [Ek] citation markers on one or more "
            "factual paragraphs, bullet items, or table rows (or placed a standalone citation bullet like '- [E1]' on its own line)."
        )
        guidance = (
            "Rewrite the answer so EVERY factual paragraph, bullet point, blockquote, and table data row "
            "includes at least one valid inline citation on that SAME line (for example: '- Approved the calibration [E1].'). "
            "Remove any standalone citation-only bullets or lines like '- [E1]'. "
            "(Markdown headings, table header/separator rows, and short colon lead-in lines do not need citations.) "
            f"{_FOREIGN_SOURCE}"
        )
    else:
        header = "Your previous answer was not valid JSON."
        guidance = "Return ONLY a valid JSON object matching this exact schema (no markdown fences, no commentary):"

    parts = [
        header,
        guidance,
        "Keep the languages of the answer and of its quotes, and what languageRequest says.",
        '{"languageRequest": "", "answerMarkdown": "<concise Markdown answer citing [E1] etc.>", "citedEvidenceIds": ["E1"], "insufficientEvidence": false}',
        f"Valid evidence IDs: {valid_ids or 'none'}",
        "If the evidence does not clearly support an answer, return:",
        '{"languageRequest": "", "answerMarkdown": "", "citedEvidenceIds": [], "insufficientEvidence": true}',
    ]
    if include_previous_output:
        parts.extend(["Previous output:", clip_repair_output(raw_output)])
    return "\n\n".join(parts)
