"""Bounded Parakeet windows and strict source-relative word assembly."""
from __future__ import annotations

import math
import re
from dataclasses import dataclass

from common.word_key import word_key

SAMPLE_RATE = 16000
OWNERSHIP_SECONDS = 18.0
CONTEXT_SECONDS = 0.35
BOUNDARY_POLICY = 'parakeet-boundaries-v1'
# Measured with Parakeet v3 (int8) at 18 s borders in five languages: how much later the right
# window times a word than the left one, and how far apart a word of only one window stands.
SEAM_REACH_SECONDS = 1.0
SHARED_EARLIEST, SHARED_USUAL, SHARED_LATEST = -.2, .1, .5
HEARD_ALONE_SECONDS = .5
# Speech without a word for this long was left out by the engine, not paused or drawn out.
SILENT_SPEECH_SECONDS = 2.0
# Fewer new words than this are more often a wrong copy of a neighbour than lost speech.
FEWEST_FOUND_WORDS = 3
FOUND_WORD_GUARD_SECONDS = .3
# The same speech in another piece of audio is mostly read: from where the words stop, or from a little later.
READ_AGAIN_OFFSETS_SECONDS = (0.0, .5)
# Sound this far above the quiet level of its window may be speech, for an engine without voice detection.
LOUD_FRAME_SAMPLES = 480
LOUD_ABOVE_QUIET_DB = 12.0
LOUD_AT_LEAST_DB = -60.0
LOUD_LONGEST_PAUSE_SECONDS = .5
SENTENCE_END_RE = re.compile(r'[.!?]$')


class InvalidParakeetOutput(ValueError):
    code = 'PARAKEET_INVALID_OUTPUT'


@dataclass(frozen=True)
class Window:
    ownership_start: float
    ownership_end: float
    input_start: float
    input_end: float
    final: bool


def windows(duration: float):
    if not math.isfinite(duration) or duration < 0:
        raise InvalidParakeetOutput('Invalid source duration.')
    count = math.ceil(duration / OWNERSHIP_SECONDS)
    for index in range(count):
        start = index * OWNERSHIP_SECONDS
        end = min(duration, start + OWNERSHIP_SECONDS)
        yield Window(start, end, max(0.0, start - CONTEXT_SECONDS),
                     min(duration, end + CONTEXT_SECONDS), index == count - 1)


def _time(value: object, low: float, high: float) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise InvalidParakeetOutput('Invalid token timestamp.') from exc
    if not math.isfinite(number) or number < low - .08 or number > high + .08:
        raise InvalidParakeetOutput('Token timestamp exceeds its audio bounds.')
    return min(high, max(low, number))


def token_words(tokens: list[dict], *, input_start: float, input_end: float,
                segment_start: float = 0.0, segment_end: float | None = None,
                starts_only: bool = False) -> list[dict]:
    """Normalize aligned tokens, applying the outer/VAD offsets exactly once."""
    if not isinstance(tokens, list):
        raise InvalidParakeetOutput('Token array is missing.')
    local_end = input_end - input_start
    vad_end = local_end if segment_end is None else segment_end
    if not 0 <= segment_start <= vad_end <= local_end + .08:
        raise InvalidParakeetOutput('Invalid VAD interval.')
    words = []
    current = None
    previous = -math.inf
    # A whitespace-only token (e.g. the bare word-boundary piece emitted before
    # digits) starts the next word even though that piece has no leading space.
    boundary_pending = False
    for token in tokens:
        if not isinstance(token, dict) or not isinstance(token.get('text'), str):
            raise InvalidParakeetOutput('Invalid aligned token.')
        piece = token['text']
        local_start = _time(token.get('start'), 0, vad_end - segment_start)
        if local_start < previous - 1e-5:
            raise InvalidParakeetOutput('Token timestamps are reversed.')
        previous = local_start
        absolute_start = _time(input_start + segment_start + local_start, input_start, input_end)
        if starts_only:
            absolute_end = absolute_start
        else:
            duration = _time(token.get('duration'), 0, vad_end - segment_start)
            # A last token in the middle of speech can be longer than what is left of its window.
            absolute_end = min(input_end, absolute_start + duration)
        if not piece.strip():
            if piece:
                boundary_pending = True
            continue
        trailing_space = piece[-1:].isspace()
        if current is None or boundary_pending or piece[:1].isspace():
            current = {'start': absolute_start, 'end': absolute_end,
                       'text': piece.strip(), 'estimated': starts_only}
            words.append(current)
            boundary_pending = trailing_space
        else:
            current['text'] += piece.rstrip()
            current['end'] = absolute_end
            boundary_pending = trailing_space
    if starts_only:
        end = _time(input_start + vad_end, input_start, input_end)
        for index, word in enumerate(words):
            following = next((item['start'] for item in words[index + 1:]
                              if item['start'] > word['start']), end)
            word['end'] = max(word['start'], min(end, following))
    return words


