"""What Chat does with an answer that has lines without a source: every way out of the check and its one second try."""

import json
import time

import pytest

from backend.history_qa import qa_runner
from backend.history_qa.citation_verifier import (
    INSUFFICIENT_EVIDENCE_MESSAGE,
    NO_MATCHING_EXCERPTS_MESSAGE,
    VERIFICATION_FAILED_MESSAGE,
    leave_out_lines,
    verify_grounded_response,
)
from backend.history_qa.qa_runner import execute_qa_request

QUESTION = "What did they decide about the budget?"
PASSAGES = [
    {"evidenceId": f"E{number}", "meetingId": "m1", "meetingTitle": "Budget", "speaker": speaker, "startSec": number, "text": text}
    for number, speaker, text in (
        (1, "Marco", "I ask for 14,000 euros for the shop, and I want to know it before Friday."),
        (2, "Sara", "The offer from Milan is the better one, because they deliver in three weeks."),
        (3, "Marco", "Then I call the electrician this afternoon and ask for a lower price."),
    )
]


def _answer(markdown, **fields):
    return json.dumps({"languageRequest": "", "answerMarkdown": markdown, "insufficientEvidence": False, **fields}, ensure_ascii=False)


def _sources(*lines):
    """The reply to the question which passages say line 1, line 2 and so on."""
    return json.dumps({"sources": {str(number): ids for number, ids in enumerate(lines, start=1)}})


@pytest.fixture(params=["server", "cli"])
def ask(request, monkeypatch):
    """Asks a fake model, over the server and in one-shot runs. `prompts` holds the last message of each call."""
    prompts = []

    def run(*replies, evidence=PASSAGES, question=QUESTION, **payload):
        pending = list(replies)
        prompts.clear()

        def reply_to(prompt):
            prompts.append(prompt)
            reply = pending.pop(0)
            if isinstance(reply, BaseException):
                raise reply
            return reply

        monkeypatch.setattr(qa_runner, "call_llama_server", lambda **kwargs: reply_to(kwargs["messages"][-1]["content"]))
        monkeypatch.setattr(qa_runner, "resolve_llama_runtime", lambda **_: {})
        monkeypatch.setattr(qa_runner, "apply_inference_descriptor", lambda *_: {"inference": {}})
        monkeypatch.setattr(
            qa_runner, "run_llama_prompt", lambda *_, prompt_path, **__: reply_to(open(prompt_path, encoding="utf-8").read().rsplit("<|im_start|>user", 1)[-1]),
        )
        result = execute_qa_request({
            "question": question, "chatMode": "grounded", "evidence": list(evidence), "executionMode": request.param,
            "serverUrl": "http://127.0.0.1:9", **payload,
        })
        assert pending == []
        return result

    run.prompts = prompts
    run.mode = request.param
    return run


# --- Every way out of the check and the second try ----------------------------------------------

ASKED_FOR_SOURCES = "Name for every line number the passages that say it"
WRITTEN_AGAIN = "Rewrite the answer so EVERY factual paragraph"
JSON_AGAIN = "Your previous answer was not valid JSON."
GOOD = _answer("Marco asks for 14,000 euros [E1].")


