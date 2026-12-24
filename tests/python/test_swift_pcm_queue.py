"""The queue between the macOS helper's audio callback and its output, run by itself."""

import shutil
import subprocess
import sys
from itertools import groupby
from pathlib import Path

import pytest

SOURCE = Path(__file__).resolve().parents[2] / "swift/AudioCaptureHelper/Sources/PcmQueue.swift"
SECOND = 48000 * 8
LIMIT = 4 * 1024 * 1024
PIECE = SECOND // 10  # The helper queues silence in pieces of this size.

# Every byte of a buffer is its number, so the output shows which buffers came through.
DRIVER = f"""
import Foundation

var queue = PcmQueue(maxBytes: {LIMIT})
while let line = readLine() {{
    let parts = line.split(separator: " ")
    switch parts[0] {{
    case "audio":
        _ = queue.append(Data(repeating: UInt8(parts[1])!, count: Int(parts[2])!))
    case "silence":
        _ = queue.append(Data(count: Int(parts[1])!), isSilence: true)
    default:
        while let data = queue.next() {{ print(data.first!, data.count) }}
        print("empty", queue.isEmpty, queue.queuedBytes, queue.droppedChunks)
    }}
}}
"""


@pytest.fixture(scope="module")
def program(tmp_path_factory):
    if sys.platform != "darwin" or shutil.which("swiftc") is None:
        pytest.skip("needs macOS with a Swift compiler")
    folder = tmp_path_factory.mktemp("pcm-queue")
    (folder / "main.swift").write_text(DRIVER)
    subprocess.run(["swiftc", str(SOURCE), str(folder / "main.swift"), "-o", str(folder / "queue")],
                   check=True, capture_output=True, text=True)
    return folder / "queue"


def silence(seconds):
    return [f"silence {PIECE}"] * (seconds * 10)


def written(program, *commands):
    """What a writer that starts at the end reads: (content, bytes) in order, and the dropped chunks."""
    lines = subprocess.run([str(program)], input="\n".join([*commands, "read"]) + "\n", check=True,
                           capture_output=True, text=True).stdout.splitlines()
    chunks = [tuple(map(int, line.split())) for line in lines[:-1]]
    empty, is_empty, queued, dropped = lines[-1].split()
    assert (empty, is_empty, queued) == ("empty", "true", "0")
    return ([(content, sum(count for _content, count in group))
             for content, group in groupby(chunks, key=lambda chunk: chunk[0])], int(dropped))


def test_a_short_silence_stays_between_the_audio_around_it(program):
    chunks, dropped = written(program, "audio 1 7680", *silence(8), "audio 2 7680")
    assert (chunks, dropped) == ([(1, 7680), (0, 8 * SECOND), (2, 7680)], 0)


def test_a_long_silence_never_costs_the_audio_that_waits_in_front_of_it(program):
    # After a hold-up the system delivers what it kept, then comes the silence, then live audio.
    kept = [f"audio {number} 7680" for number in range(1, 63)]
    chunks, dropped = written(program, *kept, *silence(29), *["audio 99 7680"] * 50)
    assert chunks[:62] == [(number, 7680) for number in range(1, 63)]
    (content, left), live = chunks[62:]
    assert content == 0 and live == (99, 50 * 7680)
    # The limit still decides how much silence is left, as it did before.
    assert LIMIT - PIECE < 62 * 7680 + left + 50 * 7680 <= LIMIT
    assert dropped * PIECE == 29 * SECOND - left


def test_a_reader_that_takes_nothing_costs_the_oldest_audio_once_no_silence_is_left(program):
    chunks, dropped = written(program, "audio 1 7680", *silence(3),
                              *[f"audio {number} {SECOND}" for number in range(2, 22)])
    assert chunks == [(number, SECOND) for number in range(12, 22)]
    assert dropped == 30 + 11
