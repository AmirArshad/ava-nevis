"""What a user gets when the local language check is sure, unsure or has too little to judge."""
import json
import subprocess
import sys
from pathlib import Path

import pytest

import summaries.summary_runner as runner
from summaries.summary_language import (
    MISMATCH, NO_ANSWER, TOO_LITTLE, UNCLEAR, OutputLanguageError, SummaryLanguageError, TranscriptLanguageError,
    build_language_check_prompt, check_output_language, check_transcript_language,
)

ROOT = Path(__file__).parents[2]
# About ten seconds of clear speech.
SHORT_ENGLISH = 'Hello, this is a short test recording in English. I want to see if the summary works for it.'
SHORT_SUMMARY = {'summary': 'The speaker makes a short test recording in English to see if the summary works.'}
LONG_ENGLISH = ' '.join([SHORT_ENGLISH] * 8)
LONG_SUMMARY = {'summary': ' '.join([SHORT_SUMMARY['summary']] * 8)}
SURE = {'language': 'en', 'certain': True, 'share': 1}
UNSURE = {'language': 'en', 'certain': False, 'share': 1}
UNKNOWN = {'language': 'unknown', 'certain': False, 'share': 0}
BULGARIAN = {'language': 'bg', 'certain': True, 'share': 1}


def summarize(text, *, transcript_answer=SURE, summary_answer=SURE, summary=SHORT_SUMMARY):
    """Run the real pipeline with fixed model answers. Returns (summary or error, calls)."""
    calls = []

    def run_prompt(_runtime, path, _max_tokens):
        name = Path(path).name
        calls.append(name)
        if name == 'transcript-language.prompt.txt':
            return json.dumps(transcript_answer)
        if name.endswith('-language.prompt.txt'):
            answer = summary_answer() if callable(summary_answer) else summary_answer
            return json.dumps({key: value for key, value in answer.items() if key != 'share'} if isinstance(answer, dict) else answer)
        return json.dumps(summary)

    try:
        result = runner.generate_summary_from_segments(
            meeting_id='synthetic', segments=[{'text': text}], runtime={}, language='en', run_prompt=run_prompt,
        )
    except SummaryLanguageError as error:
        return error, calls
    return result, calls


@pytest.mark.parametrize('answers', [
    {'transcript_answer': UNSURE},
    {'summary_answer': UNSURE},
    {'transcript_answer': UNSURE, 'summary_answer': UNSURE},
])
def test_short_clear_english_gets_a_summary_when_the_model_names_english_but_is_not_certain(answers):
    result, calls = summarize(SHORT_ENGLISH, **answers)
    assert not isinstance(result, Exception), f'refused: {result}'
    assert result['summary'] == SHORT_SUMMARY['summary']
    # Neither check is skipped, and nothing is generated twice.
    assert calls == ['transcript-language.prompt.txt', 'chunk-1.prompt.txt', 'chunk-1-language.prompt.txt']


@pytest.mark.parametrize('text,answer,reason', [
    (LONG_ENGLISH, BULGARIAN, MISMATCH),
    (SHORT_ENGLISH, BULGARIAN, MISMATCH),
    # Naming another language without being certain is no proof of a wrong language.
    (SHORT_ENGLISH, {**BULGARIAN, 'certain': False}, TOO_LITTLE),
    (SHORT_ENGLISH, UNKNOWN, TOO_LITTLE),
    ('Mira Friday', SURE, TOO_LITTLE),
    # Length does not explain doubt about a long transcript.
    (LONG_ENGLISH, UNSURE, UNCLEAR),
    (LONG_ENGLISH, UNKNOWN, UNCLEAR),
    # A short transcript still needs a clear majority.
    (SHORT_ENGLISH, {**SURE, 'share': 0.5}, UNCLEAR),
    (SHORT_ENGLISH, {**UNSURE, 'share': 0.5}, UNCLEAR),
    (SHORT_ENGLISH, {'language': 'en', 'certain': False}, UNCLEAR),
    (SHORT_ENGLISH, {**SURE, 'certain': 'false'}, UNCLEAR),
])
def test_a_refused_transcript_says_why_and_stops_before_the_summary(text, answer, reason):
    error, calls = summarize(text, transcript_answer=answer)
    assert isinstance(error, TranscriptLanguageError)
    assert error.reason == reason
    # Asked once at most, never again, and below the evidence floor not at all.
    assert calls == ([] if text == 'Mira Friday' else ['transcript-language.prompt.txt'])


