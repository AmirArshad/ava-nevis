"""Finds the device that a person chose in a list that is numbered by place.

On Windows and macOS a device ID is only its place in a list that moves when a device comes or goes. The app
therefore sends the name too, and every process that reads the list again compares it. Linux IDs are names.
"""

from __future__ import annotations

import json
from typing import Any, Iterable, Mapping, Optional, Tuple

#: (ID, name, host API or None when it is not known) of a device that can be recorded from.
Device = Tuple[int, str, Optional[str]]


def add_chosen_devices_argument(parser) -> None:
    parser.add_argument(
        "--chosen-devices", type=parse_chosen_devices, default={},
        help='JSON names of the devices with these IDs: {"mic": {"name": "...", "hostApi": "..."}, "desktop": {...}}',
    )


def parse_chosen_devices(raw: str) -> dict:
    """The JSON of the app. It is plain ASCII, so no code page of the system can change a name."""
    chosen = json.loads(raw)
    if not isinstance(chosen, dict) or not all(
        isinstance(device, dict) and isinstance(device.get("name"), str) for device in chosen.values()
    ):
        raise ValueError("not a list of device names")
    return chosen


def find_chosen_device(device_id: int, chosen: Optional[Mapping[str, Any]], devices: Iterable[Device]) -> Optional[int]:
    """The ID that the chosen device has in this list, or None when that is not clear.

    The device at the ID counts when it has the name; otherwise the only one with the name. Without a name the ID is
    all there is. shortcut: two devices with one name are told apart only by the ID, so an exchange of the two is not
    seen; use a lasting device ID when the audio libraries give one.
    """
    if not chosen or not chosen.get("name"):
        return device_id
    host_api = chosen.get("hostApi")
    same = [found for found, name, api in devices
            if name == chosen["name"] and (not host_api or not api or api == host_api)]
    if device_id in same:
        return device_id
    return same[0] if len(same) == 1 else None