@pytest.mark.parametrize("replies, second, status, reason, shown", [
    # Nothing to repair.
    ([GOOD], None, "answered", None, "Marco asks for 14,000 euros [E1]."),
    ([_answer("They did not say.", insufficientEvidence=True)], None, "insufficient_evidence", "insufficient_evidence", "They did not say."),
    ([_answer("They did not say [E1].", insufficientEvidence=True)], None, "insufficient_evidence", "insufficient_evidence", "They did not say."),
    ([_answer("")], None, "insufficient_evidence", "insufficient_evidence", INSUFFICIENT_EVIDENCE_MESSAGE),
    # No JSON, or no words.
    (["Oops", GOOD], JSON_AGAIN, "answered", None, "Marco asks for 14,000 euros [E1]."),
    (["Oops", "Oops"], JSON_AGAIN, "verification_failed", "malformed_json", None),
    (["Oops", _answer("", insufficientEvidence=True)], JSON_AGAIN, "insufficient_evidence", "insufficient_evidence", INSUFFICIENT_EVIDENCE_MESSAGE),
    ([_answer("# Budget"), GOOD], JSON_AGAIN, "answered", None, "Marco asks for 14,000 euros [E1]."),
    ([_answer("# Budget"), _answer("# Budget")], JSON_AGAIN, "verification_failed", "empty_answer", None),
    # Only marks are missing: the second try names the sources.
    ([_answer("Marco asks for 14,000 euros."), _sources(["E1"])], ASKED_FOR_SOURCES, "answered", None, "Marco asks for 14,000 euros [E1]."),
    ([_answer("Marco asks for 14,000 euros."), _sources([])], ASKED_FOR_SOURCES, "verification_failed", "missing_citations", None),
    ([_answer("Marco asks for 14,000 euros."), "Oops"], ASKED_FOR_SOURCES, "verification_failed", "missing_citations", None),
    ([_answer("Marco asks for 14,000 euros."), GOOD], ASKED_FOR_SOURCES, "answered", None, "Marco asks for 14,000 euros [E1]."),
    ([_answer("Marco asks for 14,000 euros."), _answer("", insufficientEvidence=True)],
     ASKED_FOR_SOURCES, "insufficient_evidence", "insufficient_evidence", INSUFFICIENT_EVIDENCE_MESSAGE),
])
def test_every_way_out(ask, replies, second, status, reason, shown):
    result = ask(*replies)
    assert (result["status"], result.get("failureReason")) == (status, reason)
    assert result["answerMarkdown"] == (VERIFICATION_FAILED_MESSAGE if shown is None else shown)
    assert len(ask.prompts) == (1 if second is None else 2)
    assert second is None or second in ask.prompts[1]
    assert bool(result["citations"]) == (status == "answered")
    assert "leftOutLines" not in result


def test_without_passages_no_model_is_asked(ask):
    result = ask(evidence=[])
    assert (result["status"], result["answerMarkdown"], ask.prompts) == ("no_matching_excerpts", NO_MATCHING_EXCERPTS_MESSAGE, [])


@pytest.mark.parametrize("unmarked", [
    # A mark on a line of its own.
    "Sara prefers Milan.\n- [E2]",
    # Code.
    "```\nsix weeks\n```",
    # More lines than a second try can name the sources of.
    "\n\n".join(f"Sara prefers Milan {number}." for number in range(41)),
])
def test_what_marks_alone_cannot_repair_is_written_again_and_never_shortened(ask, unmarked):
    first = _answer(f"Marco asks for 14,000 euros [E1].\n\n{unmarked}")
    assert ask(first, GOOD)["status"] == "answered"
    assert WRITTEN_AGAIN in ask.prompts[1]
    # A line without a source in the new answer was never asked about.
    for again in (first, _answer("Marco asks for 14,000 euros [E1].\n\nSara prefers Milan.")):
        result = ask(first, again)
        assert (result["status"], result["failureReason"], result["citations"]) == ("verification_failed", "missing_citations", [])


def test_an_answer_that_was_no_json_at_first_is_not_shortened(ask):
    result = ask("Oops", _answer("Marco asks for 14,000 euros [E1].\n\nSara prefers Milan."))
    assert (result["status"], result["failureReason"], len(ask.prompts)) == ("verification_failed", "missing_citations", 2)


def test_without_room_for_a_second_try_the_answer_is_refused(ask, monkeypatch):
    whole = qa_runner.QAPromptBudget.generation_tokens
    monkeypatch.setattr(
        qa_runner.QAPromptBudget, "generation_tokens",
        lambda self, messages: 0 if ASKED_FOR_SOURCES in messages[-1]["content"] else whole(self, messages),
    )
    result = ask(_answer("Marco asks for 14,000 euros [E1].\n\nSara prefers Milan."))
    assert (result["status"], result["failureReason"], len(ask.prompts)) == ("verification_failed", "missing_citations", 1)


@pytest.mark.parametrize("failure", [SystemExit(143), RuntimeError(qa_runner.SERVER_STOPPED_MESSAGE)])
def test_a_second_try_that_is_stopped_or_fails_ends_the_question(ask, failure):
    """Stop ends the process. Neither leaves the lines that could be shown already."""
    with pytest.raises(type(failure)):
        ask(_answer("Marco asks for 14,000 euros [E1].\n\nSara prefers Milan."), failure)
    assert len(ask.prompts) == 2


# --- Which lines can go -------------------------------------------------------------------------

ASKS = "Marco asks for 14,000 euros [E1]."
MILAN = "Sara prefers the offer from Milan [E2]."
UNSOURCED = "It is not said who signs."
ENTRIES = "- Marco asks for 14,000 euros [E1].\n- Sara prefers Milan [E2]."
TABLE = "| Who | What |\n|---|---|\n| Marco | 14,000 euros [E1] |\n| Sara | Milan [E2] |"


