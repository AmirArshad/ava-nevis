"""A recorder records the device with the chosen name, or nothing, when the numbers of the devices moved."""

import json
import sys

import check_permissions
import device_manager
import pytest
from audio.device_choice import find_chosen_device, parse_chosen_devices
from recorder_process import RecorderProcess

MIC, SPEAKERS = "Mikrofon (Größe 麦克风 😀)", "Lautsprecher (Büro) [Loopback]"


def chosen(mic, desktop=None):
    """The argument as the app writes it: JSON in plain ASCII."""
    devices = {"mic": {"name": mic, "hostApi": "Windows WASAPI"}}
    if desktop:
        devices["desktop"] = {"name": desktop, "hostApi": "Windows WASAPI"}
    return "--chosen-devices", json.dumps(devices)


@pytest.mark.parametrize("platform, devices, opened", [
    ("macos", [["Webcam", False], ["Other", False], [MIC, False]], {2}),
    ("macos", [[MIC, False], [MIC, False]], {0}),  # The number still has the name.
    ("windows", [["Webcam", False], ["TV [Loopback]", True], [MIC, False], [SPEAKERS, True]], {2, 3}),
])
def test_a_recorder_opens_the_device_with_the_name_after_the_numbers_moved(tmp_path, platform, devices, opened):
    names = chosen(MIC, SPEAKERS if platform == "windows" else None)
    recorder = RecorderProcess(platform, tmp_path / "meeting.opus", *names, devices=devices)
    recorder.wait_committed(0.2)
    recorder.send("cancel")
    assert recorder.finish()[-1]["cancelled"] is True
    assert recorder.opened_devices() == opened


@pytest.mark.parametrize("platform, devices, cause", [
    ("macos", [["Webcam", False], ["Other", False]], "MIC_NOT_FOUND"),
    ("macos", [["Webcam", False], [MIC, False], [MIC, False]], "MIC_NOT_FOUND"),
    ("windows", [["Webcam", False], [SPEAKERS, True]], "MIC_NOT_FOUND"),
    ("windows", [["Webcam", False], [SPEAKERS, True], [MIC, False], [MIC, False]], "MIC_NOT_FOUND"),
    # A desktop source with the name of the microphone is not the microphone.
    ("windows", [["Webcam", False], [SPEAKERS, True], [MIC, True]], "MIC_NOT_FOUND"),
    ("windows", [[MIC, False], ["TV [Loopback]", True]], "DESKTOP_NOT_FOUND"),
])
def test_a_recorder_refuses_a_name_that_is_gone_or_not_clear_and_leaves_nothing(tmp_path, platform, devices, cause):
    names = chosen(MIC, SPEAKERS if platform == "windows" else None)
    recorder = RecorderProcess(platform, tmp_path / "meeting.opus", *names, devices=devices, wait_for="")
    errors = [item for item in recorder.finish() if item.get("type") == "error"]
    assert [item["cause"] for item in errors] == [cause]
    assert recorder.process.returncode == 1
    assert recorder.opened_devices() == set()
    assert list(tmp_path.iterdir()) == []


def test_the_name_counts_only_with_its_host_api_and_a_number_without_a_name_stays():
    # Windows lists one microphone once for each host API, in one of them with only 31 characters of the name.
    full = "Microphone (Realtek High Definition Audio)"
    devices = [(0, full[:31], "MME"), (1, full, "Windows DirectSound"), (2, full, "Windows WASAPI")]
    find = lambda device_id, name, api: find_chosen_device(device_id, {"name": name, "hostApi": api}, devices)
    assert find(1, full, "Windows WASAPI") == 2
    assert find(2, full[:31], "MME") == 0
    assert find(1, full, "Windows WDM-KS") is None
    assert find(0, full, "") is None
    # Settings of v0.5.4 have no name.
    assert find_chosen_device(7, None, devices) == 7


@pytest.mark.parametrize("raw", ["[]", '{"mic": "x"}', '{"mic": {"name": 3}}', "{"])
def test_names_that_cannot_be_read_are_refused(raw):
    with pytest.raises(ValueError):
        parse_chosen_devices(raw)


@pytest.mark.parametrize("names, opened, answer", [
    (["Webcam", MIC], [1], (True, "")),
    (["Webcam", "Other"], [], (False, "Selected microphone device (ID: 0) not found")),
])
def test_the_permission_check_opens_only_the_chosen_microphone(monkeypatch, names, opened, answer):
    tried = []

    class SoundDevice:
        class InputStream:
            def __init__(self, device, **_kwargs):
                tried.append(device)

            __enter__ = __exit__ = lambda *_args: None

        @staticmethod
        def query_devices():
            return [{"name": name, "max_input_channels": 1} for name in names]

    monkeypatch.setitem(sys.modules, "sounddevice", SoundDevice)
    assert check_permissions.check_microphone_permission(0, {"name": MIC}) == answer
    assert tried == opened


def test_the_windows_list_says_which_name_belongs_to_several_devices():
    devices = [("USB Mic", "MME", 1, False), ("USB Mic", "MME", 1, False), ("Webcam", "MME", 1, False),
               ("Webcam", "Windows WASAPI", 1, False), ("TV", "Windows WASAPI", 2, True),
               ("TV", "Windows WASAPI", 2, True), ("Desk", "Windows WASAPI", 2, True)]

    class FakeAudio:
        def get_device_count(self):
            return len(devices)

        def get_device_info_by_index(self, index):
            name, _api, channels, loopback = devices[index]
            return dict(name=name, maxInputChannels=channels, hostApi=index, defaultSampleRate=48000,
                        isLoopbackDevice=loopback)

        def get_host_api_info_by_index(self, index):
            return {"name": devices[index][1]}

        def terminate(self):
            pass

    manager = object.__new__(device_manager.DeviceManager)
    manager.pa = FakeAudio()
    manager._windows_default_input = lambda: -1
    listed = manager._list_devices_windows()
    shared = {device["name"]: device.get("shares_name", False)
              for device in listed["input_devices"] + listed["loopback_devices"]}
    assert shared == {"USB Mic": True, "Webcam": False, "TV": True, "Desk": False}
