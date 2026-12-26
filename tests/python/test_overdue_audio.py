"""What a recorder says about a source whose audio does not arrive, and that it never says it wrongly."""

from __future__ import annotations

import random

import pytest

from levels_replay import MICROPHONES, held, replay, steady

DEVICES = list(MICROPHONES)
#: The page tells the user from this value on.
LOST_MS = 5000


def overdue(messages):
    return [message.get("micOverdueMs") for _moment, message in messages]


def longest_without_level(messages):
    """The longest time in seconds between two messages with a microphone level."""
    good = [moment for moment, message in messages if message["micOverdueMs"] == 0]
    return max(after - before for before, after in zip(good, good[1:]))


@pytest.mark.parametrize("device", DEVICES)
def test_fifteen_minutes_of_unevenly_arriving_audio_are_never_overdue_for_long(monkeypatch, device):
    chance = random.Random(3)
    def late(_due):
        return chance.uniform(0.0, 0.06)

    platform = MICROPHONES[device][0]
    messages = replay(monkeypatch, device, 900, mic=steady(device, 900, late), desktop=steady(platform, 900, late))
    assert len(messages) > 4000
    assert max(overdue(messages)) < 200
    assert longest_without_level(messages) < 0.6
    assert {message["desktop"] for _moment, message in messages[5:]} == {0.25}


@pytest.mark.parametrize("device", DEVICES)
def test_late_callbacks_whose_delay_fades_slowly_are_not_a_loss(monkeypatch, device):
    chance = random.Random(4)
    audio = steady(device, 120, late=lambda due: chance.uniform(0.03, 0.3) * max(0.0, 1 - due / 100))
    messages = replay(monkeypatch, device, 120, mic=audio, desktop=audio)
    assert max(overdue(messages)) < 500


@pytest.mark.parametrize("handed_over_after", [0.0, 0.5])
@pytest.mark.parametrize("seconds", [1, 3, 10, 40])
@pytest.mark.parametrize("device", DEVICES)
def test_a_recorder_that_stood_still_reports_no_loss(monkeypatch, device, seconds, handed_over_after):
    """Also when its loop looks again before the capture thread hands over what waited."""
    end = 10 + seconds
    audio = held(steady(device, end + 20), 10, end + handed_over_after)
    messages = replay(monkeypatch, device, end + 20, mic=audio, desktop=audio, holds=[(10, end)])
    assert max(overdue(messages)) < 200 + 1000 * handed_over_after


@pytest.mark.parametrize("device", DEVICES)
def test_a_night_of_sleep_is_not_a_loss(monkeypatch, device):
    audio = [moment for moment in steady(device, 8 * 3600 + 60) if not 20 <= moment < 8 * 3600 + 20.7]
    messages = replay(monkeypatch, device, 8 * 3600 + 60, mic=audio, holds=[(20, 8 * 3600 + 20)])
    assert max(overdue(messages)) < 1000


@pytest.mark.parametrize("gap", [2, 4, 6])
@pytest.mark.parametrize("device", DEVICES)
def test_audio_that_comes_in_bursts_counts_from_its_last_block_and_is_back_with_the_next(monkeypatch, device, gap):
    audio = steady(device, 60)
    for begin in range(5, 55, gap):
        audio = held(audio, begin, begin + gap)
    messages = replay(monkeypatch, device, 60, mic=audio)
    assert (max(overdue(messages)) >= LOST_MS) is (gap == 6 and device != "windows-8k")
    for (_moment, before), (moment, after) in zip(messages, messages[1:]):
        if after["micOverdueMs"] < before["micOverdueMs"]:
            assert after["micOverdueMs"] == 0
            assert moment - max(at for at in audio if at <= moment) < 0.22, "the first look after the burst"


@pytest.mark.parametrize("device", DEVICES)
def test_a_microphone_that_stops_is_overdue_until_it_returns(monkeypatch, device):
    _platform, rate, frames = MICROPHONES[device]
    audio = [moment for moment in steady(device, 60) if not 20 < moment < 40]
    messages = replay(monkeypatch, device, 60, mic=audio)
    last, back = max(m for m in audio if m <= 20), min(m for m in audio if m >= 40)
    for moment, message in messages:
        truly = 1000 * (moment - max((m for m in audio if m <= moment), default=0.0) - frames / rate)
        assert 0 <= message["micOverdueMs"] <= max(0.0, truly) + 1, "never more than the truth"
    first_lost = min(moment for moment, message in messages if message["micOverdueMs"] >= LOST_MS)
    assert 5.0 <= first_lost - last - frames / rate < 6.0
    assert all(message["micOverdueMs"] < 200 for moment, message in messages if moment > back)
    assert {message["mic"] for _moment, message in messages} == {0.5}, "the level keeps its meaning"


@pytest.mark.parametrize("device", DEVICES)
def test_a_microphone_that_never_starts_is_overdue(monkeypatch, device):
    assert overdue(replay(monkeypatch, device, 10, desktop=steady(device, 10)))[-1] >= LOST_MS


@pytest.mark.parametrize("device", ["windows", "macos", "linux"])
def test_nothing_is_overdue_before_the_end_of_the_countdown(monkeypatch, device):
    messages = replay(monkeypatch, device, 20, opens_at=10.0)
    during = [message for moment, message in messages if moment < 10]
    after = [message["micOverdueMs"] for moment, message in messages if moment >= 10]
    assert all("micOverdueMs" not in message and message["desktop"] == 0.25 for message in during)
    assert after[0] == 0 and after[-1] >= LOST_MS


@pytest.mark.parametrize("device", ["windows", "macos", "linux"])
def test_only_a_microphone_that_is_recorded_has_the_field_and_a_muted_one_keeps_it(monkeypatch, device):
    messages = replay(monkeypatch, device, 10, include_mic=False, desktop=steady(device, 10))
    assert messages and all(set(message) == {"type", "mic", "desktop"} for _moment, message in messages)
    muted = replay(monkeypatch, device, 10, muted=("mic",))
    assert muted[-1][1]["mic"] == 0.0 and muted[-1][1]["micOverdueMs"] >= LOST_MS


@pytest.mark.parametrize("device", ["windows", "macos", "linux"])
def test_desktop_audio_that_stops_arriving_has_no_level_and_is_not_reported(monkeypatch, device):
    """On Windows no callbacks come while nothing plays, and the last level would stay on the screen."""
    audio = steady(device, 30)
    messages = replay(monkeypatch, device, 30, mic=audio, desktop=[m for m in audio if not 10 < m < 20])
    assert all(message["desktop"] == 0.25 for moment, message in messages if moment < 10.4 or moment > 20.6)
    assert all(message["desktop"] == 0.0 for moment, message in messages if 11.5 < moment < 20)
    assert {key for _moment, message in messages for key in message} == {"type", "mic", "desktop", "micOverdueMs"}