def _shorten(answer):
    """What is left when no passage says any of the lines without a mark. None for a refusal."""
    failed = verify_grounded_response(_answer(answer), PASSAGES)
    assert failed["ok"] is False
    kept = leave_out_lines(failed["draft"], {item["line"] for item in failed["uncited"]})
    if kept is None or verify_grounded_response(_answer(kept[0]), PASSAGES)["status"] != "answered":
        return None
    return kept


@pytest.mark.parametrize("answer, shown, left_out", [
    (f"{ASKS}\n\n{UNSOURCED}", ASKS, 1),
    (f"{ASKS}\n\n{MILAN}\n\n{UNSOURCED}", f"{ASKS}\n\n{MILAN}", 1),
    (f"{ASKS}\n\n{UNSOURCED}\n\nNobody asked.", ASKS, 2),
    (f"## Budget\n\n{ASKS}\n\n{UNSOURCED}", f"## Budget\n\n{ASKS}", 1),
    # A whole list, table or quote stays whole.
    (f"Decisions:\n\n{ENTRIES}\n\n{UNSOURCED}", f"Decisions:\n\n{ENTRIES}", 1),
    ("| What |\n|---|\n| Milan. [E2] |\n\nNobody signs.", "| What |\n|---|\n| Milan. [E2] |", 1),
    (f"> I ask for 14,000 euros. [E1]\n\n{UNSOURCED}", "> I ask for 14,000 euros. [E1]", 1),
    # In other scripts.
    ("مارکو ۱۴ هزار یورو می‌خواهد [E1].\n\nگفته نشد چه کسی امضا می‌کند.", "مارکو ۱۴ هزار یورو می‌خواهد [E1].", 1),
    ("马可要一万四千欧元 [E1]。\n\n没有说谁签字，也没有说日期。", "马可要一万四千欧元 [E1]。", 1),
    ("मार्को को चौदह हज़ार यूरो चाहिए [E1]।\n\nकिसी ने हस्ताक्षर नहीं किए।", "मार्को को चौदह हज़ार यूरो चाहिए [E1]।", 1),
    ("მარკოს თოთხმეტი ათასი ევრო უნდა [E1].\n\nარავინ აწერს ხელს.", "მარკოს თოთხმეტი ათასი ევრო უნდა [E1].", 1),
    # What stands around the full stop.
    *((f"{line}\n\n{UNSOURCED}", line, 1) for line in (
        "> \"I ask for 14,000 euros. Before Friday.\" [E1]", "“I ask for 14,000 euros.” [E1]", "«I ask for 14,000 euros.» [E1]", "**I ask for it!** [E1]",
        "“Chiedo quattordicimila euro” (I ask for 14,000 euros.) [E1]", "Marco’s price isn’t 'low', he says [E1].", "He asks for 14,000. [E1] [E2]", "„Ich will es.“ [E1]", "The rent is 1,200 in 2025 [E1].",
    )),
])
def test_the_last_paragraphs_can_go(answer, shown, left_out):
    assert _shorten(answer) == (shown, left_out)


# Sentences as they come at the end of real answers. No passage says them.
REAL = [
    "Il n'est pas spécifié si cette date est sujette à modification en cas de retard dans les travaux ou l'approbation bancaire, mais la réunion se termine par la confirmation de cette date.",
    "Il n'est pas spécifié si cette date correspond à l'ouverture officielle ou à une date interne de référence, mais elle est présentée comme la date finale de l'ouverture.",
    "Cependant, le calendrier des travaux ne semble pas directement lié à la date d'ouverture de juin, laissant supposer une période de préparation ou d'attente entre la fin des travaux et l'ouverture.",
    "The provided transcript passages do not contain any information regarding who is responsible for paying for the storage or maintenance of the old database during this 30-day retention period.",
    "گفته نشد چه کسی قرارداد را امضا می\u200cکند، و هیچ تاریخی هم برای آن نمی\u200cگویند.",
]


@pytest.mark.parametrize("gone", [*([line] for line in REAL), REAL[:2], [REAL[2].replace("'", "’"), REAL[3]]])
def test_plain_paragraphs_at_the_end_can_go(gone):
    kept = "Le magasin ouvre le **samedi 7 juin**, a dit Marco [E1]."
    assert _shorten("\n\n".join([kept, *gone])) == (kept, len(gone))


