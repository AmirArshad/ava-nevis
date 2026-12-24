"""The language of a Chat answer, and quotes from recordings in another language.

An answer is in the language of the message, or in the one the user asked for. The model says
that the user asked for one: `languageRequest` in the JSON of a grounded answer, a line
`[LANGUAGE fr: ...]` in General chat. It has to copy the words of the user that ask for it, and
the request counts only when they are in the user's messages. So a sentence in a recording can
never set the language of a chat. A small model may follow a request and not report it, so an answer
in an unexpected language leads to one small question about the user's messages alone. Main keeps
the request with the chat and sends it with every later question, because the model only sees the
last turns.
"""

from __future__ import annotations

import re
import unicodedata
from collections import Counter
from dataclasses import dataclass
from functools import lru_cache
from typing import Any, Dict, List, Optional, Sequence, Tuple

from common.text_language import DETECTABLE_LANGUAGES, detect_text_language
from summaries.summary_language import LANGUAGE_NAMES, weekday_rule

# The user wants every answer in the language of its message again.
AUTO = "auto"

_CODE_RE = re.compile(r"([a-z]{2,3})(?:-[a-z0-9]{2,8})*")
_CODE_OF_NAME = {name.casefold(): code for code, name in LANGUAGE_NAMES.items()}
_WORD_RE = re.compile(r"\w+")
# Chinese, Japanese and Thai do not put spaces between words.
_UNSPACED_RE = re.compile("[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff]")
_OWN_SCRIPT = frozenset({"fa", "ar", "el", "hi", "pa", "th", "ko", "ja", "zh", "yue"})
# A text with more different words than this never hangs on one of them.
_MAX_CHECKED_WORDS = 60
_MAX_UNSEEN = 3
_MAX_UNSEEN_CHARS = 300
_MAX_CHECKED_FIRST = 4
_MAX_NAMED_IN_A_MESSAGE = 2
# "Switch back" and "in my language" name no language. "Normal" is the same word in many of them, and
# the rest is the word for "language" in those of LANGUAGE_NAMES. It only starts the check.
_WAY_BACK_RE = re.compile(unicodedata.normalize("NFKC", (
    r"\b(?:switch|back|normal\w*|dil(?:im|in|de|e)\w*|limb[aă]|мов(?:а|и|і|у|ою))\b"
    r"|\b(?:language|langue|lingua|língua|lingwa|lengua|idioma|taal|moedertaal|sprog|språk|modersmål|język|jazyk|jazyc|jezik"
    r"|keel|valod|kalb|wika|bahasa|език|јазик|язык)"
    r"|sprache|kiele|nyelv|ngôn ngữ|γλώσσ|لغة|لغت|زبان|भाषा|ਭਾਸ਼ਾ|ภาษา|언어|모국어|言語|語言|语言|母語|母语"
)), re.IGNORECASE)
_MAX_WEEKDAY_LANGUAGES = 2
# The detector can misread one short passage among many.
_MIN_PASSAGE_SHARE = 0.1

_LINE_START = "[LANGUAGE"
_LANGUAGE_LINE_RE = re.compile(r"\A\s*\[LANGUAGE ([^\]\n]*)\]\s*|\s*^[ \t]*\[LANGUAGE ([^\]\n]*)\]\s*\Z", re.MULTILINE)

# Text in quotation marks. A mark next to a letter or digit is an apostrophe or a measure (5").
# Swedish, Finnish and Danish open a quote with a mark that closes one elsewhere, and ’ is also an apostrophe.
_QUOTED = (
    r'(?<!\w)"[^"\n]+"(?!\w)|“[^“”\n]+”|„[^„“”\n]+[“”]|«[^«»\n]+»|「[^「」\n]+」|『[^『』\n]+』'
    r"|(?<!\w)”(?=\S)[^“”\n]+(?<=\S)”(?!\w)|(?<!\w)»(?=\S)[^«»\n]+(?<=\S)[«»](?!\w)"
    r"|(?<!\w)‘(?!\s|\d\ds?\b)[^‘\n]+?(?<=\S)’(?!\w)"
)
QUOTED_RE = re.compile(_QUOTED)
CODE_OR_QUOTED_RE = re.compile(rf"(`+)[^`\n]*\1|({_QUOTED})")
FENCE_RE = re.compile(r"^\s{0,3}(?:`{3,}|~{3,})")
BLOCKQUOTE_RE = re.compile(r"^\s*(?:>[ \t]?)+")
CITATION_RE = re.compile(r"\[E\d+\]")
_OMISSION_RE = re.compile(r"\[?(?:…|\.{3})\]?")
_TRAILING_BRACKETS_RE = re.compile(r"\([^()]*\)\s*$")