# A real run (Qwen3.5 9B): clear English, but the model named Bulgarian because of the names.
NAMES_ENGLISH = 'Okay, quick note about Sofia and Plovdiv. Ivan Petrov and Maria Dimitrova will call Georgi on Monday.'
NAMES_SUMMARY = {
    'summary': 'A brief note regarding Sofia and Plovdiv, with Ivan Petrov and Maria Dimitrova scheduled to call Georgi on Monday.',
    'topics': [{'title': 'Call', 'details': 'Ivan Petrov and Maria Dimitrova will contact Georgi on Monday.'}],
}
UNSURE_BULGARIAN = {'language': 'bg', 'certain': False}


@pytest.mark.parametrize('text,summary,answer', [
    (NAMES_ENGLISH, NAMES_SUMMARY, UNSURE_BULGARIAN),
    (SHORT_ENGLISH, SHORT_SUMMARY, UNKNOWN),
    (SHORT_ENGLISH, SHORT_SUMMARY, {'language': 'en', 'certain': 'false'}),
    (SHORT_ENGLISH, SHORT_SUMMARY, ['no usable answer']),
    # Under the evidence floor the model is not even asked.
    (SHORT_ENGLISH, {'summary': 'A short sound test.'}, BULGARIAN),
])
def test_a_short_summary_is_kept_unless_the_model_is_certain_of_another_language(text, summary, answer):
    result, calls = summarize(text, summary=summary, summary_answer=answer)
    assert not isinstance(result, Exception), f'refused: {result}'
    assert result['summary'] == summary['summary']
    # Doubt about a short text does not cost a second generation.
    assert calls.count('chunk-1.prompt.txt') == 1


def test_a_short_summary_is_kept_when_only_the_first_try_was_certainly_another_language():
    answers = iter([{'language': 'bg', 'certain': True}, UNSURE_BULGARIAN])
    result, calls = summarize(NAMES_ENGLISH, summary=NAMES_SUMMARY, summary_answer=lambda: next(answers))
    assert not isinstance(result, Exception), f'refused: {result}'
    assert calls.count('chunk-1.prompt.txt') == 2


@pytest.mark.parametrize('summary,answer,reason', [
    (LONG_SUMMARY, BULGARIAN, MISMATCH),
    (SHORT_SUMMARY, BULGARIAN, MISMATCH),
    (NAMES_SUMMARY, BULGARIAN, MISMATCH),
    # Length does not explain doubt about a long summary.
    (LONG_SUMMARY, UNSURE, UNCLEAR),
    (LONG_SUMMARY, UNSURE_BULGARIAN, UNCLEAR),
    (LONG_SUMMARY, UNKNOWN, UNCLEAR),
    (LONG_SUMMARY, ['no usable answer'], NO_ANSWER),
])
def test_a_refused_summary_says_why_after_one_more_try(summary, answer, reason):
    error, calls = summarize(SHORT_ENGLISH, summary=summary, summary_answer=answer)
    assert isinstance(error, OutputLanguageError)
    assert error.reason == reason
    assert calls.count('chunk-1.prompt.txt') == 2


def test_the_two_checks_and_their_reasons_never_share_a_message():
    messages = [
        str(kind(reason, 'en'))
        for kind in (TranscriptLanguageError, OutputLanguageError)
        for reason in kind.messages
    ]
    # A summary is never refused for being short.
    assert set(TranscriptLanguageError.messages) - set(OutputLanguageError.messages) == {TOO_LITTLE}
    assert len(set(messages)) == len(messages)


def test_the_check_asks_for_a_best_guess_on_short_prose_without_naming_the_expected_language():
    for transcript in (True, False):
        prompt = build_language_check_prompt(SHORT_ENGLISH, transcript=transcript)
        assert 'return its code, with certain=false if you are not sure' in prompt
        assert 'could equally be another language' in prompt
        assert 'expected' not in prompt and 'confirmed' not in prompt


def test_the_summary_check_says_that_names_do_not_decide_the_language():
    rule = 'Names of people, places, products and organizations can come from any language'
    assert rule in build_language_check_prompt(NAMES_SUMMARY['summary'])
    assert rule not in build_language_check_prompt(NAMES_SUMMARY['summary'], transcript=True)