@pytest.mark.parametrize("answer", [
    # Nothing is left.
    UNSOURCED,
    f"## Budget\n\n{UNSOURCED}",
    # What follows can mean something else without the line before it.
    "The fair is on 7 June.\n\nBut that was cancelled [E1].",
    f"No, the budget was not approved.\n\n{ASKS}\n\n{MILAN}",
    f"{ASKS}\n\n{UNSOURCED}\n\n{MILAN}",
    f"{ASKS}\n\n{UNSOURCED}\n\n{MILAN}\n\nNobody asked.",
    # A list item, also as the last one, in a list of its own, nested, or under a heading.
    f"Three reasons:\n\n{ENTRIES}\n- It is late.",
    f"Three reasons:\n\n- It is late.\n{ENTRIES}",
    f"1. Marco asks for 14,000 euros [E1].\n2. Nobody signs.\n3. {MILAN}",
    "1. Marco asks for 14,000 euros [E1].\n2. Nobody signs.",
    f"1. Marco asks for 14,000 euros [E1].\n\n   Nobody signs.\n\n2. {MILAN}",
    "1. Marco asks for 14,000 euros [E1].\n\n   Nobody signs.",
    "1. Marco asks for 14,000 euros [E1].\n\nNobody signs.\n\n2. It is late.",
    "- Marco asks for 14,000 euros [E1]:\n  - for the shop",
    "There are three reasons [E1].\n\n- It is late.\n- Nobody signs.\n- It rains.",
    f"{ASKS}\n\nOpen points:\n\n- Nobody signs.",
    f"## Decisions\n\n{ENTRIES}\n\n## Open points\n\n- Nobody signs.",
    # A paragraph that is an entry of a list by its number, letter or bullet.
    "**1. Budget:** 14,000 euros [E1].\n\n**2. Signature:** nobody.",
    "(1) 14,000 euros [E1].\n\n(2) Nobody signs.",
    "a) 14,000 euros [E1].\n\nb) Nobody signs.",
    "① 14,000 euros [E1].\n\n② Nobody signs.",
    "• 14,000 euros [E1].\n\n• Nobody signs.",
    "一、一万四千欧元 [E1]。\n\n二、没有人签字。",
    # A table row, and a table of its own.
    f"{TABLE}\n| Anna | signs |",
    f"{TABLE.replace(' [E1]', '')}\n\n{ASKS}",
    f"{ASKS}\n\n| Who | What |\n|---|---|\n| Anna | signs |",
    # A quote.
    f"{ASKS}\n\n> Nobody signs.",
    "> I ask for 14,000 euros [E1]\n>\n> Nobody signs.",
    # The last line waits for the one that is gone.
    f"They agreed on this [E1]:\n\n{UNSOURCED}",
    f"**They agreed on this: [E1]**\n\n{UNSOURCED}",
    "Was the budget approved? [E1]\n\nNo.",
    "预算批准了吗？[E1]\n\n没有批准。",
    f"They wanted three things [E1] –\n\n{UNSOURCED}",
    f"## A\n\nThey agreed on this [E1]:\n\n{UNSOURCED}\n\n## B\n\n{MILAN}",
    # The first line answers the question, also when a heading comes next.
    f"No, the budget was not approved.\n\n## Details\n\n{ASKS}",
    f"# Budget\n\nNo, the budget was not approved.\n\n# Details\n\n{ASKS}",
    f"**No.**\n\n## Details\n\n{ASKS}",
    # A later section can refer to what is missing, whatever the level of its heading.
    f"## Date\n\n{ASKS}\n\nThe contract is not signed yet.\n\n## Consequences\n\nBecause of that, the work starts later [E2].",
    f"## A\n\n{ASKS}\n\n{UNSOURCED}\n\n## B\n\n{MILAN}",
    f"# A\n\n### A one\n\n{ASKS}\n\n{UNSOURCED}\n\n## B\n\n{MILAN}",
    f"# A\n\n{ASKS}\n\nNothing here is decided yet.\n\n## B\n\n{MILAN}",
    f"{ASKS}\n\nNothing here is decided yet.\n\n## B\n\n{MILAN}",
    # Gaps in two sections, and one that is fine alone.
    f"## A\n\n{ASKS}\n\n{UNSOURCED}\n\n## B\n\n{MILAN}\n\nNobody asked.\n\n## C\n\n{ASKS}",
    f"## A\n\n{ASKS}\n\n{UNSOURCED}\n\n## B\n\n{MILAN}\n\nNobody asked.",
    # A section in the middle that would go completely, with or without the one above it.
    f"## A\n\n{ASKS}\n\n## B\n\n{UNSOURCED}\n\n## C\n\n{MILAN}",
    f"## A\n\n{ASKS}\n\n## B\n\n### B one\n\n{UNSOURCED}\n\n### B two\n\n{MILAN}",
    # Neither does anything else close the gap.
    f"## A\n\n{ASKS}\n\n{UNSOURCED}\n\nDecisions:\n\n{ENTRIES}",
    f"## A\n\n{ASKS}\n\n{UNSOURCED}\n\n**Decisions**\n\n{ENTRIES}",
    f"## A\n\n{ASKS}\n\n{UNSOURCED}\n\n---\n\n{MILAN}",
    f"## A\n\n{ASKS}\n\n{UNSOURCED}\n\n> The offer from Milan is the better one [E2]",
    # A numbered section out of the middle or off the end, like a step.
    f"## 1. Call\n\n{ASKS}\n\n## 2. Sign\n\n{UNSOURCED}\n\n## 3. Order\n\n{MILAN}",
    f"## 1. Call\n\n{ASKS}\n\n## 2. Sign\n\n{UNSOURCED}",
    # A heading, a rule or a line like "Open points" after the last line that stays, also underlined.
    f"{ASKS}\n\n## Signature\n\n{UNSOURCED}",
    f"{ASKS}\n\n---\n\n{UNSOURCED}",
    f"{ASKS}\n\n{UNSOURCED}\n\n## Sources",
    f"{ASKS}\n\n{UNSOURCED}\n\n---",
    f"{ASKS}\n\n**Open points**\n\n{UNSOURCED}",
    f"{ASKS}\n\nSignature\n=========\n\n{UNSOURCED}",
    f"{ASKS}\n\nSignature\n---\n\n{UNSOURCED}",
    f"{ASKS}\n\nSignature\n-\n\n{UNSOURCED}",
    f"## Budget\n\n{ASKS}\n\n## Signature\n\n{UNSOURCED}\n\n### Open\n\nNobody asked.",
    # A paragraph that goes on in a second line.
    f"{ASKS}\n\nIt is not said\nwho signs.",
    # Code stays as it is.
    f"{ASKS}\n\n```\nsix weeks [E1]\n```\n\n{UNSOURCED}",
    # A mark in a heading above the lines that would go.
    f"{ASKS}\n\n## Signature [E2]\n\n{UNSOURCED}",
])
def test_everything_else_is_refused(answer):
    assert _shorten(answer) is None