LANGUAGE_RULE = (
    "Write the whole answer, headings included, in the language named after the user's message, "
    "whatever language earlier answers are in."
)
FACTS_RULE = "When you translate, keep names and product terms as they are, and never change a number, amount, time or date."
_REQUEST_MEANING = (
    "only when the user's own message says in which language you should answer from now on: "
    "the ISO 639-1 code, a colon and the exact words of the user that say so"
)
_NO_REQUEST = "A task about another language (translate this, write that email in French) is no such request."
GROUNDED_REQUEST_RULE = (
    f'Fill languageRequest {_REQUEST_MEANING}, for example "fr: answer in French". '
    'Use the code auto when the user wants answers in the language they write in. '
    f'Otherwise leave it "". {_NO_REQUEST}'
)
GENERAL_REQUEST_RULE = (
    f"Start your reply with a line [LANGUAGE code: words] {_REQUEST_MEANING}, for example "
    "[LANGUAGE fr: answer in French]. Use the code auto when the user wants answers in the language they "
    f"write in. Then write the reply. In every other case leave the line out. {_NO_REQUEST}"
)
# These marks need no escape in JSON. A model that forgets one would end its answer there.
QUOTE_RULE = (
    "Quote a passage only in its original words and language, between “ and ”. When that is not the "
    "language of the answer, EVERY quote has two parts, first the original words and right after them their translation in brackets: "
    "“Il prezzo è fisso” (The price is fixed) [E1]. Never leave the translation out, and never put quotation marks around it."
)
# Placeholders and no example: words of an example could end up in an answer.
QUOTE_NOTE = (
    "(Write every quote from a passage in another language than the answer in this shape: "
    "“original words” (their translation) [Ek])"
)


@dataclass(frozen=True)
class ChatLanguage:
    """Language codes, '' when unknown."""

    message: str
    # What the answer should be in, before the model says that the user asks for something else.
    answer: str
    # Asked for in an earlier message.
    requested: str
    # User messages the model has not read, because nothing matched them.
    unseen: Tuple[str, ...]
    # The message alone shows its language.
    clear: bool
    # The message and then the unseen ones, the newest first, each with the languages that it names.
    messages: Tuple[Tuple[str, Tuple[str, ...]], ...] = ()

    @property
    def named(self) -> Tuple[str, ...]:
        return tuple(dict.fromkeys(code for _, codes in self.messages for code in codes))


def _texts(value: Any) -> List[str]:
    return [item for item in value if isinstance(item, str) and item.strip()] if isinstance(value, list) else []


def read_language(text: str, hint: Optional[str] = None) -> Optional[str]:
    """The language of the user's or the model's own words, or None when it is not certain.

    The detector is made for transcripts. In a line of text one word can decide it, and the
    wrong way: "Is Marco in Rome in May?" is Slovenian to it. So the answer counts only when it
    stays the same without any one of the words. A script of its own is certain at once.
    """
    text = CITATION_RE.sub(" ", QUOTED_RE.sub(" ", text))
    language = detect_text_language(text, hint=hint)
    words = set(_WORD_RE.findall(text.casefold()))
    if language is None or language in _OWN_SCRIPT or len(words) > _MAX_CHECKED_WORDS:
        return language
    for word in words:
        rest = re.sub(rf"\b{re.escape(word)}\b", " ", text, flags=re.IGNORECASE)
        if detect_text_language(rest, hint=hint) != language:
            return None
    return language


