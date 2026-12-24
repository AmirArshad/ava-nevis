"""The app adds the translation that a model left out after a quote in another language."""

import json

import pytest

from backend.history_qa import qa_runner
from backend.history_qa.qa_runner import execute_qa_request
from backend.history_qa.quote_translations import MAX_QUOTES, MAX_QUOTE_CHARS, Quote, QuotesToTranslate, add_translations

ENGLISH = {
    "evidenceId": "E1", "meetingId": "m1", "meetingTitle": "Offsite", "speaker": "Anna", "startSec": 5,
    "text": "The hotel holds the rooms until Friday the twenty-third of May. After that the group rate is gone.",
}
ITALIAN = {
    "evidenceId": "E2", "meetingId": "m2", "meetingTitle": "Fornitori", "speaker": "Marco", "startSec": 12,
    "text": "Allora, il prezzo è fisso e non cambia fino al 14 marzo, ha detto Marco. Sei settimane sono troppe per tutti.",
}
GERMAN = {
    "evidenceId": "E3", "meetingId": "m3", "meetingTitle": "Buchhaltung", "speaker": "Jan", "startSec": 9,
    "text": "Die Schnittstelle zur Buchhaltung ist noch nicht getestet, und das müssen wir auch noch machen.",
}
IN_PERSIAN = "تا کی هتل اتاق‌ها را نگه می‌دارد؟"
IN_ENGLISH = "What did they say about the price?"
HELD = "تا جمعه بیست و سوم مه نگه می‌دارند"
QUOTE = "Friday the twenty-third of May. After that the group rate is gone."
QUOTE_IN_PERSIAN = "جمعه بیست و سوم مه. بعد از آن نرخ گروهی از بین می‌رود."


def _grounded(answer):
    return json.dumps({"languageRequest": "", "answerMarkdown": answer, "insufficientEvidence": False}, ensure_ascii=False)


def _translations(*texts):
    return json.dumps({"translations": {str(number): text for number, text in enumerate(texts, 1)}}, ensure_ascii=False)


@pytest.fixture
def ask(monkeypatch):
    """Asks one question of a fake model. `calls` holds what the server was sent."""
    calls = []

    def run(question, *replies, evidence=(ENGLISH, ITALIAN, GERMAN), **payload):
        pending = list(replies)
        calls.clear()

        def complete(**kwargs):
            calls.append(kwargs)
            reply = pending.pop(0)
            if isinstance(reply, Exception):
                kwargs["on_length_limit"]()
                raise reply
            return reply

        monkeypatch.setattr(qa_runner, "call_llama_server", complete)
        result = execute_qa_request({
            "question": question, "chatMode": "grounded", "evidence": list(evidence), "executionMode": "server",
            "serverUrl": "http://127.0.0.1:9", **payload,
        })
        assert pending == []
        assert result["status"] == "answered"
        return result["answerMarkdown"]

    run.calls = calls
    return run


def test_a_quote_without_its_translation_gets_one(ask):
    answer = ask(IN_PERSIAN, _grounded(f'{HELD}: "{QUOTE}" [E1].'), _translations(QUOTE_IN_PERSIAN))
    assert answer == f'{HELD}: "{QUOTE}" ({QUOTE_IN_PERSIAN}) [E1].'
    first, second = ask.calls
    prompt = second["messages"][-1]["content"]
    assert f"1. {QUOTE}" in prompt and "into Persian (fa)" in prompt
    # The weekdays go wrong here as well, and their table helps only at the end.
    assert prompt.splitlines()[-1].startswith("Translate each weekday with this table") and "Friday = جمعه" in prompt
    # Behind the first answer, so the server still has the transcript in its cache.
    assert second["messages"][:len(first["messages"])] == first["messages"]
    assert second["response_format"]["json_schema"]["schema"]["properties"]["translations"]["required"] == ["1"]
    assert second["max_tokens"] < first["max_tokens"] and second["timeout_seconds"] == 60


def test_only_quotes_that_lack_a_translation_are_asked_about(ask):
    answer = (
        "## Price\n\n"
        "- “il prezzo è fisso” (the price is fixed) [E2]\n"
        "- “Sei settimane sono troppe” [E2] (Six weeks are too many)\n"
        "- Six weeks are too many (“Sei settimane sono troppe”) [E2]\n"
        "- “Die Schnittstelle zur Buchhaltung ist noch nicht getestet” [E3]\n"
        "- “non cambia fino al 14 marzo” [E2], and once more “non cambia fino al 14 marzo” [E2]\n"
        "- “the group rate is gone” [E1] and `“il prezzo”` [E2]\n\n"
        "> Allora, il prezzo è fisso\n> e non cambia [E2]\n\n"
        "> “ha detto Marco”\n> (Marco said) [E2]"
    )
    shown = ask(IN_ENGLISH, _grounded(answer), _translations(
        "The interface to accounting is not tested yet", "it does not change until 14 March", "So, the price is fixed and does not change",
    ))
    assert shown == (
        answer.replace("getestet”", "getestet” (The interface to accounting is not tested yet)")
        .replace("marzo”", "marzo” (it does not change until 14 March)")
        .replace("> e non cambia", "> e non cambia (So, the price is fixed and does not change)")
    )


