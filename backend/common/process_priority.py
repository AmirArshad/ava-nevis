"""Best-effort process priority lowering for batch AI children.

Transcription and diarization should not starve live audio capture when both
run at once. Call unconditionally when the program starts — Node has no portable
spawn-time priority on Windows, and capture may start after the child is already
running. The programs that the process starts get the lower priority too: nice is
inherited, and so is below-normal on Windows.
"""

from __future__ import annotations

import os
import sys


def lower_process_priority() -> bool:
    """Lower this process to below-normal priority. Returns True on success."""
    try:
        if sys.platform == "win32":
            import ctypes

            # BELOW_NORMAL_PRIORITY_CLASS
            below_normal = 0x00004000
            # Without these types ctypes cuts the handle to 32 bits, and Windows refuses it.
            kernel32 = ctypes.WinDLL("kernel32")
            kernel32.GetCurrentProcess.restype = ctypes.c_void_p
            kernel32.SetPriorityClass.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
            return bool(kernel32.SetPriorityClass(kernel32.GetCurrentProcess(), below_normal))

        # POSIX: nice(+5) is a modest below-normal nudge; ignore permission errors.
        os.nice(5)
        return True
    except Exception:
        return False