def resolve_chat_language(message: str, chat: Any = None) -> ChatLanguage:
    """Read the language of a message. `chat` is the `chatLanguage` that main sends with it."""
    chat = chat if isinstance(chat, dict) else {}
    requested = chat.get("requested")
    requested = requested if isinstance(requested, str) and _CODE_RE.fullmatch(requested) else ""
    # The newest text first: the last question, its answer, the question before. While a request
    # holds, answers are in its language, and that says nothing about the user.
    earlier = next((
        language for language in map(read_language, _texts(chat.get("samples"))) if language and language != requested
    ), None)
    detected = read_language(message, hint=earlier)
    known = detected or earlier or ""
    unseen = tuple(text[:_MAX_UNSEEN_CHARS] for text in _texts(chat.get("unseen"))[-_MAX_UNSEEN:])
    unseen_named = chat.get("unseenNamed")
    unseen_named = unseen_named[-len(unseen):] if unseen and isinstance(unseen_named, list) else []
    unseen_named = [[]] * (len(unseen) - len(unseen_named)) + unseen_named

    def find_named(text: str, given: Any) -> Tuple[str, ...]:
        # Main finds the names in every language, and here the English ones are enough.
        words = f" {_words(text)} "
        return tuple(code for code, name in LANGUAGE_NAMES.items() if code in _texts(given) or f" {name.casefold()} " in words)

    messages = [*zip(unseen, unseen_named), (message, chat.get("named"))]
    return ChatLanguage(
        known, requested or known, requested, unseen, bool(detected), tuple((text, find_named(text, given)) for text, given in reversed(messages)),
    )


def language_name(code: str) -> str:
    return f"{LANGUAGE_NAMES[code]} ({code})" if code in LANGUAGE_NAMES else f'the language with the ISO 639 code "{code}"'


def language_note(language: ChatLanguage) -> str:
    """The line after the user's message. The system prompt stays the same for every question."""
    if language.requested:
        note = f"Answer in {language_name(language.requested)}, as the user asked earlier, unless the user now asks for another language."
    elif language.clear:
        note = f"Answer in {language_name(language.message)}, the language of this message, unless the user asks for another language."
    else:
        note = (
            "Answer in the language of this message, whatever language the passages and earlier answers are in, "
            "unless the user asks for another language."
        )
        if language.message:
            note += f" If the message is too short to tell, answer in {language_name(language.message)}, the language used so far."
    if language.unseen:
        quoted = "; ".join(f'"{text}"' for text in language.unseen)
        note = f"You have not read these earlier messages of the user, use them only to see which language they ask for: {quoted}. {note}"
    return f"({note})"


# Fitting the passages builds the prompt several times.
_passage_language = lru_cache(maxsize=None)(read_language)


def translation_notes(language: ChatLanguage, evidence: Sequence[Dict[str, Any]]) -> List[str]:
    """The lines after the question when passages are in another language than the answer.

    First the weekdays of both languages side by side, for a language that has them in the table,
    then the shape of a quote.
    """
    if not language.answer:
        return []
    counts = Counter(filter(None, (_passage_language(str(item.get("text") or "")) for item in evidence)))
    ranked = sorted(counts, key=lambda code: (-counts[code], code))[:_MAX_WEEKDAY_LANGUAGES]
    common = [code for code in ranked if counts[code] >= _MIN_PASSAGE_SHARE * counts.total()]
    if not set(common) - {language.answer}:
        return []
    return [*filter(None, ["".join(weekday_rule(language.answer, code) for code in common).strip()]), QUOTE_NOTE]


def longest_translation_notes(language: ChatLanguage) -> str:
    """What the search has to leave room for, because it does not know the passages yet."""
    if not language.answer:
        return ""

    def size(text: str) -> int:
        return len(text.encode("utf-8"))

    # The answer can turn out to be in the language of the message, or in one that it names.
    return max((
        "".join([*sorted((weekday_rule(answer, code) for code in LANGUAGE_NAMES), key=size)[-_MAX_WEEKDAY_LANGUAGES:], "\n", QUOTE_NOTE])
        for answer in (language.answer, language.message, *language.named)
    ), key=size)