def _key(word: dict) -> str:
    return word_key(word['text'])


def repair_seam(previous: list[dict], following: list[dict], seam: float) -> list[dict]:
    left = [w for w in previous[-8:] if abs(w['start'] - seam) <= .75]
    right = [w for w in following[:8] if abs(w['start'] - seam) <= .75]
    longest = 0
    for length in range(2, min(len(left), len(right)) + 1):
        if all(_key(a) and _key(a) == _key(b)
               and abs(a['start'] - b['start']) <= .5
               and a.get('speaker') == b.get('speaker')
               for a, b in zip(left[-length:], right[:length])):
            longest = length
    return following[longest:]


def _shared_row(left: list[dict], right: list[dict], seam: float) -> tuple[int, int, int] | None:
    """Find the longest row of words that both windows heard around their border: (left index, right index, length)."""
    near_left = [i for i, word in enumerate(left) if abs(word['start'] - seam) <= SEAM_REACH_SECONDS]
    near_right = [j for j, word in enumerate(right) if abs(word['start'] - seam) <= SEAM_REACH_SECONDS]
    best = None
    best_rank = (0, 0.0)
    for i in near_left:
        for j in near_right:
            shifts = []
            for a, b in zip(left[i:near_left[-1] + 1], right[j:near_right[-1] + 1]):
                shift = b['start'] - a['start']
                if not _key(a) or _key(a) != _key(b) or not SHARED_EARLIEST <= shift <= SHARED_LATEST:
                    break
                shifts.append(abs(shift - SHARED_USUAL))
            # Of rows of one length the most usual time difference wins, so a real "yes, yes" stays two words.
            rank = (len(shifts), -sum(shifts) / len(shifts)) if shifts else (0, 0.0)
            if rank > best_rank:
                best, best_rank = (i, j, len(shifts)), rank
    return best


def join_shared(left: list[dict], right: list[dict], seam: float) -> tuple[list[dict], list[dict]] | None:
    """Join two windows at a word that both heard, or return None when there is none.

    The engine hears too little around a border: it times the last words of a window too
    early and the first ones of the next too late, and garbles words that are cut off. So
    the time alone gives a word to both windows, or to none.
    """
    row = _shared_row(left, right, seam)
    if row is None:
        return None
    i, j, length = row
    step = min(range(length), key=lambda n: abs((left[i + n]['start'] + right[j + n]['start']) / 2 - seam))
    kept, following = left[:i + step + 1], right[j + step + 1:]
    if not following:
        return left, []
    last = kept[-1]
    # The two clocks differ: the words stay in order, and the kept copy ends where the next word begins.
    following = [{**word, 'start': max(word['start'], last['start']), 'end': max(word['end'], last['start'])}
                 for word in following]
    kept[-1] = {**last, 'end': max(last['start'], min(last['end'], following[0]['start']))}
    return kept, following


