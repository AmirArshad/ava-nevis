"""How the macOS helper ends: its real stop and its real writer in a program without audio hardware."""

import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

SOURCES = Path(__file__).resolve().parents[2] / "swift/AudioCaptureHelper/Sources"
CHUNK, COUNT = 7680, 500  # 3.8 MB: nearly the limit of the queue, and far more than a pipe holds.
RATE = 48000
APP_WAITS = 5  # Seconds until swift_audio_capture.py sends SIGTERM.

# Every byte of a chunk is its number, so the output shows which chunks came through.
DRIVER = f"""
import Foundation

let writer = PcmWriter(bytesPerFrame: 8)
let pause = CommandLine.arguments.compactMap({{ Int($0) }}).first ?? 0
writer.start()
for number in 0..<{COUNT} {{
    if number == {COUNT // 2} {{ writer.appendSilence(frames: pause * {RATE}) }}
    _ = writer.append(Data(repeating: UInt8(number % 251), count: {CHUNK}))
}}
let hangs = CommandLine.arguments.contains("hang")
let helperStop = HelperStop {{
    while hangs {{ Thread.sleep(forTimeInterval: 1) }}
    let isWritten = writer.finish(timeout: 2.0)
    let totals = writer.totals
    FileHandle.standardError.write("\\(isWritten) \\(totals.writtenBytes) \\(totals.droppedChunks)\\n".data(using: .utf8)!)
}}
helperStop.listenToSignals()
helperStop.listenToStdin()
FileHandle.standardError.write("ready\\n".data(using: .utf8)!)
dispatchMain()
"""


@pytest.fixture(scope="module")
def program(tmp_path_factory):
    if sys.platform != "darwin" or shutil.which("swiftc") is None:
        pytest.skip("needs macOS with a Swift compiler")
    folder = tmp_path_factory.mktemp("helper-stop")
    (folder / "main.swift").write_text(DRIVER)
    sources = [str(SOURCES / name) for name in ("PcmQueue.swift", "PcmWriter.swift", "HelperStop.swift")]
    subprocess.run(["swiftc", *sources, str(folder / "main.swift"), "-o", str(folder / "helper")],
                   check=True, capture_output=True, text=True)
    return folder / "helper"


@pytest.fixture
def start(program):
    started = []

    def run(*arguments):
        helper = subprocess.Popen([str(program), *arguments], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, bufsize=0)
        started.append(helper)
        assert helper.stderr.readline() == b"ready\n"
        return helper

    yield run
    for helper in started:
        helper.kill()
        helper.communicate()


def ask_on_stdin(helper):
    helper.stdin.write(b"stop\n")


def end_stdin(helper):
    helper.stdin.close()


def terminate(helper):
    helper.send_signal(signal.SIGTERM)


def interrupt(helper):
    helper.send_signal(signal.SIGINT)


@pytest.mark.parametrize("requests", [
    [ask_on_stdin, terminate], [terminate, ask_on_stdin], [end_stdin, interrupt, terminate], [terminate, terminate],
], ids=lambda requests: " ".join(request.__name__ for request in requests))
def test_a_second_request_to_stop_does_not_cut_off_the_audio_that_is_still_written(start, requests):
    helper = start()
    for request in requests:
        request(helper)
        time.sleep(0.2)  # The queue is full and nobody reads yet, so the first stop is still busy.
    audio = helper.stdout.read()
    assert len(audio) == CHUNK * COUNT
    assert audio[::CHUNK] == numbers(0, COUNT)
    assert helper.wait(10) == 0
    assert helper.stderr.read() == f"true {CHUNK * COUNT} 0\n".encode()


def numbers(first, last):
    return bytes(number % 251 for number in range(first, last))


def test_a_stop_writes_the_silence_too_when_the_reader_takes_it(start):
    helper = start("10")
    ask_on_stdin(helper)
    audio = helper.stdout.read()
    silence = 10 * RATE * 8
    half = CHUNK * (COUNT // 2)
    assert len(audio) == CHUNK * COUNT + silence
    assert audio[:half:CHUNK] == numbers(0, COUNT // 2)
    assert audio[half:half + silence].count(0) == silence
    assert audio[half + silence::CHUNK] == numbers(COUNT // 2, COUNT)
    assert helper.wait(10) == 0


def test_a_long_silence_at_the_stop_does_not_cost_the_sound_behind_it(start):
    helper = start("180")
    ask_on_stdin(helper)
    time.sleep(1.3)  # Longer than the half of the stop in which the silence is still written.
    audio = helper.stdout.read()
    assert len(audio) == CHUNK * COUNT
    assert audio[::CHUNK] == numbers(0, COUNT)
    assert helper.wait(10) == 0
    assert helper.stderr.read() == f"true {CHUNK * COUNT} {180 * 10}\n".encode()


@pytest.mark.parametrize("arguments, code", [([], 0), (["hang"], 1)], ids=["nobody reads", "the system hangs"])
def test_a_stop_that_is_held_up_ends_before_the_app_loses_patience(start, arguments, code):
    helper = start(*arguments)
    began = time.monotonic()
    ask_on_stdin(helper)
    time.sleep(0.2)
    terminate(helper)
    assert helper.wait(30) == code
    assert time.monotonic() - began < APP_WAITS