def _words(text: str) -> str:
    return " ".join(_WORD_RE.findall(unicodedata.normalize("NFKC", text).casefold()))


def read_language_request(raw: Any, messages: Sequence[str]) -> Optional[str]:
    """The code of a request that is in the user's own words, AUTO, or None."""
    code, colon, quoted = raw.partition(":") if isinstance(raw, str) else ("", "", "")
    code = code.strip().casefold()
    code = _CODE_OF_NAME.get(code, code)
    match = _CODE_RE.fullmatch(code)
    words = _words(quoted)
    if not colon or not words or (code != AUTO and match is None):
        return None
    for message in map(_words, messages):
        if f" {words} " in f" {message} " or (_UNSPACED_RE.search(words) and words in message):
            return AUTO if code == AUTO else match.group(1)
    return None


def requests_to_check_first(language: ChatLanguage) -> List[Tuple[str, str]]:
    """What to ask about before the answer: a request holds, and one of these messages may end it.

    The answer would follow the old request, and so say nothing about a new one. Each item is a
    message and a language, the newest message first: an older one counts only when it asks for nothing.
    """
    if not language.requested:
        return []
    found: List[Tuple[str, str]] = []
    for message, named in language.messages:
        # "Stop answering in French" and "switch back" end the request without a new one.
        ends = language.requested in named or bool(_WAY_BACK_RE.search(unicodedata.normalize("NFKC", message)))
        left = _MAX_CHECKED_FIRST - len(found)
        if left == 0 or any(message == text for text, _ in found):
            continue
        codes = [code for code in named if code != language.requested][:min(_MAX_NAMED_IN_A_MESSAGE, left - ends)]
        found.extend((message, code) for code in (*codes, *([AUTO] if ends else [])))
    return found


def find_language_to_check(answer: str, language: ChatLanguage) -> Optional[str]:
    """The language of an answer, when it is worth asking if the user wants to have it from now on.

    An answer in an unexpected language follows a request, or a task ("translate this"), or is a
    slip. In the expected language only a message that names it can ask for it to hold.
    """
    # A short answer is often not certain. It is enough that it does not look like the expected language.
    written = read_language(answer)
    if written is None:
        text = CITATION_RE.sub(" ", QUOTED_RE.sub(" ", answer))
        guess = detect_text_language(text)
        pair = {guess, language.answer} & DETECTABLE_LANGUAGES
        written = guess if guess and detect_text_language(text, hint=language.answer, candidates=pair) == guess else None
    written = written or next((code for code in language.named if code != language.requested), None)
    if not written or written == language.requested:
        return None
    return written if written in language.named or (language.answer and written != language.answer) else None


def build_request_check_messages(messages: Sequence[str], code: str, held: str = "") -> List[Dict[str, str]]:
    """Ask for the user's words that want answers in this language. No recording is part of it.

    With AUTO, for the words that end the request for answers in `held`.
    """
    name = LANGUAGE_NAMES.get(held if code == AUTO else code, held if code == AUTO else code)
    rules = [
        f"You read messages that a user wrote to an assistant. The assistant answers in {name}, because the user asked for it earlier. "
        f"Does the user now say that it should stop answering in {name}, or go back to the user's own language?",
        f'If so, copy the exact words that say it, in the user\'s language, for example "no more {name}", "switch back to my language" or "back to normal".',
        f'Leave words empty when the user asks for {name} or only mentions it, or goes back to something else, such as an earlier subject.',
    ] if code == AUTO else [
        f"You read messages that a user wrote to an assistant. Does the user say that the assistant should answer in {name}?",
        f'If so, copy the exact words that say it, in the user\'s language, for example "answer in {name}" or "{name} from now on".',
        f'Leave words empty when the user only mentions {name}, or wants one text in it: "translate this into {name}", "write that email in {name}".',
    ]
    return [
        {"role": "system", "content": "\n".join([*rules, 'Reply ONLY with JSON: {"words": ""}'])},
        {"role": "user", "content": "\n\n".join(messages)},
    ]


