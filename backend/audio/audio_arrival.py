"""How long the audio of a source is overdue, as the loop that sends the levels sees it.

The loop looks at the time of the last block that came. A capture path only keeps that time, as it
always did, and nothing is added there.
"""

from __future__ import annotations

import sys
import time
from typing import Any, Optional

# One look counts for no more than the pause between two looks. A process that stood still, or a
# computer that slept, looks once afterwards, before what waited is handed over.
LOOK_INTERVAL_SECONDS = 0.2
# Desktop audio that is this much overdue has no level any more. The last one would stay for ever.
DESKTOP_LEVEL_ENDS_SECONDS = 0.6


class _OverdueCount:
    """The time in which the loop ran and nothing came, less the time that one block takes."""

    def __init__(self) -> None:
        self._arrival: Optional[tuple] = None
        self._looked = 0.0
        self._waited = 0.0

    def look(self, arrival: Optional[tuple]) -> float:
        """``arrival`` is the time of the last block, or None, and the length of a block in seconds.

        Without an ``arrival`` nothing is expected from the source.
        """
        now = time.monotonic()
        if arrival is None or arrival != self._arrival:
            self._waited = 0.0
        else:
            self._waited += min(now - self._looked, LOOK_INTERVAL_SECONDS)
        self._arrival, self._looked = arrival, now
        return max(0.0, self._waited - arrival[1]) if arrival else 0.0


class ArrivalWatch:
    """Belongs to the levels loop of one recording."""

    def __init__(self) -> None:
        self._mic, self._desktop = _OverdueCount(), _OverdueCount()
        self._failed = False

    def complete(self, levels: dict, recorder: Any) -> dict:
        """Add ``micOverdueMs``: microphone audio is overdue for at least this long.

        It is left out while the capture is held and when no microphone is recorded. Desktop audio has
        no such field: that nothing comes is normal while nothing plays.
        """
        try:
            mic, desktop = (None, None) if recorder._hold.held else recorder.get_last_arrivals()
            mic_overdue, desktop_overdue = self._mic.look(mic), self._desktop.look(desktop)
        except Exception as exc:
            # This is only for the screen. It may cost neither the recording nor the levels.
            if not self._failed:
                self._failed = True
                print(f"Warning: Could not tell when audio last arrived: {exc}", file=sys.stderr)
            return levels
        if mic is not None:
            levels["micOverdueMs"] = int(mic_overdue * 1000)
        if desktop_overdue >= DESKTOP_LEVEL_ENDS_SECONDS:
            levels["desktop"] = 0.0
        return levels