@pytest.mark.parametrize("question, answer", [
    (IN_ENGLISH, "The price is fixed [E2]."),
    (IN_ENGLISH, "“il prezzo è fisso” (the price is fixed) [E2]"),
    (IN_ENGLISH, "They said “the group rate is gone” in the call [E1]."),
    # The answer speaks the language of its passage.
    ("Che cosa hanno detto del prezzo di oggi?", "Marco ha detto che “il prezzo è fisso” per questo cliente [E2]."),
    # Longer than a quote should be.
    (IN_ENGLISH, f"It is said here, and they all know it [E2]: “{'il prezzo è fisso e non cambia, ' * 10}” [E2]"),
])
def test_without_such_a_quote_there_is_no_second_call(ask, question, answer):
    assert len(answer) < 80 or MAX_QUOTE_CHARS < len(answer)
    ask(question, _grounded(answer))
    assert len(ask.calls) == 1


@pytest.mark.parametrize("reply", [
    RuntimeError("The server stopped."), TimeoutError("late"), "", "no JSON", '{"translations": "x"}', '{"translations": {"2": "x"}}',
    _translations(5), _translations(""), _translations("..."), _translations("x" * 500),
    # The quote again, or another text in its language, is no translation.
    _translations("Il prezzo è fisso!"), _translations("il prezzo non cambia per tutti questi clienti"),
])
def test_a_translation_that_cannot_be_used_changes_nothing(ask, reply):
    answer = "They all agreed that “il prezzo è fisso” [E2]."
    assert ask(IN_ENGLISH, _grounded(answer), reply) == answer


def test_what_the_model_returns_stays_in_the_brackets(ask):
    """It can neither look like a quote, nor cite, nor start a new line."""
    shown = ask(IN_ENGLISH, _grounded("They all agreed that “il prezzo è fisso” [E2]."), _translations('(“The price”\n\n| is "fixed" [E1])'))
    assert shown == "They all agreed that “il prezzo è fisso” (The price is fixed) [E2]."


def test_changed_words_lose_their_marks_and_keep_their_translation(ask):
    shown = ask(IN_ENGLISH, _grounded("They all agreed that “il prezzo è sempre fisso per tutti” [E2]."), _translations("the price is always fixed"))
    assert shown == "They all agreed that il prezzo è sempre fisso per tutti (the price is always fixed) [E2]."


def test_a_quote_may_run_into_the_next_passage(ask):
    parts = [{**ITALIAN, "text": "Allora, il prezzo è fisso"}, {**ITALIAN, "evidenceId": "E3", "text": "e non cambia per tutti questi clienti."}]
    answer = "They said “il prezzo è fisso e non cambia” (the price is fixed and does not change) [E2] [E3]."
    assert ask(IN_ENGLISH, _grounded(answer), evidence=parts) == answer


def test_only_so_many_quotes_are_translated(ask):
    spoken = [f"questo è il punto numero {number} della lista" for number in range(MAX_QUOTES + 2)]
    many = {**ITALIAN, "text": ". ".join(spoken)}
    answer = "\n".join(f"- They said this about it: “{text}” [E2]" for text in spoken)
    shown = ask(IN_ENGLISH, _grounded(answer), _translations(*[f"this is the point {number}" for number in range(MAX_QUOTES)]), evidence=[many])
    assert shown.count("(this is the point") == MAX_QUOTES
    assert shown.endswith(f"“{spoken[-1]}” [E2]")


def test_a_quote_from_a_very_short_passage_gets_its_translation(ask):
    short = {**ITALIAN, "evidenceId": "E1", "text": "Consegniamo a giugno, d'accordo."}
    answer = ask(IN_ENGLISH, _grounded("They all agreed that ‘Consegniamo a giugno’ [E1]."), _translations("We deliver in June"), evidence=[short, ITALIAN])
    assert answer == "They all agreed that ‘Consegniamo a giugno’ (We deliver in June) [E1]."


PRICE = "Il prezzo è di 1.500 euro dal 14 marzo"