SHOW_FAILURE = """
const { parseAiBackendProgressLine, summarizeAiBackendError } = require('./src/main-process/ai-progress-helpers');
const { formatSummaryFailureView } = require('./src/renderer/summary-ui-helpers');
const stderr = require('fs').readFileSync(0, 'utf8');
const event = stderr.split('\\n').map((line) => parseAiBackendProgressLine(line, 'summary')).findLast(Boolean);
const message = summarizeAiBackendError({ errorOutput: stderr, genericMessage: 'Local summary generation failed.' });
process.stdout.write(formatSummaryFailureView({ errorCode: event.errorCode, fallbackMessage: message }).message);
"""


@pytest.mark.parametrize('answers,summary,shown', [
    ({'transcript_answer': BULGARIAN}, SHORT_SUMMARY,
     'The transcript does not seem to be mainly in English. Choose the language spoken in the recording and try again.'),
    ({'transcript_answer': UNKNOWN}, SHORT_SUMMARY,
     'This recording has too little speech to confirm that it is in English. Check the chosen language. '
     'A summary needs a few full sentences.'),
    ({'summary_answer': BULGARIAN}, SHORT_SUMMARY,
     'The model did not write the summary in English. Try again or choose another summary model.'),
    ({'summary_answer': UNKNOWN}, LONG_SUMMARY,
     'It is not clear that the summary is in English. Try again or choose another summary model.'),
])
def test_each_message_reaches_the_window_unchanged_and_without_text_from_the_recording(
    tmp_path, monkeypatch, capsys, answers, summary, shown,
):
    transcript = tmp_path / 'meeting.md'
    transcript.write_text(SHORT_ENGLISH, encoding='utf-8')

    def fail(**_kwargs):
        error, _calls = summarize(SHORT_ENGLISH, summary=summary, **answers)
        raise error

    monkeypatch.setattr(runner, 'generate_summary', fail)
    monkeypatch.setattr(sys, 'argv', [
        'summary_runner.py', '--meeting-id', 'synthetic', '--transcript', str(transcript),
        '--runtime-dir', str(tmp_path), '--model-path', str(tmp_path / 'model.gguf'), '--language', 'en',
        '--source-transcript-hash', 'sha256:synthetic', '--model-id', 'qwen3.5-9b-q4-k-m',
    ])
    with pytest.raises(SystemExit):
        runner.main()
    stderr = capsys.readouterr().err
    assert SHORT_ENGLISH not in stderr and summary['summary'] not in stderr
    window = subprocess.run(['node', '-e', SHOW_FAILURE], cwd=ROOT, input=stderr, check=True, capture_output=True, text=True)
    assert window.stdout == shown


CHINESE = '我们决定周一开始试点，预算不变，供应商是否按时交货仍待确认。'
HINDI = 'हम सोमवार को परीक्षण शुरू करेंगे और बजट नहीं बदलेगा। '
BULGARIAN_TEXT = 'Екипът реши да започне в понеделник и бюджетът не се променя. '
PERSIAN = 'تیم تصمیم گرفت پروژه را روز دوشنبه آغاز کند و بودجه تغییری نمی‌کند. '


def _prose(sentence, letters):
    """Repeat a sentence until it holds exactly this many letters."""
    text, count = '', 0
    while count < letters:
        character = sentence[len(text) % len(sentence)]
        text += character
        count += character.isalpha()
    return text


def _refusal(check, text, answer, tmp_path, language='en'):
    """The reason one check gives, or None when it accepts, and how often the model was asked."""
    asked = []

    def run_prompt(_runtime, path, _max_tokens):
        asked.append(path)
        return json.dumps(answer)

    try:
        if check == 'transcript':
            check_transcript_language(text, language, {}, run_prompt, tmp_path)
        else:
            check_output_language({'summary': text}, language, {}, run_prompt, tmp_path, 'chunk-1')
    except (TranscriptLanguageError, OutputLanguageError) as error:
        return error.reason, len(asked)
    return None, len(asked)


@pytest.mark.parametrize('check', ['transcript', 'summary'])
@pytest.mark.parametrize('text', [SHORT_ENGLISH, LONG_ENGLISH], ids=['short', 'long'])
@pytest.mark.parametrize('named', ['Bulgarian', 'bul', 'bg-bg', 'hi-mr', 'Bulgarian (bg)'])
def test_a_certain_other_language_is_a_mismatch_in_any_format(tmp_path, check, text, named):
    assert _refusal(check, text, {'language': named, 'certain': True, 'share': 1}, tmp_path) == (MISMATCH, 1)


