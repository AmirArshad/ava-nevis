#!/usr/bin/env python3
"""Stands in for the macOS audiocapture-helper: audio on stdout, JSON on stderr.

It has no clock of its own. ``recorder_process.py`` says on stdin when it plays what:
"sound FRAMES WALLTIME" (a 1000 Hz tone), "silence FRAMES WALLTIME", "die" and, as for the real helper,
"stop". FAKE_HELPER_READY_DELAY is how many seconds it needs to start.
"""

import array
import json
import math
import os
import signal
import sys
import time

RATE, FRAME_BYTES = 48000, 8


def status(**message):
    print(json.dumps(message), file=sys.stderr, flush=True)


def main():
    if "--check-permission" in sys.argv:
        return
    time.sleep(float(os.environ.get("FAKE_HELPER_READY_DELAY") or 0))
    status(type="ready")
    seconds = array.array("f", (
        0.2 * math.sin(2 * math.pi * 1000 * (index // 2) / RATE) for index in range(2 * RATE))).tobytes() * 2
    sent, first = 0, None
    for line in sys.stdin:
        command, *rest = line.split()
        if command == "stop":
            break
        if command == "die":
            os.kill(os.getpid(), signal.SIGKILL)
        frames = int(rest[0])
        if first is None:
            first = float(rest[1])
            status(type="status", status="first_sample", timestamp=first)
        at = sent % RATE * FRAME_BYTES
        size = frames * FRAME_BYTES
        sys.stdout.buffer.write(seconds[at:at + size] if command == "sound" else bytes(size))
        sys.stdout.buffer.flush()
        sent += frames
    status(type="capture_stats", totalSamples=sent, totalBytes=sent * FRAME_BYTES, firstAudioTimestamp=first)


if __name__ == "__main__":
    main()