def _join_at_border(left: list[dict], right: list[dict], seam: float) -> tuple[list[dict], list[dict]]:
    """No shared word: each window keeps its side, and a word that only one of them heard stays."""
    end = sum(word['start'] < seam for word in left)
    first = start = sum(word['start'] < seam for word in right)
    while start and (not left or right[start - 1]['start'] - left[-1]['start'] >= HEARD_ALONE_SECONDS):
        start -= 1
    if start == first:
        while end < len(left) and (start == len(right)
                                   or right[0]['start'] - left[end]['start'] >= HEARD_ALONE_SECONDS):
            end += 1
    return left[:end], repair_seam(left[:end], right[start:], seam)


def join_windows(heard: list[tuple[Window, list[dict]]]) -> list[dict]:
    """Join what the engine heard in consecutive windows into one list of words."""
    result: list[dict] = []
    left: list[dict] = []
    for index, (window, words) in enumerate(heard):
        if index:
            seam = window.ownership_start
            left, words = join_shared(left, words, seam) or _join_at_border(left, words, seam)
            result.extend(left)
        left = words
    return result + left


def token_scores(values, count: int, lowest: float, highest: float) -> list[float]:
    """Return how sure the model is of each of `count` tokens.

    The words never depend on this: with a missing or an impossible value the model counts as not sure of any token.
    """
    try:
        scores = [float(value) for value in values]
    except (TypeError, ValueError, OverflowError):
        scores = []
    if len(scores) == count and all(lowest <= score <= highest for score in scores):
        return scores
    return [-math.inf] * count


def loud_parts(audio) -> list[tuple[float, float]]:
    """Return the parts, in seconds, of audio from -1 to 1 that are clearly louder than its quiet level."""
    import numpy as np
    count = len(audio) // LOUD_FRAME_SAMPLES
    if not count:
        return []
    frames = audio[:count * LOUD_FRAME_SAMPLES].reshape(count, LOUD_FRAME_SAMPLES)
    level = 10 * np.log10(np.square(frames).mean(axis=1) + 1e-12)
    loud = level > max(np.percentile(level, 10) + LOUD_ABOVE_QUIET_DB, LOUD_AT_LEAST_DB)
    parts: list[tuple[float, float]] = []
    for index in np.flatnonzero(loud).tolist():
        start = index * LOUD_FRAME_SAMPLES / SAMPLE_RATE
        end = (index + 1) * LOUD_FRAME_SAMPLES / SAMPLE_RATE
        if parts and start - parts[-1][1] < LOUD_LONGEST_PAUSE_SECONDS:
            parts[-1] = (parts[-1][0], end)
        else:
            parts.append((start, end))
    return parts