REQUEST_CHECK_FORMAT = {
    "type": "json_schema",
    "json_schema": {
        "name": "request_words",
        "strict": True,
        "schema": {
            "type": "object", "properties": {"words": {"type": "string"}}, "required": ["words"], "additionalProperties": False,
        },
    },
}


def split_language_line(reply: str) -> Tuple[str, str]:
    """A General chat reply without its language line, and what the line says."""
    match = _LANGUAGE_LINE_RE.search(reply)
    if not match:
        return reply, ""
    return reply[:match.start()] + reply[match.end():], match.group(1) or match.group(2) or ""


def hide_language_line(reply: str) -> str:
    """The same for a reply that is still being written."""
    reply, _ = split_language_line(reply)
    before, newline, last = reply.rpartition("\n")
    last = last.strip()
    if last and (_LINE_START.startswith(last) or (last.startswith(f"{_LINE_START} ") and "]" not in last)):
        return before.rstrip() if newline else ""
    return reply


def letters_only(text: str) -> str:
    return "".join(character for character in unicodedata.normalize("NFKC", text).casefold() if character.isalnum())


def passage_letters(evidence: Sequence[Dict[str, Any]], *, titles: bool = True) -> str:
    """What a quote is looked up in. A quote can run from one passage into the next."""
    texts = "".join(letters_only(str(item.get("text") or "")) for item in evidence)
    return "\n".join([texts, *(letters_only(str(item.get("meetingTitle") or "")) for item in evidence if titles)])


def passage_languages(cited: Sequence[Dict[str, Any]], evidence: Sequence[Dict[str, Any]]) -> List[Optional[str]]:
    """The language of each cited passage. One that is too short to tell has that of its recording, as far as it was found."""
    def read_recording(meeting_id: Any) -> Optional[str]:
        return _passage_language("\n".join(str(item.get("text") or "") for item in evidence if item.get("meetingId") == meeting_id))

    return [_passage_language(str(item.get("text") or "")) or read_recording(item.get("meetingId")) for item in cited]


def in_passages(words: str, passages: str) -> bool:
    return all(letters_only(part) in passages for part in _OMISSION_RE.split(words))


def unquote_translations(
    markdown: str, cited: Sequence[Dict[str, Any]], answer_language: str = "", evidence: Optional[Sequence[Dict[str, Any]]] = None,
) -> str:
    """Take the quotation marks from words that no passage has, when the cited ones speak another language.

    Only the original words may look like a quote, so a translation loses its marks, and so do words
    that the model changed. Nothing changes in an answer that speaks the language of its passages.
    When a language is unknown, the quote can be a translation.
    """
    evidence = cited if evidence is None else evidence
    own = read_language(markdown) or answer_language
    if not set(passage_languages(cited, evidence)) - {own}:
        return markdown
    passages = passage_letters(evidence)

    def is_original(words: str) -> bool:
        return in_passages(words, passages)

    def unquote(match: re.Match[str]) -> str:
        quoted = match.group(2)
        if not quoted or is_original(quoted[1:-1]):
            return match.group(0)
        return CODE_OR_QUOTED_RE.sub(unquote, quoted[1:-1].strip())

    def is_original_line(line: str) -> bool:
        plain = CITATION_RE.sub("", BLOCKQUOTE_RE.sub("", line)).strip()
        return bool(QUOTED_RE.search(plain)) or is_original(_TRAILING_BRACKETS_RE.sub("", plain) or plain)

    lines = markdown.split("\n")
    fence = False
    index = 0
    while index < len(lines):
        if FENCE_RE.match(lines[index]):
            fence = not fence
        end = index
        while not fence and end < len(lines) and BLOCKQUOTE_RE.match(lines[end]):
            end += 1
        if end > index and not any(map(is_original_line, lines[index:end])):
            lines[index:end] = [BLOCKQUOTE_RE.sub("", line) for line in lines[index:end]]
        for position in range(index, max(end, index + 1)):
            if not fence:
                lines[position] = CODE_OR_QUOTED_RE.sub(unquote, lines[position])
        index = max(end, index + 1)
    return "\n".join(lines)