@pytest.mark.parametrize('check', ['transcript', 'summary'])
@pytest.mark.parametrize('text', [SHORT_ENGLISH, LONG_ENGLISH], ids=['short', 'long'])
@pytest.mark.parametrize('language,named', [
    ('en', 'en-GB'), ('en', 'English'), ('en', 'ENGLISH'), ('en', ' EN '), ('zh', 'zh-Hant-TW'), ('zh', 'chinese'),
    ('en', 'EN'), ('en', 'en-us'), ('en', 'en_US'), ('zh', 'zh-cn'), ('zh', 'zh_CN'),
])
def test_the_expected_language_is_accepted_by_code_or_english_name(tmp_path, check, text, language, named):
    assert _refusal(check, text, {'language': named, 'certain': True, 'share': 1}, tmp_path, language) == (None, 1)


@pytest.mark.parametrize('check', ['transcript', 'summary'])
@pytest.mark.parametrize('text', [SHORT_ENGLISH, LONG_ENGLISH], ids=['short', 'long'])
@pytest.mark.parametrize('language,named', [
    ('es', 'pt'), ('es', 'pt_BR'), ('es', 'ca-es'), ('en', 'enm'), ('en', 'e'), ('en', 'x-en'), ('en', '_en'), ('en', 'en us'),
])
def test_only_a_first_part_that_is_exactly_the_expected_code_counts(tmp_path, check, text, language, named):
    assert _refusal(check, text, {'language': named, 'certain': True, 'share': 1}, tmp_path, language) == (MISMATCH, 1)


@pytest.mark.parametrize('named', ['unknown', 'Unknown', 'und', 'UND', 'mixed', 'Mixed', '', ' ', None, 7, ['bg']])
def test_an_answer_without_a_language_is_never_a_mismatch(tmp_path, named):
    answer = {'language': named, 'certain': True, 'share': 1}
    assert _refusal('transcript', SHORT_ENGLISH, answer, tmp_path)[0] == TOO_LITTLE
    assert _refusal('transcript', LONG_ENGLISH, answer, tmp_path)[0] == UNCLEAR
    assert _refusal('summary', SHORT_ENGLISH, answer, tmp_path)[0] is None
    assert _refusal('summary', LONG_ENGLISH, answer, tmp_path)[0] == UNCLEAR


@pytest.mark.parametrize('sentence,letters', [
    (SHORT_ENGLISH, 400), (BULGARIAN_TEXT, 400), (PERSIAN, 400), (HINDI, 400), (CHINESE, 200),
], ids=['english', 'bulgarian', 'persian', 'hindi', 'chinese'])
def test_a_text_is_short_up_to_about_the_same_amount_in_every_script(tmp_path, sentence, letters):
    below, at = _prose(sentence, letters - 1), _prose(sentence, letters)
    assert _refusal('summary', below, UNKNOWN, tmp_path)[0] is None
    assert _refusal('summary', at, UNKNOWN, tmp_path)[0] == UNCLEAR
    assert _refusal('transcript', below, UNKNOWN, tmp_path)[0] == TOO_LITTLE
    assert _refusal('transcript', at, UNKNOWN, tmp_path)[0] == UNCLEAR
    assert _refusal('transcript', below, UNSURE, tmp_path)[0] is None
    assert _refusal('transcript', at, UNSURE, tmp_path)[0] == UNCLEAR


def test_a_long_chinese_summary_of_an_english_recording_is_refused_when_the_model_is_unsure():
    error, calls = summarize(SHORT_ENGLISH, summary={'summary': _prose(CHINESE, 330)}, summary_answer=UNKNOWN)
    assert isinstance(error, OutputLanguageError) and error.reason == UNCLEAR
    assert calls.count('chunk-1.prompt.txt') == 2


@pytest.mark.parametrize('sentence,letters', [(SHORT_ENGLISH, 40), (CHINESE, 20)], ids=['english', 'chinese'])
def test_the_evidence_floor_lets_one_real_sentence_through_in_every_script(tmp_path, sentence, letters):
    assert _refusal('transcript', _prose(sentence, letters - 1), SURE, tmp_path) == (TOO_LITTLE, 0)
    assert _refusal('transcript', _prose(sentence, letters), SURE, tmp_path) == (None, 1)