def silent_speech(words: list[dict], speech: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """Return the parts of the detected speech in which no word starts for a long time."""
    found = []
    for begin, end in speech:
        marks = [begin, *(word['start'] for word in words if begin <= word['start'] <= end), end]
        found.extend((a, b) for a, b in zip(marks, marks[1:]) if b - a >= SILENT_SPEECH_SECONDS)
    return found


def _without_first_copy(heard: list[dict], word: dict) -> list[dict]:
    """Leave out what a second reading heard in place of `word`, where it begins with that word or close after it."""
    count = sum(new['start'] < word['start'] + FOUND_WORD_GUARD_SECONDS for new in heard)
    # The same word may be timed later, but only when nothing else was heard before it.
    copies = [index for index, new in enumerate(heard[:count + 1])
              if _key(word) and _key(new) == _key(word) and new['start'] - word['start'] <= SHARED_LATEST]
    if copies:
        # Of several copies the one with the usual time difference: the others were said again.
        count = 1 + min(copies, key=lambda index: abs(heard[index]['start'] - word['start'] - SHARED_USUAL))
    return heard[count:]


def fill_silence(words: list[dict], heard: list[dict], start: float, end: float) -> list[dict] | None:
    """Put what a second reading heard between `start` and `end` into `words`, or return None when that is too little.

    Every one of `words` stays. The speech may begin or end inside a word, so its neighbours are looked for by
    their own times.
    """
    before = [word for word in words if word['start'] <= start]
    after = words[len(before):]
    if after and after[0]['start'] <= end + FOUND_WORD_GUARD_SECONDS:
        heard = [word for word in heard if word['start'] < after[0]['start'] - FOUND_WORD_GUARD_SECONDS]
    if before and before[-1]['start'] >= start - FOUND_WORD_GUARD_SECONDS:
        heard = _without_first_copy(heard, before[-1])
    if len(heard) < FEWEST_FOUND_WORDS:
        return None
    if before:      # the piece begins on a whole sample, which can be a moment before the word
        heard = [{**word, 'start': max(word['start'], before[-1]['start'])} for word in heard]
    for part, following in ((before, heard), (heard, after)):
        if part and following:
            # Words with one start share an estimated end, so more than the last one can reach too far.
            for index in range(len(part) - 1, -1, -1):
                word = part[index]
                if word['start'] < part[-1]['start']:
                    break
                part[index] = {**word, 'end': max(word['start'], min(word['end'], following[0]['start']))}
    return before + heard + after


def read_silent_speech_again(read, audio, words: list[dict], speech: list[tuple[float, float]],
                             input_start: float) -> list[dict]:
    """The model sometimes returns nothing for clear speech: read those parts again, alone, and fill the gaps.

    `read(audio, start, end)` returns the words of a piece of audio, or none when the model is not sure of them:
    a short piece is sometimes misread as another language, or as words nobody said.
    """
    for start, end in silent_speech(words, speech):
        last = round((end - input_start) * SAMPLE_RATE)
        for offset in READ_AGAIN_OFFSETS_SECONDS:
            first = round((start + offset - input_start) * SAMPLE_RATE)
            piece = audio[first:last]
            piece_start = input_start + first / SAMPLE_RATE
            try:
                heard = read(piece, piece_start, piece_start + len(piece) / SAMPLE_RATE)
            except InvalidParakeetOutput:       # the first reading stays
                continue
            filled = fill_silence(words, heard, start, end)
            if filled is not None:
                words = filled
                break
    return words


def assemble(words: list[dict], duration: float, sentence_end: re.Pattern[str] = SENTENCE_END_RE) -> list[dict]:
    """Join words into segments. A word with `join` has no space before it."""
    result = []
    current = None
    previous = -math.inf
    for word in words:
        start = _time(word.get('start'), 0, duration)
        end = _time(word.get('end'), start, duration)
        if start < previous - 1e-5:
            raise InvalidParakeetOutput('Words are out of order.')
        previous = start
        text = word.get('text')
        if not isinstance(text, str) or not text.strip():
            raise InvalidParakeetOutput('Empty aligned word.')
        speaker = word.get('speaker')
        if current and (current.get('speaker') != speaker
                        or start - current['end'] >= 1
                        or end - current['start'] > 20):
            result.append(current)
            current = None
        if current is None:
            current = {'start': start, 'end': end, 'text': text.strip()}
            if speaker:
                current['speaker'] = speaker
        else:
            current['end'] = max(current['end'], end)
            current['text'] += ('' if word.get('join') else ' ') + text.strip()
        if sentence_end.search(text.strip()):
            result.append(current)
            current = None
    if current:
        result.append(current)
    return result


def build_caption_words(
    words: list[dict],
    *,
    speaker_names: dict[str, str] | None = None,
) -> list[dict]:
    """Return normalized word-level entries for caption cue assembly."""
    normalized: list[dict] = []
    for word in words:
        if not isinstance(word, dict):
            continue
        text = str(word.get('text') or '').strip()
        if not text:
            continue
        entry: dict = {
            'start': float(word['start']),
            'end': float(word['end']),
            'text': text,
        }
        if word.get('join'):
            entry['joinNoSpace'] = True
        raw_speaker = word.get('speaker')
        if raw_speaker:
            mapped = speaker_names.get(str(raw_speaker), str(raw_speaker)) if speaker_names else str(raw_speaker)
            if mapped:
                entry['speaker'] = mapped
        normalized.append(entry)
    return normalized
