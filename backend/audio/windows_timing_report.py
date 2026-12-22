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

    # Loopback sends nothing while the computer plays nothing, so pauses are normal there.
    for name, placement in (("MIC", recorder._mic_placement), ("DESKTOP", recorder._desktop_placement)):
        if placement is not None:
            print(f"  {name} pauses filled: {placement.pauses}, {placement.silence_seconds:.3f}s of silence",
                  file=sys.stderr)

    print(f"=" * 60, file=sys.stderr)
    print(f"", file=sys.stderr)
