import math

import pytest

from backend.transcription.parakeet_segments import (
    InvalidParakeetOutput, assemble, repair_seam, retain_owned, token_words, windows,
)


def test_windows_bounded_and_final_partial():
    parts = list(windows(39.2))
    assert [(p.ownership_start, p.ownership_end) for p in parts] == [(0, 18), (18, 36), (36, 39.2)]
    assert all(p.input_end - p.input_start <= 18.7 + 1e-8 for p in parts)
    assert parts[0].input_start == 0
    assert parts[-1].input_end == 39.2


def test_offsets_once_and_ownership():
    part = list(windows(36))[1]
    words = token_words([{'text': ' hello', 'start': .2}, {'text': ' there', 'start': .5}],
                        input_start=17.65, input_end=36, segment_start=.1,
                        segment_end=1.0, starts_only=True)
    assert words[0]['start'] == pytest.approx(17.95)
    assert words[1]['start'] == pytest.approx(18.25)
    assert [w['text'] for w in retain_owned(words, part)] == ['there']


def test_whitespace_only_token_starts_next_word():
    # Parakeet v3 ONNX emits ' ', '1', '0' for "at 10"; the digits must not be glued to "at".
    tokens = [{'text': ' starts', 'start': .1}, {'text': ' at', 'start': .4}, {'text': ' ', 'start': .6},
              {'text': '1', 'start': .62}, {'text': '0', 'start': .7}, {'text': ',', 'start': .8},
              {'text': ' and', 'start': 1.0}]
    words = token_words(tokens, input_start=0, input_end=18, starts_only=True)
    assert [w['text'] for w in words] == ['starts', 'at', '10,', 'and']
    assert words[2]['start'] == pytest.approx(.62)
    assert assemble(words, 18)[0]['text'] == 'starts at 10, and'


def test_empty_token_does_not_split_word_and_trailing_space_breaks_next_word():
    tokens = [
        {'text': ' hel', 'start': .1},
        {'text': '', 'start': .2},
        {'text': 'lo ', 'start': .3},
        {'text': 'world', 'start': .5},
    ]
    words = token_words(tokens, input_start=0, input_end=18, starts_only=True)
    assert [w['text'] for w in words] == ['hello', 'world']
    assert words[1]['start'] == pytest.approx(.5)


@pytest.mark.parametrize('tokens', [
    [{'text': ' hi', 'start': math.nan, 'duration': .1}],
    [{'text': ' hi', 'start': 20, 'duration': .1}],
    [{'text': ' hi', 'start': .5, 'duration': -.2}],
    [{'text': ' hi', 'start': .5, 'duration': 18.2}],
    [{'text': ' hi', 'start': .5, 'duration': math.inf}],
    [{'text': ' hi', 'start': .8, 'duration': .1}, {'text': ' there', 'start': .2, 'duration': .1}],
])
def test_invalid_token_times_fail(tokens):
    with pytest.raises(InvalidParakeetOutput):
        token_words(tokens, input_start=0, input_end=18)


@pytest.mark.parametrize('duration', [.08, .16, .24, .32])
def test_a_long_last_token_ends_with_its_window(duration):
    # The Metal engine counts a length in steps of 80 ms and does not limit it to the audio it was given.
    words = token_words([{'text': ' end', 'start': 18.24, 'duration': duration}], input_start=18, input_end=36.35)
    assert [(w['text'], w['start']) for w in words] == [('end', pytest.approx(36.24))]
    assert words[0]['end'] == pytest.approx(min(36.35, 36.24 + duration))


def test_multiword_seam_only_and_real_repetition():
    before = [{'start': 17.8, 'end': 17.9, 'text': 'hello'},
              {'start': 17.9, 'end': 18, 'text': 'world'}]
    duplicate = [{'start': 17.8, 'end': 17.9, 'text': 'Hello,'},
                 {'start': 17.9, 'end': 18, 'text': 'world!'},
                 {'start': 18.2, 'end': 18.4, 'text': 'again'}]
    assert [w['text'] for w in repair_seam(before, duplicate, 18)] == ['again']
    assert len(repair_seam([before[-1]], [duplicate[1]], 18)) == 1


def test_assemble_and_empty():
    assert assemble([], 10) == []
    assert assemble([{'start': 0, 'end': .2, 'text': 'Yes.'},
                     {'start': 1.5, 'end': 1.8, 'text': 'yes'}], 2) == [
                         {'start': 0, 'end': .2, 'text': 'Yes.'},
                         {'start': 1.5, 'end': 1.8, 'text': 'yes'}]
    with pytest.raises(InvalidParakeetOutput):
        assemble([{'start': 1.1, 'end': 1, 'text': 'bad'}], 2)