@pytest.mark.parametrize("answer", [
    # A sentence or a quote goes on in what would be removed.
    "The budget was approved [E1]\n\nonly for the first half of the year.",
    "> I will sign the contract [E1]\nonly after the lawyer reads it.",
    "Marco said: “I will sign the contract [E1].\n\nBut only after the lawyer reads it.”",
    # For the page this is one more row of the table.
    "Who | What\n---|---\nMarco | 14,000 [E1]\nSara",
    # A question without its answer.
    "“Is it approved?” [E1]\n\nMarco said no.",
    # Steps and entries with a label.
    "Step 1: call the electrician [E1].\n\nStep 2: turn off the power.",
    "**Step 1:** call the electrician [E1].\n\n**Step 2:** turn off the power.",
    "## Step 1\n\nCall the electrician [E1].\n\n## Step 2\n\nTurn off the power.",
    "A: call the electrician [E1].\n\nB: turn off the power.",
    "الف- با برقکار تماس بگیرید [E1].\n\nب- برق را قطع کنید.",
    "The shop opens on 7 June [E1].\n\n**Correction:** the opening was moved to 14 June.",
    # A quote in marks that are also an apostrophe, or in another script.
    "Marco said: '€14,000 is enough [E1].\n\nBut only for this year.'",
    "Marco said: '**I will sign it** [E1].\n\nBut only after the lawyer reads it.'",
    "Marco said: 'I will sign it at the lawyers' office [E1].\n\nBut only after they read it.'",
    "Marco said: ‘I will sign it at the lawyers’ office [E1].\n\nBut only after they read it.’",
    *(f"马可说：{left}我签字 [E1]。\n\n但是要等律师。{right}" for left, right in ("《》", "【】", "❝❞", "[]")),
    # A footnote.
    *(f"The budget is 14,000 euros{mark} [E1].\n\n{mark}Only for the first half of the year.{end}" for mark, end in (("*", ""), ("**", ""), ("*", "*"), ("†", ""), ("¹", ""))),
    # Entries with emphasis around the letter, a number further on, or another mark after the letter.
    *(f"{a}. Call the electrician [E1].\n\n{b} Turn off the power." for a, b in (("_A_", "_B_."), ("_A_", "_B_)"), ("__A__", "__B__."))),
    "Agenda item 1 is the budget [E1].\n\nAgenda item 2 is the signature.",
    "Agenda item A is the budget [E1].\n\nAgenda item B is the signature.",
    "## Action item 1\n\nCall the electrician [E1].\n\n## Action item 2\n\nTurn off the power.",
    "Il punto numero 1 è il prezzo [E1].\n\nIl punto numero 2 è la firma.",
    "## Step one\n\nCall the electrician [E1].\n\n## Step two\n\nTurn off the power.",
    "VII. Call the electrician [E1].\n\nVIII. Turn off the power.",
    "## VII. Electrician\n\nCall [E1].\n\n## VIII. Power\n\nTurn it off.",
    *(f"A{mark} Call the electrician [E1].\n\nB{mark} Turn off the power." for mark in (" |", " →", " =", "/", "]", ",", "\\")),
    "Ⓐ Call the electrician [E1].\n\nⒷ Turn off the power.",
    # An abbreviation or a date goes on after its full stop.
    *(f"The contract goes to {title} [E1]\n\nRossi on Friday." for title in ("Dr.", "Mr.", "Prof.", "e.g.", "J.", "**Dr.**")),
    "Das Geschäft öffnet am 3. [E1]\n\nMai ist zu früh.",
    # A question behind something that is not a letter, also when that is not visible.
    *(f"Is it approved?{mark}. [E1]\n\nMarco said no." for mark in ("\u200b", " 🤔", "\ufe0f", "\u2060")),
    "They want three things ⋯. [E1]\n\nNobody asked.",
    # The rest of a list item, below a line that is not indented.
    "1. Call [E1].\n\n   ### Step two\n\nNobody signs.",
])
def test_what_stays_does_not_depend_on_what_would_go(answer):
    assert _shorten(answer) is None


