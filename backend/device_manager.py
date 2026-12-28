"""
Audio Device Manager - Enumerates available audio input/output devices.

Platform-specific implementations:
- Windows: Uses pyaudiowpatch for WASAPI loopback support
- macOS: Uses sounddevice for device enumeration
"""

import json
import sys
import platform
from collections import Counter
from typing import Dict, List, Any, Optional

from device_helpers import (
    build_device_record,
    dedupe_device_by_name,
    format_pulse_monitor_id,
    format_pulse_sink_id,
    format_pulse_source_id,
    is_blocked_windows_device_name,
    is_pulse_endpoint_unavailable,
    is_pulse_monitor_source,
    macos_virtual_loopback_devices,
    parse_pulse_device_id,
    sort_devices_by_name,
)

# Platform detection
IS_WINDOWS = platform.system() == 'Windows'
IS_MACOS = platform.system() == 'Darwin'
IS_LINUX = platform.system() == 'Linux'

pyaudio: Optional[object] = None
sd: Optional[object] = None
pulsectl: Optional[object] = None


class DeviceManagerEnvironmentError(RuntimeError):
    """Raised when the device manager environment is unsupported or incomplete."""


def load_audio_backend():
    global pyaudio, sd, pulsectl

    if IS_WINDOWS:
        if pyaudio is None:
            try:
                import pyaudiowpatch as imported_pyaudio
                pyaudio = imported_pyaudio
            except ImportError as exc:
                raise DeviceManagerEnvironmentError(
                    "pyaudiowpatch not installed. Run: pip install pyaudiowpatch"
                ) from exc
        return pyaudio

    if IS_MACOS:
        if sd is None:
            try:
                import sounddevice as imported_sd
                sd = imported_sd
            except ImportError as exc:
                raise DeviceManagerEnvironmentError(
                    "sounddevice not installed. Run: pip install sounddevice"
                ) from exc
        return sd

    if IS_LINUX:
        if pulsectl is None:
            try:
                import pulsectl as imported_pulsectl
                pulsectl = imported_pulsectl
            except ImportError as exc:
                raise DeviceManagerEnvironmentError(
                    "pulsectl not installed. Run: pip install pulsectl"
                ) from exc
        return pulsectl

    raise DeviceManagerEnvironmentError(f"Unsupported platform: {platform.system()}")


