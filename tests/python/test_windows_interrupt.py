"""Ctrl+C while the Windows recorder records, saves or discards. The first command wins, as on stdin."""

from __future__ import annotations

import json
import threading

import pytest
from windows_sound_system import SPEAKERS, SoundSystem, device_list, run_main, windows_mod

SAVED_ONCE = [("file", "saved"), ("answer", True), ("library", "terminate")]
DISCARDED = [("answer", True), ("library", "terminate")]


@pytest.fixture
def system():
    made = SoundSystem(device_list(SPEAKERS))
    yield made
    assert made.streams == [] and made.thrown_into_main_thread == []


def outcome(system):
    return [what for what in system.log if what in SAVED_ONCE or what[0] == "answer"]


def two_seconds(system, *lines):
    def commands():
        system.play(0.5, 0.5)
        system.run(2.0)
        yield from lines
    return commands


@pytest.mark.parametrize("presses", [1, 2])
def test_an_interrupt_while_saving_does_not_stop_a_second_time(tmp_path, monkeypatch, system, presses):
    """The tracks are closed by then. A second stop found none and left the desktop audio out."""
    includes_desktop = []

    def interrupted(manifest):
        includes_desktop.append(json.loads(manifest.read_text())["includeDesktop"])
        if len(includes_desktop) == 1:
            for _ in range(presses):
                system.interrupt()

    run_main(monkeypatch, system, tmp_path / "meeting.opus", two_seconds(system, "stop\n"), on_finalize=interrupted)
    assert includes_desktop == [True]
    assert outcome(system) == SAVED_ONCE


def test_an_interrupt_while_discarding_saves_nothing(tmp_path, monkeypatch, system):
    discard = windows_mod.mark_capture_discarded_and_cleanup

    def interrupted(manifest):
        system.interrupt()
        discard(manifest)

    monkeypatch.setattr(windows_mod, "mark_capture_discarded_and_cleanup", interrupted)
    run_main(monkeypatch, system, tmp_path / "meeting.opus", two_seconds(system, "cancel\n"))
    assert outcome(system) == DISCARDED


@pytest.mark.parametrize("presses", [1, 2])
@pytest.mark.parametrize("arguments, expected", [([], SAVED_ONCE), (["--hold-capture"], DISCARDED)],
                         ids=["recording", "countdown"])
def test_an_interrupt_ends_a_recording_like_a_stop_of_the_app(
        tmp_path, monkeypatch, system, presses, arguments, expected):
    """It is answered before the clean-up, which can crash. During the countdown nothing is kept."""
    played, pressed = threading.Event(), threading.Event()
    check = windows_mod.AudioRecorder.check_desktop_stream

    def in_the_main_loop(recorder):
        check(recorder)
        if played.is_set() and not pressed.is_set():
            pressed.set()
            for _ in range(presses):
                system.interrupt()

    def commands():
        yield from two_seconds(system)()
        played.set()
        assert pressed.wait(20)

    monkeypatch.setattr(windows_mod.AudioRecorder, "check_desktop_stream", in_the_main_loop)
    run_main(monkeypatch, system, tmp_path / "meeting.opus", commands, *arguments)
    assert outcome(system) == expected