@pytest.mark.parametrize("kept", [
    # No finished statement before the marks, the closing quotation marks, the brackets and the emphasis.
    "Marco asks for it [E1]", "> Marco asks for it [E1]", "Is it approved? [E1]", "“Is it approved?” [E1].", "“Is it approved?” (He asked.) [E1]?", "(Is it approved?) [E1]",
    "**Is it approved?** [E1]", "They want this: [E1]", "They want this:” [E1].", "They want it, [E1]", "They want it – [E1]", "They want it... [E1]", "They want it… [E1].",
    "تأیید شد؟ [E1]", "他们要：[E1]。", "- Marco asks for it [E1]", "| Who | What |\n|---|---|\n| Marco | 14,000 [E1] |",
    # A quote or a bracket that is still open, also further up or beside a measure.
    "“I will sign it [E1].", "\"I will sign it [E1].", "«I will sign it [E1].", "„I will sign it [E1].", "「我签字 [E1]。", "‘I won’t sign it [E1].", "'I won't sign it [E1].",
    "A 5\" pipe, and \"I will sign it [E1].", "I will sign it (this is what he said [E1].", "“I will sign it [E1].\n\nBefore Friday [E1].", "“One” and “two [E1].",
    "I will sign it” [E1].",
])
def test_a_line_that_is_not_finished_keeps_nothing(kept):
    assert _shorten(f"{kept}\n\nNobody asked.") is None


