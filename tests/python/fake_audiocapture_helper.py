#!/usr/bin/env python3
"""Stands in for the macOS audiocapture-helper: a 1000 Hz tone on stdout, JSON on stderr.

Its switches come from the environment, because the recorder decides the arguments:
FAKE_DESKTOP_DELAY (seconds to the first sample), FAKE_CLOCK_STEP (the wall clock moved),
FAKE_DESKTOP_SECONDS (then it kills itself), FAKE_HELPER_READY_DELAY, FAKE_DESKTOP_PAUSE ("from,to":
nothing plays, and the real helper's silence for that time comes with the sound that follows).
"""

import array
import json
import math
import os
import select
import signal
import sys
import time

RATE, BLOCK = 48000, 480


def status(**message):
    print(json.dumps(message), file=sys.stderr, flush=True)


def main():
    if "--check-permission" in sys.argv:
        return
    time.sleep(float(os.environ.get("FAKE_HELPER_READY_DELAY") or 0))
    status(type="ready")
    second = array.array("f", (
        0.2 * math.sin(2 * math.pi * 1000 * (index // 2) / RATE) for index in range(2 * RATE))).tobytes()
    lifetime = float(os.environ.get("FAKE_DESKTOP_SECONDS") or 0)
    begin = time.monotonic() + float(os.environ.get("FAKE_DESKTOP_DELAY") or 0)
    pause_from, pause_to = (float(part) for part in (os.environ.get("FAKE_DESKTOP_PAUSE") or "0,0").split(","))
    sent, first = 0, None
    while True:
        paused = pause_from <= sent / RATE < pause_to
        due = begin + (pause_to if paused else (sent + BLOCK) / RATE)
        ready, _, _ = select.select([sys.stdin], [], [], max(0.0, due - time.monotonic()))
        if ready:
            line = sys.stdin.readline()
            if not line or line.strip() == "stop":
                break
            continue
        if first is None:
            first = time.time() + float(os.environ.get("FAKE_CLOCK_STEP") or 0)
            now = time.monotonic()  # The recorder passes the message on, for times() in recorder_process.py.
            status(type="status", status="first_sample", message=f"FAKE 1000 Hz due {now} came {now} after 0.0",
                   timestamp=first)
        if paused:
            silent = round(pause_to * RATE) - sent
            sys.stdout.buffer.write(bytes(silent * 8))
            sys.stdout.buffer.flush()
            sent += silent
            continue
        at = (sent % RATE) * 8
        os.write(1, second[at:at + BLOCK * 8])
        sent += BLOCK
        if lifetime and sent >= lifetime * RATE:
            os.kill(os.getpid(), signal.SIGKILL)
    status(type="status", status="ended", message=f"FAKE 1000 Hz ended after {sent / RATE}")
    status(type="capture_stats", totalSamples=sent // BLOCK, totalBytes=sent * 8, firstAudioTimestamp=first)


if __name__ == "__main__":
    main()
