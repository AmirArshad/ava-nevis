"""The queue between the macOS helper's audio callback and its output, run by itself."""

import shutil
import subprocess
import sys
from pathlib import Path

import pytest

SOURCE = Path(__file__).resolve().parents[2] / "swift/AudioCaptureHelper/Sources/PcmQueue.swift"
SECOND = 48000 * 8
LIMIT = 4 * 1024 * 1024
PIECE = SECOND // 10

# Every byte of a buffer is its number, so the output shows which buffers came through.
DRIVER = f"""
import Foundation

var queue = PcmQueue(maxSoundBytes: {LIMIT}, silencePieceBytes: {PIECE})
while let line = readLine() {{
    let parts = line.split(separator: " ")
    switch parts[0] {{
    case "audio":
        for _ in 0..<(parts.count > 3 ? Int(parts[3])! : 1) {{
            _ = queue.append(Data(repeating: UInt8(parts[1])!, count: Int(parts[2])!))
        }}
    case "silence":
        queue.appendSilence(bytes: Int(parts[1])!)
    case "drop-silence":
        queue.dropSilence()
    case "take":
        for _ in 0..<Int(parts[1])! {{ _ = queue.next() }}
    default:
        print("queued", queue.queuedBytes)
        var content: UInt8 = 0
        var bytes = 0
        while let data = queue.next() {{
            if data.count > {LIMIT} || data.first! == 0 && data.count > {PIECE} {{ print("too large", data.count) }}
            if data.first! != content {{
                if bytes > 0 {{ print(content, bytes) }}
                content = data.first!
                bytes = 0
            }}
            bytes += data.count
        }}
        if bytes > 0 {{ print(content, bytes) }}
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


def written(program, *commands):
    """What a writer that starts at the end reads: (content, bytes) in order, and the dropped chunks."""
    # Time enough for any queue that does not move everything it holds for each buffer.
    lines = subprocess.run([str(program)], input="\n".join([*commands, "read"]) + "\n", check=True,
                           capture_output=True, text=True, timeout=120).stdout.splitlines()
    word, queued_before = lines[0].split()
    chunks = [tuple(map(int, line.split())) for line in lines[1:-1]]
    assert (word, int(queued_before)) == ("queued", sum(count for _content, count in chunks))
    empty, is_empty, queued, dropped = lines[-1].split()
    assert (empty, is_empty, queued) == ("empty", "true", "0")
    return chunks, int(dropped)


def test_a_short_silence_stays_between_the_audio_around_it(program):
    chunks, dropped = written(program, "audio 1 7680", f"silence {8 * SECOND}", "audio 2 7680")
    assert (chunks, dropped) == ([(1, 7680), (0, 8 * SECOND), (2, 7680)], 0)


def test_silence_at_the_end_and_silence_alone_come_through(program):
    # Not a whole number of pieces.
    assert written(program, "audio 1 7680", f"silence {PIECE}", f"silence {PIECE + 8}") == (
        [(1, 7680), (0, 2 * PIECE + 8)], 0)
    assert written(program, "silence 8") == ([(0, 8)], 0)
    assert written(program) == ([], 0)


def test_long_silences_cost_neither_audio_nor_a_part_of_their_own_length(program):
    # After a hold-up the system delivers what it kept, then comes the silence, then live audio.
    kept = [f"audio {number} 7680" for number in range(1, 63)]
    pauses = [command for number in range(100, 110) for command in (f"silence {180 * SECOND}", f"audio {number} 7680")]
    chunks, dropped = written(program, *kept, *pauses)
    assert chunks == [(number, 7680) for number in range(1, 63)] + [
        chunk for number in range(100, 110) for chunk in ((0, 180 * SECOND), (number, 7680))]
    assert dropped == 0


def test_silence_that_was_taken_in_part_goes_on_where_it_was(program):
    chunks, dropped = written(program, "audio 1 7680", f"silence {3 * PIECE}", "audio 2 7680", "take 2", "audio 3 7680")
    assert (chunks, dropped) == ([(0, 2 * PIECE), (2, 7680), (3, 7680)], 0)


def test_a_reader_that_takes_nothing_costs_the_oldest_audio_and_what_is_left_keeps_its_place(program):
    chunks, dropped = written(program, "audio 1 7680", f"silence {3 * SECOND}",
                              *[f"audio {number} {SECOND}" for number in range(2, 22)])
    # Ten seconds fit. The lost ones are silence now, one with the silence that was there.
    assert chunks == [(0, 7680 + 3 * SECOND + 10 * SECOND)] + [(number, SECOND) for number in range(12, 22)]
    assert dropped == 11


def test_a_buffer_that_is_larger_than_the_limit_becomes_silence(program):
    chunks, dropped = written(program, "audio 1 7680", f"audio 2 {LIMIT + 8}", "audio 3 7680")
    assert (chunks, dropped) == ([(0, 7680 + LIMIT + 8), (3, 7680)], 2)


def test_without_its_silence_the_queue_still_gives_all_the_audio(program):
    chunks, dropped = written(program, "audio 1 7680", f"silence {2 * PIECE + 8}", "audio 2 7680", f"silence {PIECE}",
                              "drop-silence", "audio 3 7680")
    assert (chunks, dropped) == ([(1, 7680), (2, 7680), (3, 7680)], 4)


def test_a_full_queue_of_small_buffers_takes_new_ones_as_fast_as_an_empty_one(program):
    small = 16
    chunks, dropped = written(program, f"audio 1 {small} {LIMIT // small}", f"audio 2 {small} {LIMIT // small}")
    assert (chunks, dropped) == ([(0, LIMIT), (2, LIMIT)], LIMIT // small)