@pytest.mark.parametrize("gone", [
    # It goes on with the sentence before.
    "only for the first half.", "**only** for the first half.", "“only for the first half.”", "только на полгода.", "(only for the first half.)",
    # An entry by its number, letter or label.
    "Step 2: turn it off.", "Step 2 turns it off.", "**Step 2** turns it off.", "Step (2) turns it off.", "Schritt 2 – aus.", "مرحله ۲ خاموش کردن است.", "步骤2：关掉。",
    "Option B is Modena.", "Phase II starts later.", "B: turn it off.", "B - turn it off.", "ب- خاموش کنید.", "B-turn it off.", "ب) خاموش کنید.",
    "**Correction:** it moved.", "**Correction**: it moved.", "Remarque : reporté.", "Il est à noter : reporté.", "Note — it moved.", "Note - it moved.", "备注：没有人签字。",
    "Open points:", "**Open points:**", "## Step 2\n\nNobody asked.", "## B\n\nNobody asked.", "## Phase II\n\nNobody asked.", "## Note: open\n\nNobody asked.",
    # The end of a quote, which can have started with a mark that is not known as one.
    "But only after the lawyer reads it.”", "But only after the lawyer reads it.\"", "But only after the lawyer reads it.»",
    # Indented, like the rest of a list item.
    " Nobody asked.", "\u00a0Nobody asked.",
    # Marks that plain text does not have.
    *(f"Nobody {mark} asked." for mark in "*_~|#>=/\\→+&%@<$€`:?…–—•†🙂\"“”‘’«»()[]{}"), "Nobody asked...", "Nobody -asked.", "Nobody asked-", "Nobody\u200b asked.",
    "**Nobody** asked.", "“Nobody asked” was not said.",
])
def test_text_that_belongs_to_the_line_before_it_does_not_go(gone):
    assert _shorten(f"{ASKS}\n\n{gone}") is None


@pytest.mark.parametrize("cut", ["\n", "\n>\n", "\n---\n\n", "\n## Open\n\n"])
def test_a_blank_line_stands_between_what_stays_and_what_goes(cut):
    assert _shorten(f"> {ASKS}{cut}Nobody asked.") is None


@pytest.mark.parametrize("kept, gone", [
    ("The budget was approved [E1].", "However, that approval was withdrawn a week later."),
    ("There are three reasons [E1].\n\nFirst, it is cheap [E1].\n\nSecond, it is fast [E2].", "Third, it is safe."),
    ("第一，给电工打电话 [E1]。", "第二，关掉电源。"),
    ("Step one is the call [E1].", "Step two is the power."),
])
def test_known_and_open_only_the_meaning_tells_that_this_belongs_to_what_stays(kept, gone):
    """Not wanted: the reader loses a correction or an entry, and has only the note. Nothing in the shape of the text shows it."""
    assert _shorten(f"{kept}\n\n{gone}") == (kept, 1)