class DeviceManager:
    """Manages audio device enumeration and information retrieval."""

    def __init__(self):
        if IS_WINDOWS:
            backend = load_audio_backend()
            self.audio_backend = backend
            self.pa = backend.PyAudio()
        elif IS_MACOS:
            self.audio_backend = load_audio_backend()
            self.pa = None  # sounddevice doesn't need initialization
            self.pulse = None
        elif IS_LINUX:
            backend = load_audio_backend()
            self.audio_backend = backend
            self.pa = None
            try:
                self.pulse = backend.Pulse('avanevis-device-manager')
            except Exception as exc:
                raise DeviceManagerEnvironmentError(
                    "Could not reach the Pulse-compatible audio server. Install pipewire-pulse "
                    "(or PulseAudio), then start or sign back into your user audio session and try again."
                ) from exc
        else:
            raise DeviceManagerEnvironmentError(f"Unsupported platform: {platform.system()}")

    def __del__(self):
        """Clean up native audio clients."""
        if IS_WINDOWS and hasattr(self, 'pa') and self.pa:
            self.pa.terminate()
        if IS_LINUX and getattr(self, 'pulse', None) is not None:
            try:
                self.pulse.close()
            except Exception:
                pass

    def list_all_devices(self) -> Dict[str, List[Dict[str, Any]]]:
        """
        Enumerate all audio devices and categorize them.
        Filters duplicates and system virtual devices.

        Returns:
            Dictionary with 'input_devices', 'output_devices', and 'loopback_devices'
        """
        if IS_WINDOWS:
            return self._list_devices_windows()
        elif IS_MACOS:
            return self._list_devices_macos()
        elif IS_LINUX:
            return self._list_devices_linux()

        raise DeviceManagerEnvironmentError(f"Unsupported platform: {platform.system()}")

    def _list_devices_windows(self) -> Dict[str, List[Dict[str, Any]]]:
        """Windows-specific device enumeration using pyaudiowpatch."""
        default_input = self._windows_default_input()
        default_mic = None
        seen_inputs = {}
        seen_outputs = {}
        seen_loopbacks = {}
        recordable = Counter()

        device_count = self.pa.get_device_count()

        for i in range(device_count):
            try:
                device_info = self.pa.get_device_info_by_index(i)
                name = device_info.get("name", "Unknown")

                if is_blocked_windows_device_name(name):
                    continue

                device_data = build_device_record(
                    device_id=i,
                    name=name,
                    channels=device_info.get("maxInputChannels", 0),
                    sample_rate=int(device_info.get("defaultSampleRate", 44100)),
                    host_api=self.pa.get_host_api_info_by_index(
                        device_info.get("hostApi", 0)
                    ).get("name", "Unknown"),
                )

                is_loopback = device_info.get("isLoopbackDevice", False)

                if device_data["channels"] > 0:
                    recordable[bool(is_loopback), name, device_data["host_api"]] += 1
                if is_loopback:
                    dedupe_device_by_name(seen_loopbacks, device_data)
                elif device_info.get("maxInputChannels", 0) > 0:
                    if i == default_input:
                        default_mic = device_data
                    dedupe_device_by_name(seen_inputs, device_data)
                elif device_info.get("maxOutputChannels", 0) > 0:
                    dedupe_device_by_name(seen_outputs, device_data)

            except Exception as e:
                print(f"Warning: Could not read device {i}: {e}", file=sys.stderr)
                continue

        # Keep previously selectable IDs for saved preferences, but never
        # hide the default behind a same-named, higher-rate PortAudio device.
        inputs = list(seen_inputs.values())
        if default_mic is not None and default_mic not in inputs:
            inputs.append(default_mic)

        # The list shows one of them, so whoever looks for it by its name must know of the others.
        for is_loopback, shown in ((False, inputs), (True, seen_loopbacks.values())):
            for device in shown:
                if recordable[is_loopback, device["name"], device["host_api"]] > 1:
                    device["shares_name"] = True

        return {
            "input_devices": sort_devices_by_name(inputs),
            "output_devices": sort_devices_by_name(seen_outputs.values()),
            "loopback_devices": sort_devices_by_name(seen_loopbacks.values()),
        }

    def _list_devices_macos(self) -> Dict[str, List[Dict[str, Any]]]:
        """macOS-specific device enumeration using sounddevice."""
        input_devices = []
        output_devices = []
        loopback_devices = macos_virtual_loopback_devices()

        try:
            devices = sd.query_devices()
        except Exception as e:
            print(f"ERROR: Could not enumerate audio devices: {e}", file=sys.stderr)
            print(f"Microphone permission may not be granted.", file=sys.stderr)
            print(f"Grant permission in: System Settings > Privacy & Security > Microphone", file=sys.stderr)

            return {
                "input_devices": [],
                "output_devices": [],
                "loopback_devices": loopback_devices
            }

        for i, device in enumerate(devices):
            if device['max_input_channels'] == 0 and device['max_output_channels'] == 0:
                continue

            device_data = build_device_record(
                device_id=i,
                name=device['name'],
                channels=device['max_input_channels'],
                sample_rate=int(device['default_samplerate']),
                host_api=sd.query_hostapis(device['hostapi'])['name'],
            )

            if device['max_input_channels'] > 0:
                input_devices.append(device_data)

            if device['max_output_channels'] > 0:
                output_device = device_data.copy()
                output_device['channels'] = device['max_output_channels']
                output_devices.append(output_device)

        return {
            "input_devices": sort_devices_by_name(input_devices),
            "output_devices": sort_devices_by_name(output_devices),
            "loopback_devices": loopback_devices,
        }

    def _pulse_sample_rate(self, info) -> int:
        spec = getattr(info, "sample_spec", None)
        return int(getattr(spec, "rate", 48000) or 48000)

    def _linux_sink_for_monitor(self, source, sinks_by_name, sinks_by_monitor):
        sink = sinks_by_monitor.get(source.name)
        if sink is not None:
            return sink
        owner = getattr(source, "monitor_of_sink_name", None)
        if owner:
            return sinks_by_name.get(owner)
        return None

    def _list_devices_linux(self) -> Dict[str, List[Dict[str, Any]]]:
        """Linux enumeration through pulsectl. IDs are opaque Pulse names."""
        seen_inputs = {}
        seen_outputs = {}
        seen_loopbacks = {}

        try:
            sources = list(self.pulse.source_list())
            sinks = list(self.pulse.sink_list())
        except Exception as exc:
            # Do not prefix this diagnostic with ERROR: — Electron's
            # extractDeviceManagerError would otherwise surface the raw Pulse
            # exception (socket paths / server strings) as the user-facing text.
            print(f"Warning: Could not enumerate Pulse devices: {exc}", file=sys.stderr)
            raise DeviceManagerEnvironmentError(
                "Could not list Pulse-compatible devices. Install pipewire-pulse (or PulseAudio), "
                "then start or sign back into your user audio session and try again."
            ) from exc

        sinks_by_name = {sink.name: sink for sink in sinks}
        sinks_by_monitor = {
            getattr(sink, "monitor_source_name", None): sink
            for sink in sinks
            if getattr(sink, "monitor_source_name", None)
        }

        for source in sources:
            rate = self._pulse_sample_rate(source)
            channels = int(getattr(source, "channel_count", 1) or 1)
            name = source.description or source.name
            if is_pulse_monitor_source(source):
                sink = self._linux_sink_for_monitor(source, sinks_by_name, sinks_by_monitor)
                if sink is not None and is_pulse_endpoint_unavailable(sink):
                    continue
                device_data = build_device_record(
                    device_id=format_pulse_monitor_id(source.name),
                    name=name,
                    channels=channels,
                    sample_rate=rate,
                    host_api="PulseAudio",
                )
                seen_loopbacks[device_data["id"]] = device_data
            else:
                if is_pulse_endpoint_unavailable(source):
                    continue
                device_data = build_device_record(
                    device_id=format_pulse_source_id(source.name),
                    name=name,
                    channels=channels,
                    sample_rate=rate,
                    host_api="PulseAudio",
                )
                seen_inputs[device_data["id"]] = device_data

        for sink in sinks:
            if is_pulse_endpoint_unavailable(sink):
                continue
            device_data = build_device_record(
                device_id=format_pulse_sink_id(sink.name),
                name=sink.description or sink.name,
                channels=int(getattr(sink, "channel_count", 2) or 2),
                sample_rate=self._pulse_sample_rate(sink),
                host_api="PulseAudio",
            )
            seen_outputs[device_data["id"]] = device_data

        return {
            "input_devices": sort_devices_by_name(seen_inputs.values()),
            "output_devices": sort_devices_by_name(seen_outputs.values()),
            "loopback_devices": sort_devices_by_name(seen_loopbacks.values()),
        }

    def validate_input_device(self, device_id, *, label: str = "Microphone") -> None:
        """Raise ValueError when device_id is not a usable input device."""
        if IS_WINDOWS:
            device_count = self.pa.get_device_count()
            if device_id < 0 or device_id >= device_count:
                raise ValueError(f"{label} device ID {device_id} is out of range (0-{device_count - 1})")
            device_info = self.pa.get_device_info_by_index(device_id)
            if device_info.get("maxInputChannels", 0) <= 0:
                raise ValueError(f"{label} device {device_id} has no input channels")
            return

        if IS_MACOS:
            devices = sd.query_devices()
            if device_id < 0 or device_id >= len(devices):
                raise ValueError(f"{label} device ID {device_id} is out of range (0-{len(devices) - 1})")
            if devices[device_id]["max_input_channels"] <= 0:
                raise ValueError(f"{label} device {device_id} has no input channels")
            return

        if IS_LINUX:
            parsed = parse_pulse_device_id(device_id)
            if parsed is None or parsed[0] != "source":
                raise ValueError(f"{label} device ID {device_id} is not a Pulse source id")
            source_name = parsed[1]
            for source in self.pulse.source_list():
                if source.name == source_name:
                    if is_pulse_monitor_source(source):
                        raise ValueError(f"{label} device {device_id} is a monitor, not a microphone")
                    return
            raise ValueError(f"{label} device ID {device_id} was not found")

        raise ValueError(f"{label} device validation is not supported on this platform")

    def get_device_info(self, device_id: int) -> Dict[str, Any]:
        """
        Get detailed information for a specific device.

        Args:
            device_id: Device index

        Returns:
            Dictionary with device details
        """
        if IS_WINDOWS:
            return self._get_device_info_windows(device_id)
        elif IS_MACOS:
            return self._get_device_info_macos(device_id)
        elif IS_LINUX:
            return self._get_device_info_linux(device_id)

        return {"error": f"Unsupported platform: {platform.system()}"}

    def _get_device_info_windows(self, device_id: int) -> Dict[str, Any]:
        """Windows-specific device info retrieval."""
        try:
            device_info = self.pa.get_device_info_by_index(device_id)
            return {
                "id": device_id,
                "name": device_info.get("name", "Unknown"),
                "max_input_channels": device_info.get("maxInputChannels", 0),
                "max_output_channels": device_info.get("maxOutputChannels", 0),
                "default_sample_rate": device_info.get("defaultSampleRate", 0),
                "is_loopback": device_info.get("isLoopbackDevice", False),
                "host_api": self.pa.get_host_api_info_by_index(
                    device_info.get("hostApi", 0)
                ).get("name", "Unknown")
            }
        except Exception as e:
            return {"error": str(e)}

    def _get_device_info_macos(self, device_id: int) -> Dict[str, Any]:
        """macOS-specific device info retrieval."""
        try:
            device = sd.query_devices(device_id)
            return {
                "id": device_id,
                "name": device['name'],
                "max_input_channels": device['max_input_channels'],
                "max_output_channels": device['max_output_channels'],
                "default_sample_rate": device['default_samplerate'],
                "is_loopback": False,  # macOS doesn't have native loopback devices
                "host_api": sd.query_hostapis(device['hostapi'])['name']
            }
        except Exception as e:
            return {"error": str(e)}

    def _get_device_info_linux(self, device_id) -> Dict[str, Any]:
        parsed = parse_pulse_device_id(device_id)
        if parsed is None:
            return {"error": f"Not a Pulse device id: {device_id}"}
        kind, name = parsed
        try:
            if kind == "source":
                for source in self.pulse.source_list():
                    if source.name == name and not is_pulse_monitor_source(source):
                        return {
                            "id": format_pulse_source_id(source.name),
                            "name": source.description or source.name,
                            "max_input_channels": int(getattr(source, "channel_count", 0) or 0),
                            "max_output_channels": 0,
                            "default_sample_rate": self._pulse_sample_rate(source),
                            "is_loopback": False,
                            "host_api": "PulseAudio",
                        }
            elif kind == "monitor":
                for source in self.pulse.source_list():
                    if source.name == name and is_pulse_monitor_source(source):
                        return {
                            "id": format_pulse_monitor_id(source.name),
                            "name": source.description or source.name,
                            "max_input_channels": int(getattr(source, "channel_count", 0) or 0),
                            "max_output_channels": 0,
                            "default_sample_rate": self._pulse_sample_rate(source),
                            "is_loopback": True,
                            "host_api": "PulseAudio",
                        }
            elif kind == "sink":
                for sink in self.pulse.sink_list():
                    if sink.name == name:
                        return {
                            "id": format_pulse_sink_id(sink.name),
                            "name": sink.description or sink.name,
                            "max_input_channels": 0,
                            "max_output_channels": int(getattr(sink, "channel_count", 0) or 0),
                            "default_sample_rate": self._pulse_sample_rate(sink),
                            "is_loopback": False,
                            "host_api": "PulseAudio",
                        }
            return {"error": f"Pulse device not found: {device_id}"}
        except Exception as e:
            return {"error": str(e)}

    def get_default_devices(self) -> Dict[str, Any]:
        """
        Get the default input and output device IDs.

        Returns:
            Dictionary with 'default_input' and 'default_output' device IDs
        """
        if IS_WINDOWS:
            return self._get_default_devices_windows()
        elif IS_MACOS:
            return self._get_default_devices_macos()
        elif IS_LINUX:
            return self._get_default_devices_linux()

        return {"default_input": -1, "default_output": -1}

    def _windows_default_input(self) -> int:
        # The global PortAudio default can be the filtered MME Sound Mapper.
        try:
            host = self.pa.get_host_api_info_by_type(self.audio_backend.paWASAPI)
            index = host.get("defaultInputDevice", -1)
            if 0 <= index < self.pa.get_device_count():
                return index
        except (OSError, ValueError, TypeError):
            pass
        try:
            return self.pa.get_default_input_device_info().get("index", -1)
        except Exception as exc:
            print(f"Warning: Could not get default input: {exc}", file=sys.stderr)
            return -1

    def _get_default_devices_windows(self) -> Dict[str, int]:
        """Resolve each direction independently on input- or output-only hosts."""
        default_input = self._windows_default_input()
        try:
            # Desktop sources are WASAPI loopbacks, so the output's own id never matches one.
            default_output = self.pa.get_default_wasapi_loopback().get("index", -1)
        except Exception as exc:
            print(f"Warning: Could not get default output: {exc}", file=sys.stderr)
            default_output = -1
        return {"default_input": default_input, "default_output": default_output}

    def _get_default_devices_macos(self) -> Dict[str, int]:
        """macOS-specific default device retrieval."""
        try:
            devices = list(sd.query_devices())
        except Exception as e:
            print(f"Warning: Could not get default devices: {e}", file=sys.stderr)
            return {"default_input": -1, "default_output": -1}

        def _resolve_direction(kind: str, channel_key: str) -> int:
            try:
                default_dev = sd.query_devices(kind=kind)
            except Exception as e:
                print(f"Warning: Could not get default {kind} device: {e}", file=sys.stderr)
                return -1
            if not isinstance(default_dev, dict):
                return -1
            reported_idx = default_dev.get('index')
            if isinstance(reported_idx, int) and not isinstance(reported_idx, bool) and 0 <= reported_idx < len(devices):
                candidate = devices[reported_idx]
                if candidate.get(channel_key, 0) > 0:
                    return reported_idx
            target_name = default_dev.get('name')
            if target_name is not None:
                for i, device in enumerate(devices):
                    if device.get(channel_key, 0) > 0 and device.get('name') == target_name:
                        return i
            return -1

        return {
            "default_input": _resolve_direction('input', 'max_input_channels'),
            "default_output": _resolve_direction('output', 'max_output_channels'),
        }

    def _get_default_devices_linux(self) -> Dict[str, Any]:
        """Linux defaults use opaque Pulse IDs, not numeric indexes.

        ``default_input`` is a ``pulse-source:`` id (or None).
        ``default_output`` is the default sink's monitor (``pulse-monitor:``),
        not a ``pulse-sink:`` id — that matches the desktop-audio dropdown.
        Missing Pulse data returns None rather than Windows/macOS ``-1``.
        """
        try:
            server = self.pulse.server_info()
            sources = list(self.pulse.source_list())
            sinks = {sink.name: sink for sink in self.pulse.sink_list()}

            default_source_name = getattr(server, "default_source_name", None)
            default_sink_name = getattr(server, "default_sink_name", None)

            default_input = None
            # Only what the device list shows: with an unplugged port nothing would be selected there.
            usable_sources = [
                source for source in sources
                if not is_pulse_monitor_source(source) and not is_pulse_endpoint_unavailable(source)
            ]
            default_source = next(
                (source for source in usable_sources if source.name == default_source_name),
                next(iter(usable_sources), None),
            )
            if default_source is not None:
                default_input = format_pulse_source_id(default_source.name)

            default_output = None
            default_sink = sinks.get(default_sink_name)
            monitor_name = None
            if default_sink is not None and not is_pulse_endpoint_unavailable(default_sink):
                monitor_name = getattr(default_sink, "monitor_source_name", None)
            if monitor_name:
                default_output = format_pulse_monitor_id(monitor_name)

            return {
                "default_input": default_input,
                "default_output": default_output,
            }
        except Exception as e:
            print(f"Warning: Could not get default devices: {e}", file=sys.stderr)
            return {"default_input": None, "default_output": None}


def main():
    """
    Command-line interface for testing device enumeration.
    Outputs JSON to stdout for easy parsing by Electron.
    """
    try:
        manager = DeviceManager()
        devices = manager.list_all_devices()
        defaults = manager.get_default_devices()
    except DeviceManagerEnvironmentError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        sys.exit(1)

    # Combine into single output
    output = {
        **devices,
        "defaults": defaults
    }

    # Output as JSON
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
