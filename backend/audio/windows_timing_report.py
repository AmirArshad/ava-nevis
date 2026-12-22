"""Diagnostics of the Windows recorder about when each source started. stderr only."""

from __future__ import annotations

import sys


def print_timing_report(recorder) -> None:
    print(f"", file=sys.stderr)
    print(f"=" * 60, file=sys.stderr)
    print(f"DEBUG: TIMING DIAGNOSTICS", file=sys.stderr)
    print(f"=" * 60, file=sys.stderr)
    print(f"  Recording start time: {recorder.recording_start_time}", file=sys.stderr)
    print(f"  Preroll seconds: {recorder.preroll_seconds}", file=sys.stderr)
    print(f"", file=sys.stderr)

    if recorder.mic_first_callback_time is not None:
        mic_cb_offset = recorder.mic_first_callback_time - recorder.recording_start_time
        print(f"  MIC first callback: {mic_cb_offset:.4f}s after recording start", file=sys.stderr)
    else:
        print(f"  MIC first callback: NEVER (no callbacks received!)", file=sys.stderr)

    if recorder.mic_first_capture_time is not None:
        mic_cap_offset = recorder.mic_first_capture_time - recorder.recording_start_time
        print(f"  MIC first capture:  {mic_cap_offset:.4f}s after recording start", file=sys.stderr)
    else:
        print(f"  MIC first capture: NEVER (preroll never elapsed or no callbacks)", file=sys.stderr)

    print(f"", file=sys.stderr)

    if recorder.desktop_first_callback_time is not None:
        desk_cb_offset = recorder.desktop_first_callback_time - recorder.recording_start_time
        print(f"  DESKTOP first callback: {desk_cb_offset:.4f}s after recording start", file=sys.stderr)
    else:
        print(f"  DESKTOP first callback: NEVER (no callbacks received!)", file=sys.stderr)

    if recorder.desktop_first_capture_time is not None:
        desk_cap_offset = recorder.desktop_first_capture_time - recorder.recording_start_time
        print(f"  DESKTOP first capture:  {desk_cap_offset:.4f}s after recording start", file=sys.stderr)
    else:
        print(f"  DESKTOP first capture: NEVER (preroll never elapsed or no callbacks)", file=sys.stderr)

    # KEY DIAGNOSTIC: Compare when each stream first captured audio.
    # NOTE: WASAPI loopback only delivers callbacks while desktop audio is
    # actually playing, so a positive delta just means the desktop was silent
    # for that long at the start. Desktop spool writes place silence on disk
    # relative to the mic's first capture (via timestamp_to_frame_position),
    # so this offset is corrected during capture (no overlap, no lost audio).
    if recorder.mic_first_capture_time is not None and recorder.desktop_first_capture_time is not None:
        capture_delta = recorder.desktop_first_capture_time - recorder.mic_first_capture_time
        print(f"", file=sys.stderr)
        print(f"  CAPTURE TIME DELTA: {capture_delta:.4f}s", file=sys.stderr)
        if capture_delta > 0.1:
            print(
                f"  Desktop audio started {capture_delta:.4f}s after the mic "
                f"(expected for loopback when the desktop is initially silent; "
                f"spool placement inserts matching leading silence).",
                file=sys.stderr,
            )
        elif capture_delta < -0.1:
            print(
                f"  Desktop audio started {abs(capture_delta):.4f}s before the mic "
                f"(pre-reference frames are trimmed at spool write).",
                file=sys.stderr,
            )
        else:
            print(f"  (Captures started within 100ms - timing looks OK)", file=sys.stderr)

    print(f"=" * 60, file=sys.stderr)
    print(f"", file=sys.stderr)
