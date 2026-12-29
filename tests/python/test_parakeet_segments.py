import math

import pytest

from backend.transcription.parakeet_segments import (
    InvalidParakeetOutput, assemble, fill_silence, join_windows, loud_parts, read_silent_speech_again,
    repair_seam, silent_speech, token_words, windows,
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
    assert [w['text'] for w in join_windows([(list(windows(36))[0], []), (part, words)])] == ['hello', 'there']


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


def _heard(*parts):
    """Windows of 18 s with the words each one heard, written as 'word@seconds'."""
    plan = list(windows(18.0 * (len(parts) - 1) + 9))
    return [(window, [{'start': float(at), 'end': float(at) + .1, 'text': text}
                      for text, at in (item.rsplit('@', 1) for item in part.split())])
            for window, part in zip(plan, parts, strict=True)]


def _text(*parts):
    return ' '.join(word['text'] for word in join_windows(_heard(*parts)))


@pytest.mark.parametrize('left, right, text', [
    # The windows time one word a little differently: the cut at 18 s took it twice, or not at all.
    ('first@17.54 animals.@17.78', 'Animals@18.05 to@18.53', 'first animals. to'),
    ('we@17.6 agree@18.02 today@18.3', 'agree@17.98 today@18.4', 'we agree today'),
    # The end of the left window and the start of the right one are often misheard. The shared words tell where.
    ('as@17.43 well@17.59 as@17.75 shape.@17.83', 'as@17.8 well@17.96 as@18.12 shared@18.28 knowledge@18.68',
     'as well as shared knowledge'),
    ('enforcement@17.25 officers@17.57 read@17.97', 'investment@17.65 officers@18.05 were@18.61',
     'enforcement officers were'),
    # No shared word: what only one window heard stays, on either side of the border.
    ('between@16.4 states.@16.9', 'of@17.81 the@17.97 life@18.05', 'between states. of the life'),
    ('our@17.83 land.@18.07', 'The@18.6 kitchen@18.8', 'our land. The kitchen'),
    # The right window heard the shared word and nothing else.
    ('No.@17.41 I@17.73 do@17.81 not@17.97 think.@18.05', 'No.@17.65', 'No. I do not think.'),
    ('one@17', '', 'one'), ('', 'two@18.2', 'two'), ('', '', ''),
])
def test_two_windows_give_each_word_once(left, right, text):
    assert _text(left, right) == text


@pytest.mark.parametrize('left, right, text', [
    ('Yes,@17.5 yes,@17.9', 'yes,@18.1 that@18.5 is@18.7', 'Yes, yes, that is'),
    ('no@17.1 no@17.5 no@17.9', 'no@17.8 no@18.15 I@18.6', 'no no no I'),
    ('Yes.@17.3', 'Yes,@17.9 that@18.3', 'Yes. Yes, that'),
    ('yes@17.6', 'yes@18.4 yes@18.8', 'yes yes yes'),
])
def test_a_word_said_twice_at_a_border_stays_twice(left, right, text):
    assert _text(left, right) == text


def test_joined_words_stay_in_order_and_do_not_overlap():
    heard = _heard('so@17.6 we@18.1', 'we@17.95 go@18.0 on@18.05 now@18.4')
    heard[0][1][-1]['end'] = 18.35
    words = join_windows(heard)
    assert [w['text'] for w in words] == ['so', 'we', 'go', 'on', 'now']
    assert all(a['start'] <= b['start'] and a['end'] <= max(a['start'], b['start']) for a, b in zip(words[1:], words[2:]))
    assert assemble(words, 27)
    assert heard[1][1][1]['start'] == 18.0      # the words of the engine are not changed


def test_a_word_at_the_very_end_of_the_recording_stays():
    window = list(windows(18))
    assert join_windows([(window[0], [{'start': 18, 'end': 18, 'text': 'end'}])])[0]['text'] == 'end'


def _words(text):
    return [{'start': float(at), 'end': float(at) + .2, 'text': word}
            for word, at in (item.rsplit('@', 1) for item in text.split())]


@pytest.mark.parametrize('words, speech, silent', [
    ('', [(1, 5)], [(1, 5)]),                                   # nothing at all was read
    ('we@4 go@4.4', [(1, 5)], [(1, 4)]),                        # the start is missing
    ('we@1.1 go@4', [(1, 5)], [(1.1, 4)]),                      # the middle
    ('we@1.1 go@1.5', [(1, 5)], [(1.5, 5)]),                    # the end
    ('we@1.1 go@3 on@4.9', [(1, 5)], []),                       # a long word or a short pause
    ('we@1.1 go@8.2', [(1, 2), (8, 9)], []),                    # a pause without speech
])
def test_speech_without_a_word_for_two_seconds_is_found(words, speech, silent):
    assert silent_speech(_words(words), speech) == silent


@pytest.mark.parametrize('words, heard, start, end, text', [
    # From the start of the speech; a new word right before the next one is that word again.
    ('home@5', 'we@1.2 all@1.6 went@2 Home.@4.9', 1, 5, 'we all went home'),
    # The second reading begins with the last word before the gap: once, or read a little differently.
    ('so@1 we@1.5', 'we@1.7 all@2.1 went@2.5 home@2.9', 1.5, 5, 'so we all went home'),
    ('so@1 we@1.5', 'He@1.6 all@2.1 went@2.5 home@2.9', 1.5, 5, 'so we all went home'),
    # Real repetitions stay.
    ('no@1', 'no@1.1 no@1.6 no@2.1 never@2.6', 1, 5, 'no no no never'),
    # Fewer than three new words are no proof.
    ('home@5', 'we@1.2 went@2', 1, 5, None), ('home@5', '', 1, 5, None),
])
def test_only_the_gap_is_filled(words, heard, start, end, text):
    first = _words(words)
    filled = fill_silence(first, _words(heard), start, end)
    assert (filled and ' '.join(word['text'] for word in filled)) == text
    assert first == _words(words)       # the first reading is not changed
    if filled:
        assert all(a['start'] <= a['end'] <= b['start'] for a, b in zip(filled, filled[1:]))
        assert assemble(filled, 10)


@pytest.mark.parametrize('words, heard, start, end, text', [
    # The second reading heard another word where the last one stands. An earlier word like it is not the place to join.
    ('I@0.8 disagree@1.04', 'I@1.12 do@1.44 not@1.6 want@2.0 it@2.48', 1.04, 4, 'I disagree do not want it'),
    ('so@1 I@1.4 I@1.6 think@1.9', 'I@2.0 do@2.4 not@2.8 know@3.2', 1.9, 6, 'so I I think do not know'),
    # Two words at the same time, and one that stands there three times.
    ('we@1 all@1', 'we@1.1 went@1.5 home@1.9 today@2.3', 1, 5, 'we all went home today'),
    ('no@0.6 no@0.8 no@1', 'no@1.1 no@1.6 no@2.1 never@2.6', 1, 5, 'no no no no no never'),
    # The second reading begins on a whole sample, here a moment before the word.
    ('no@1.00002', 'no@1 we@1 can@1.3 not@1.6', 1.00002, 4, 'no we can not'),
    # A new word before the shared one is no copy of anything.
    ('no@1 home@6', 'well@1.35 no@1.5 I@1.9 never@2.3', 1, 6, 'no well no I never home'),
    # The sign for speech begins or ends inside a word, or a moment beside it: that word counts once too.
    ('yes@0.96', 'yes@1.01 we@1.49 will@1.99 go@2.49', .99, 4.02, 'yes we will go'),
    ('yes@0.96', 'Yeah@1.01 we@1.49 will@1.99 go@2.49', .99, 4.02, 'yes we will go'),
    ('home@4.1', 'we@1.2 all@1.6 went@2 home@3.95', 1, 4.02, 'we all went home'),
    # Further away it is another word, also when it is the same one again.
    ('no@0.5', 'no@0.96 no@1.4 never@1.9', .95, 4, 'no no no never'),
    ('home@4.5', 'we@1.2 went@2 home@3.95', 1, 4.02, 'we went home home'),
    # Only the words that are new count.
    ('I@0.8 disagree@1.04', 'I@1.12 do@1.44 not@1.6', 1.04, 4, None),
    ('yes@0.96', 'yes@1.01 we@1.49 will@1.99', .99, 4.02, None),
])
def test_every_word_of_the_first_reading_stays_and_the_one_beside_the_gap_counts_once(words, heard, start, end, text):
    first = _words(words)
    filled = fill_silence(first, _words(heard), start, end)
    assert (filled and ' '.join(word['text'] for word in filled)) == text
    if filled:
        rest = iter((word['text'], word['start']) for word in filled)
        assert all((word['text'], word['start']) in rest for word in first)     # the whole sequence, in its order
        assert all(a['start'] <= b['start'] for a, b in zip(filled, filled[1:]))


def test_two_first_words_with_one_start_both_end_before_the_words_that_are_added():
    first = [{**word, 'end': 4, 'estimated': True} for word in _words('Yes.@1 Sir.@1')]
    filled = fill_silence(first, _words('Sir.@1.08 we@2.36 will@2.76 go@3.24'), 1, 4)
    assert [word['text'] for word in filled] == ['Yes.', 'Sir.', 'we', 'will', 'go']
    assert [word['end'] for word in filled[:2]] == [2.36, 2.36]


def test_no_second_reading_ever_removes_or_moves_a_word():
    import random
    source = random.Random(7)
    filled = 0
    for _ in range(3000):
        def some(count, low, high):
            return [{'text': source.choice(['no', 'I', 'yes', 'go']), 'start': at, 'end': at + .2}
                    for at in sorted(source.uniform(low, high) for _ in range(count))]
        words, readings = some(source.randint(0, 6), 0, 8), []

        def read(_audio, start, end):
            readings.append(some(source.randint(0, 6), start, end))
            return readings[-1]

        result = read_silent_speech_again(read, [0] * 8, words, [(source.uniform(0, 3), source.uniform(5, 8))], 0.0)
        rest = iter((word['text'], word['start']) for word in result)
        assert all((word['text'], word['start']) in rest for word in words)
        assert len(result) == len(words) or len(result) >= len(words) + 3
        assert all(a['start'] <= b['start'] for a, b in zip(result, result[1:]))
        filled += len(result) > len(words)
    assert filled > 500


def test_silent_speech_is_read_twice_at_most_and_a_bad_second_reading_changes_nothing():
    calls = []

    def read(audio, start, end):
        calls.append((len(audio), start, end))
        if len(calls) == 1:
            raise InvalidParakeetOutput('bad')
        return []

    words = _words('we@19 go@19.4')
    assert read_silent_speech_again(read, [0] * 16000 * 10, words, [(18.5, 24.0)], 18.0) == words
    assert calls == [(73600, 19.4, 24.0), (65600, 19.9, 24.0)]
    calls.clear()
    assert read_silent_speech_again(read, [0] * 16000 * 10, words, [(18.5, 20.0)], 18.0) == words
    assert calls == []


def test_loud_parts_are_above_the_quiet_level_and_steady_sound_is_not_loud():
    import numpy as np
    time = np.arange(16000 * 6) / 16000
    hum = .01 * np.sin(2 * np.pi * 120 * time).astype(np.float32)
    voice = hum.copy()
    voice[16000 * 1:16000 * 3] *= 20
    voice[int(16000 * 3.3):16000 * 4] *= 20         # a short pause does not divide it
    assert loud_parts(hum) == [] and loud_parts(hum[:100]) == [] and loud_parts(hum * 0) == []
    assert loud_parts(hum[:16000 * 4] * 1e-3) == []
    [(start, end)] = loud_parts(voice)
    assert start == pytest.approx(1, abs=.04) and end == pytest.approx(4, abs=.04)
