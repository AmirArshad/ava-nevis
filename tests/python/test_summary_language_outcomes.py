"""What a user gets when the local language check is sure, unsure or has too little to judge."""
import json
import subprocess
import sys
from pathlib import Path

import pytest

import summaries.summary_runner as runner
from summaries.summary_language import (
    MISMATCH, NO_ANSWER, TOO_LITTLE, UNCLEAR, OutputLanguageError, SummaryLanguageError, TranscriptLanguageError,
    build_language_check_prompt,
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
            return json.dumps({key: value for key, value in summary_answer.items() if key != 'share'})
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


@pytest.mark.parametrize('summary,answer,reason', [
    (LONG_SUMMARY, BULGARIAN, MISMATCH),
    (SHORT_SUMMARY, BULGARIAN, MISMATCH),
    (SHORT_SUMMARY, UNKNOWN, TOO_LITTLE),
    ({'summary': 'A short sound test.'}, SURE, TOO_LITTLE),
    (LONG_SUMMARY, UNSURE, UNCLEAR),
    (LONG_SUMMARY, UNKNOWN, UNCLEAR),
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
        for reason in (MISMATCH, TOO_LITTLE, UNCLEAR, NO_ANSWER)
    ]
    assert len(set(messages)) == len(messages)


def test_the_check_asks_for_a_best_guess_on_short_prose_without_naming_the_expected_language():
    for transcript in (True, False):
        prompt = build_language_check_prompt(SHORT_ENGLISH, transcript=transcript)
        assert 'return its code, with certain=false if you are not sure' in prompt
        assert 'could equally be another language' in prompt
        assert 'expected' not in prompt and 'confirmed' not in prompt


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
    ({}, {'summary': 'A short sound test.'},
     'The summary is too short to confirm that it is in English. The recording may have too little speech to summarize.'),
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