@pytest.mark.parametrize("size", [5_900, 12_000, 48_000])
@pytest.mark.parametrize("answer", [
    "Marco asks [E1].\n\n{}Nobody asked.", "Marco {} asks [E1].\n\nNobody asked.", "Marco asks{}. [E1]\n\nNobody asked.", "{}Marco asks [E1].\n\nNobody asked.",
])
def test_a_long_run_of_marks_takes_no_time(answer, size):
    for marks in ("*", "*\"“", "-", "'a "):
        draft = answer.format(marks * (size // len(marks)))
        started = time.perf_counter()
        leave_out_lines(draft, {2})
        # Far above what it takes, for a busy computer.
        assert time.perf_counter() - started < 1


def test_an_answer_that_is_very_long_is_refused():
    kept = " ".join([ASKS] * 170)
    assert _shorten(f"{kept}\n\n{UNSOURCED}") == (kept, 1)
    assert _shorten(f"{kept} {kept}\n\n{UNSOURCED}") is None


def test_a_line_that_was_not_asked_about_does_not_go():
    draft = f"{ASKS}\n\n{UNSOURCED}\n\nNobody asked."
    assert leave_out_lines(draft, {2, 4}) == (ASKS, 2)
    for unsourced in (set(), {2}, {4}, {0, 2, 4}):
        assert leave_out_lines(draft, unsourced) is None


# --- The answer that is shown -------------------------------------------------------------------

def test_an_answer_without_its_last_line_says_so(ask):
    result = ask(_answer(f"Marco asks for 14,000 euros.\n\n{MILAN}\n\n{UNSOURCED}\n\nNobody asked."), _sources(["E1"], [], []))
    assert (result["status"], result["answerMarkdown"], result["leftOutLines"]) == ("answered", f"{ASKS}\n\n{MILAN}", 2)
    assert "failureReason" not in result
    assert [citation["evidenceId"] for citation in result["citations"]] == ["E1", "E2"]


def test_only_the_sources_of_what_is_shown_are_listed(ask):
    result = ask(_answer(f"{ASKS}\n\n{UNSOURCED} [E9]"), _sources([]))
    assert (result["answerMarkdown"], [citation["evidenceId"] for citation in result["citations"]]) == (ASKS, ["E1"])


@pytest.mark.parametrize("reply", [
    # Only "no passage says it" counts. A name that leads nowhere can be a slip.
    _sources(["E9"]), _sources([3]), _sources(""), _sources(None), _sources("none"), _sources(),
    '{"sources": []}', '{"sources": {"1": [', "", "I cannot say.",
    # A whole new answer was asked for no sources.
    _answer(f"{ASKS}\n\n{UNSOURCED}"),
])
def test_without_a_clear_no_the_answer_is_refused(ask, reply):
    result = ask(_answer(f"{ASKS}\n\n{UNSOURCED}"), reply)
    assert (result["status"], result["failureReason"], result["citations"]) == ("verification_failed", "missing_citations", [])
    assert "leftOutLines" not in result and result["answerMarkdown"] == VERIFICATION_FAILED_MESSAGE


def test_a_refused_answer_shows_none_of_its_lines(ask):
    result = ask(_answer(f"No, it was not approved.\n\n{ASKS}"), _sources([]))
    assert (result["status"], result["answerMarkdown"], "leftOutLines" in result) == ("verification_failed", VERIFICATION_FAILED_MESSAGE, False)


def test_a_copied_weekday_table_is_no_line_that_was_left_out(ask):
    from backend.summaries.language_label_data import WEEKDAYS

    days = "\n".join(f"- {german} = {english}" for german, english in zip(WEEKDAYS["de"].split(" | "), WEEKDAYS["en"].split(" | ")))
    result = ask(_answer(f"{ASKS}\n\n{days}"))
    assert (result["answerMarkdown"], "leftOutLines" in result) == (ASKS, False)
    result = ask(_answer(f"{ASKS}\n\n{UNSOURCED}\n\n{days}"), _sources([]))
    assert (result["answerMarkdown"], result["leftOutLines"]) == (ASKS, 1)


SHOP = "Please answer in French from now on. When does the shop open?"
OPENS = "Le magasin est prévu pour s'ouvrir le **samedi 7 juin**, a dit Marco, et tout sera prêt pour la fête"
NOT_SAID = "Il n'est pas spécifié si cette date est l'ouverture officielle."


def test_the_request_for_a_language_and_the_quotes_are_read_from_what_is_shown(ask):
    """The question that was refused in real runs. English passages, a French answer, and a quote in it."""
    first = f"{OPENS}, “I want to know it before Friday” [E1]."
    found = json.dumps({"words": "Please answer in French from now on"})
    translated = json.dumps({"translations": {"1": "Je veux le savoir avant vendredi"}})
    replies = [_answer(f"{first}\n\n{NOT_SAID}"), _sources([]), *([found, translated] if ask.mode == "server" else [])]
    result = ask(*replies, question=SHOP)
    assert (result["status"], result["leftOutLines"], result["answerLanguage"]) == ("answered", 1, "fr")
    assert NOT_SAID not in result["answerMarkdown"]
    if ask.mode == "server":
        assert result["languageRequest"] == "fr"
        assert result["answerMarkdown"] == f"{OPENS}, “I want to know it before Friday” (Je veux le savoir avant vendredi) [E1]."
        assert "I want to know it before Friday" in ask.prompts[-1] and NOT_SAID not in ask.prompts[-1]


@pytest.mark.parametrize("replies, cut, status, reason, left_out", [
    # Cut JSON is written again, and that answer is not shortened.
    (['{"answerMarkdown": "Marco asks', _answer(f"{ASKS}\n\n{UNSOURCED}")], 1, "verification_failed", "length_limit", None),
    # The JSON was complete at the limit.
    ([_answer(f"{ASKS}\n\n{UNSOURCED}"), _sources([])], 1, "answered", None, 1),
    # The names of the sources are cut.
    ([_answer(f"{ASKS}\n\n{UNSOURCED}"), '{"sources": {"1": ['], 2, "verification_failed", "missing_citations", None),
])
def test_an_answer_at_the_length_limit(monkeypatch, replies, cut, status, reason, left_out):
    calls = []

    def complete(**kwargs):
        calls.append(kwargs)
        if len(calls) == cut:
            kwargs["on_length_limit"]()
        return replies[len(calls) - 1]

    monkeypatch.setattr(qa_runner, "call_llama_server", complete)
    result = execute_qa_request({"question": QUESTION, "chatMode": "grounded", "evidence": PASSAGES, "serverUrl": "http://127.0.0.1:9"})
    assert (result["status"], result.get("failureReason"), result.get("leftOutLines"), len(calls)) == (status, reason, left_out, 2)