@pytest.mark.parametrize("quote, translation, usable", [
    (PRICE, "The price is 15,000 euros from March 4", False),
    (PRICE, "The price is 1,500 euros from March 4", False),
    (PRICE, "The price is 1.5 euros from March 14", False),
    (PRICE, "The price is 1,500 euros from March 14", True),
    (PRICE, "The price is 1 500 euros from March 14th", True),
    (PRICE, "The price is 1500 euros from March 14", True),
    (PRICE, "قیمت از ۱۴ مارس ۱٬۵۰۰ یورو است", True),
    (PRICE, "السعر ١٬٥٠٠ يورو من ١٤ مارس", True),
    (PRICE, "قیمت از ۴ مارس ۱٬۵۰۰ یورو است", False),
    # In words: nothing here is a wrong number.
    (PRICE, "The price is fifteen hundred euros from the fourteenth of March", True),
    ("Costa 1.500,50 euro", "It costs 1,500.50 euros", True),
    ("Costa 1.500,50 euro", "It costs 1,500.05 euros", False),
    ("Sono 3,5 milioni", "It is 3.5 million", True),
    ("Sono 3,5 milioni", "It is 3.50 million", True),
    ("Sono 3,5 milioni", "It is 35 million", False),
    ("Sono 3,5 milioni", "It is 3 million", False),
    ("قیمت ۱٬۵۰۰ یورو و ۳٫۵ درصد است", "The price is 1,500 euros and 3.5 percent", True),
    ("कीमत 1,50,000 रुपये है", "The price is 150,000 rupees", True),
    ("Ci vediamo alle 14.30 del 14.03.2025", "We meet at 14:30 on March 14, 2025", True),
    ("Ci vediamo alle 14.30 del 14.03.2025", "We meet at 14:30 on 14/3/2025", True),
    ("Ci vediamo alle 14.30 del 14.03.2025", "We meet at 13:40 on March 14, 2025", False),
    ("On se voit à 14h30", "We meet at 14:30", True),
    ("Il 14 300 persone", "On the 14th, 300 people", True),
    # Transcripts often have numbers in words, and a translation may write them in digits.
    ("ventitré maggio", "May 23", True),
    ("venti per cento", "20 percent", True),
    ("بیست درصد", "20 percent", True),
    ("il 14 marzo alle due e mezza", "March 14 at 2:30", True),
    ("il 14 marzo alle due e mezza", "March 15 at 2:30", False),
    ("1.500 euro", "fifteen hundred euros", True),
    ("alle 14.30", "at 2:30 PM", True),
    ("alle 14", "at 2 p.m.", True),
    ("alle 14.30", "at 2:30 AM", False),
    ("alle 14.30", "at 3:30 PM", False),
    ("alle 0.15 e alle 12.15", "at 12:15 am and 12:15 pm", True),
    ("at 2:30 PM", "alle 14.30", True),
    ("at 2:30 PM", "ساعت ۲:۳۰ بعدازظهر", True),
    # A multiplier after the digits: the translation has another number for the same value.
    ("3億円", "300 million yen", True),
    ("1万5千円", "15,000 yen", True),
    ("1万5000円です", "It is 15,000 yen", True),
    ("3억 5천만 원", "350 million won", True),
    ("500万", "5 million", True),
    ("5 लाख", "500,000", True),
    ("5 हज़ार", "5,000", True),
    ("۲ میلیون یورو", "2,000,000 euros", True),
    ("٣ آلاف يورو", "3,000 euros", True),
    ("2 mila euro", "2,000 euros", True),
    ("2 mil euros", "2,000 euros", True),
    ("3,5 millones de euros", "3,500,000 euros", True),
    ("1,5 miljoonaa euroa", "1,500,000 euros", True),
    ("2 miliardi", "2,000,000,000", True),
    ("5 tausend Euro", "5,000 euros", True),
    ("5 тысяч евро", "5,000 euros", True),
    ("5 tys. euro", "5,000 euros", True),
    ("500 triệu đồng", "500,000,000 dong", True),
    ("5 bin lira", "5,000 lira", True),
    ("5 мільярдів", "5,000,000,000", True),
    ("2 mila euro e 3 milioni", "2,000 euros and 3 million", True),
    ("2 mila euro e 3 milioni", "2,000 euros and 30 million", False),
    # The other numbers of the quote still count.
    ("2 mila euro dal 14 marzo", "2,000 euros from March 14", True),
    ("2 mila euro dal 14 marzo", "2,000 euros from March 4", False),
    ("3月14日に3億円", "300 million yen on March 14", True),
    ("3月14日に3億円", "300 million yen on March 4", False),
    # These only begin like a multiplier.
    ("5 miles", "15 kilometres", False),
    ("5 millimetri", "50 millimetres", False),
    ("5 minuti", "15 minutes", False),
    ("halb 3", "2:30", True),
    ("om half 3", "at 14:30", True),
])
def test_a_translation_with_a_swapped_number_is_left_out(quote, translation, usable):
    wanted = QuotesToTranslate((Quote(quote, 0, len(quote) + 2),), (quote,), "xx", ())
    shown = add_translations(f"“{quote}” [E2]", wanted, _translations(translation))
    assert shown == (f"“{quote}” ({translation}) [E2]" if usable else f"“{quote}” [E2]")


def test_a_one_shot_run_does_not_load_the_model_again(monkeypatch):
    replies = [_grounded("They all agreed that “il prezzo è fisso” [E2].")]
    monkeypatch.setattr(qa_runner, "resolve_llama_runtime", lambda **_: {})
    monkeypatch.setattr(qa_runner, "apply_inference_descriptor", lambda *_: {"inference": {}})
    monkeypatch.setattr(qa_runner, "run_llama_prompt", lambda *_, **__: replies.pop())
    result = execute_qa_request({"question": IN_ENGLISH, "chatMode": "grounded", "evidence": [ITALIAN], "executionMode": "cli"})
    assert result["answerMarkdown"] == "They all agreed that “il prezzo è fisso” [E2]."
