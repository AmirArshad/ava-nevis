"""Quiet speech is raised, everything else stays as it was recorded."""
import errno
import subprocess
import sys
import wave

import numpy as np
import pytest

from backend.transcription import evened_sound
from backend.transcription.evened_sound import AROUND_SAMPLES, FRAME, MOST, RATE, TARGET, PartlyEvenedError, even_out_wav, evened


def tone(seconds, level):
    return np.round(32767 * level * np.sin(np.arange(int(seconds * RATE)) * .2)).astype(np.int16)


def speech(seconds, level):
    """Syllables: a tone for a quarter of a second, nearly gone for the next."""
    sound = tone(seconds, level).astype(float)
    sound[np.arange(len(sound)) // (RATE // 4) % 2 == 1] *= .01
    return np.round(sound).astype(np.int16)


def whole(sound, start=0, end=None):
    return evened(lambda first, last: sound[first:last], len(sound), start, len(sound) if end is None else end)


def peak(sound):
    return int(np.abs(sound.astype(int)).max())


MIXED = np.concatenate([speech(9.3, .4), speech(7.7, .01), np.zeros(30_000, np.int16), speech(20, .03), tone(8, .2),
                        speech(3.01, .05)])


def test_quiet_speech_beside_loud_speech_is_raised():
    sound = np.concatenate([speech(10, .5), speech(10, .02), speech(10, .5)])
    out = whole(sound)
    assert (len(out), out.dtype) == (len(sound), np.int16)
    assert peak(sound[13 * RATE:17 * RATE]) < .03 * 32768 and peak(out[13 * RATE:17 * RATE]) > .2 * 32768
    assert peak(out) <= TARGET * 32768 + 1


def test_steady_sound_stays_as_it_is_also_with_a_click_or_a_gap():
    hum = tone(30, .01)
    click, gap = hum.copy(), hum.copy()
    click[15 * RATE] = 32767
    gap[15 * RATE:15 * RATE + RATE * 3 // 4] = 0
    for sound in (hum, click, gap):
        assert np.array_equal(whole(sound), sound)


def test_loud_background_beside_loud_speech_is_hardly_raised():
    # A fan at a fiftieth of full scale, with loud speech before and after it.
    fan = tone(30, .02)
    sound = fan.copy()
    sound[:10 * RATE] = speech(10, .5) // 2 + fan[:10 * RATE]
    sound[20 * RATE:] = speech(10, .5) // 2 + fan[20 * RATE:]
    assert peak(whole(sound)[10 * RATE:20 * RATE]) <= evened_sound.BACKGROUND * 32768 + 1


@pytest.mark.parametrize('sound', [np.zeros(0, np.int16), np.zeros(20 * RATE, np.int16), np.array([9000], np.int16),
                                   speech(.9, .02), speech(1, .02)])
def test_silence_and_very_short_recordings_stay_as_they_are(sound):
    assert np.array_equal(whole(sound), sound)


def test_quiet_speech_between_digital_silence_is_raised_from_its_first_sample():
    silence = np.zeros(3 * RATE, np.int16)
    out = whole(np.concatenate([silence, tone(.25, .01), silence[:RATE // 4], speech(3, .01), silence]))
    assert np.array_equal(out[:len(silence)], silence)
    assert peak(out[len(silence):len(silence) + FRAME]) == pytest.approx(MOST * .01 * 32767, rel=.01)


def test_nothing_is_clipped_and_loud_sound_is_not_lowered():
    # Full scale and quiet change at every place in a frame.
    sound = np.concatenate([speech(.31 + i * .017, .03 if i % 2 else 1) for i in range(60)] + [np.array([-32768, 32767], np.int16)])
    before, after = np.abs(sound.astype(int)), np.abs(whole(sound).astype(int))
    assert (after >= before).all() and (after <= np.maximum(before, TARGET * 32768 + 1)).all()


def test_any_window_is_a_part_of_the_whole_and_needs_only_the_sound_around_it():
    expected = whole(MIXED)
    assert not np.array_equal(expected, MIXED)
    asked = []

    def read(first, last):
        assert 0 <= first <= last <= len(MIXED)
        asked.append(last - first)
        return MIXED[first:last]

    rng = np.random.default_rng(1)
    for start, end in [(0, 1), (len(MIXED) - 1, len(MIXED)), (5, 5), *np.sort(rng.integers(0, len(MIXED), (200, 2))).tolist()]:
        assert np.array_equal(evened(read, len(MIXED), start, end), expected[start:end]), (start, end)
        assert sum(asked) <= end - start + 2 * AROUND_SAMPLES
        asked.clear()


def test_a_piece_with_enough_sound_around_it_gives_what_the_whole_gives():
    # Qwen3-ASR and a recording that does not fit on the disk hand over a decoded piece, not the recording.
    expected = whole(MIXED)
    for start in (AROUND_SAMPLES + 7, 20 * RATE + 1):
        end = start + 9 * RATE + 3
        first = (start - AROUND_SAMPLES) // FRAME * FRAME
        piece = MIXED[first:end + AROUND_SAMPLES]
        assert np.array_equal(whole(piece, start - first, end - first), expected[start:end])


def write_wav(path, sound):
    with wave.open(str(path), 'wb') as out:
        out.setparams((1, 2, RATE, 0, 'NONE', ''))
        out.writeframes(sound.astype('<i2').tobytes())


def read_wav(path):
    with wave.open(str(path)) as source:
        return np.frombuffer(source.readframes(source.getnframes()), '<i2')


@pytest.mark.parametrize('block', [FRAME + 1, RATE, 1000 * RATE])
def test_a_file_is_evened_out_block_by_block(tmp_path, monkeypatch, block):
    monkeypatch.setattr(evened_sound, 'BLOCK', block)
    path = tmp_path / 'sound.wav'
    write_wav(path, MIXED)
    even_out_wav(path)
    assert np.array_equal(read_wav(path), whole(MIXED))
    assert list(tmp_path.iterdir()) == [path]


@pytest.mark.parametrize('block', [FRAME, 5 * RATE])
def test_every_length_gives_the_same_samples_as_the_whole_at_once(tmp_path, monkeypatch, block):
    monkeypatch.setattr(evened_sound, 'BLOCK', block)
    path = tmp_path / 'sound.wav'
    borders = [0, FRAME, evened_sound.LASTS * FRAME, AROUND_SAMPLES, block, block + AROUND_SAMPLES, 2 * block, 2 * block + AROUND_SAMPLES]
    for length in sorted({max(0, border + more) for border in borders for more in (-1, 0, 1)}):
        sound = MIXED[8 * RATE:][:length]
        assert len(sound) == length
        write_wav(path, sound)
        # FFmpeg writes a list of its own before the samples, and it stays.
        data = path.read_bytes()
        header = data[:4] + (len(data) + 4).to_bytes(4, 'little') + data[8:36] + b'LIST\x04\0\0\0abcd'
        path.write_bytes(header + data[36:])
        even_out_wav(path)
        assert np.array_equal(read_wav(path), whole(sound)), length
        assert path.read_bytes()[:48] == header


def test_a_long_recording_needs_no_second_file(tmp_path, monkeypatch):
    monkeypatch.setattr(evened_sound, 'BLOCK', 10 * RATE)
    path = tmp_path / 'sound.wav'
    write_wav(path, MIXED)
    size = path.stat().st_size
    seen = []
    even_out_wav(path, lambda: seen.append([(item.name, item.stat().st_size) for item in tmp_path.iterdir()]))
    assert len(seen) > 3 and all(files == [('sound.wav', size)] for files in seen)


def test_a_failure_before_the_first_write_leaves_the_file_as_it_was(tmp_path, monkeypatch):
    path = tmp_path / 'sound.wav'
    write_wav(path, MIXED)
    before = path.read_bytes()
    path.write_bytes(before[:-2])
    with pytest.raises(ValueError):
        even_out_wav(path)
    assert path.read_bytes() == before[:-2]
    path.write_bytes(before)
    monkeypatch.setattr(evened_sound, 'evened', lambda *_: 1 / 0)
    with pytest.raises(ZeroDivisionError):
        even_out_wav(path)
    assert path.read_bytes() == before and list(tmp_path.iterdir()) == [path]


@pytest.mark.parametrize('good', [0, 2])
def test_a_disk_that_is_full_in_the_middle_is_no_failure_that_may_be_passed_over(tmp_path, monkeypatch, good):
    monkeypatch.setattr(evened_sound, 'BLOCK', 10 * RATE)
    path = tmp_path / 'sound.wav'
    write_wav(path, MIXED)
    written = []

    class FullDisk:
        def __init__(self, *args):
            self.file = open(*args)

        def __getattr__(self, name):
            return getattr(self.file, name)

        def __enter__(self):
            return self

        def __exit__(self, *_):
            self.file.close()

        def write(self, data):
            if len(written) == good:
                raise OSError(errno.ENOSPC, 'No space left on device')
            written.append(self.file.write(data))

    monkeypatch.setattr(evened_sound, 'open', FullDisk, raising=False)
    with pytest.raises(PartlyEvenedError, match='No space left on device'):
        even_out_wav(path)


def test_a_cancel_ends_it_as_a_cancel(tmp_path, monkeypatch):
    monkeypatch.setattr(evened_sound, 'BLOCK', 10 * RATE)
    path = tmp_path / 'sound.wav'
    write_wav(path, MIXED)

    class Cancelled(Exception):
        pass

    calls = []

    def cancel_check():
        calls.append(1)
        if len(calls) == 2:
            raise Cancelled

    with pytest.raises(Cancelled):
        even_out_wav(path, cancel_check)


def test_it_needs_numpy_only():
    code = 'import sys, backend.transcription.evened_sound; print("onnxruntime" in sys.modules)'
    done = subprocess.run([sys.executable, '-c', code], capture_output=True, text=True, check=True,
                          cwd=evened_sound.__file__.rsplit('backend', 1)[0])
    assert done.stdout.strip() == 'False'
