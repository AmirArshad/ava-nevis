import backend.device_manager as device_manager


def test_load_audio_backend_raises_structured_error_for_unsupported_platform(monkeypatch):
    monkeypatch.setattr(device_manager, 'IS_WINDOWS', False)
    monkeypatch.setattr(device_manager, 'IS_MACOS', False)
    monkeypatch.setattr(device_manager, 'IS_LINUX', False)

    try:
        device_manager.load_audio_backend()
    except device_manager.DeviceManagerEnvironmentError as exc:
        assert 'Unsupported platform' in str(exc)
    else:
        raise AssertionError('Expected DeviceManagerEnvironmentError for unsupported platform')


def test_get_default_devices_macos_requires_matching_channel_direction(monkeypatch):
    fake_devices = [
        {'name': 'AirPods Pro', 'max_input_channels': 1, 'max_output_channels': 0},
        {'name': 'AirPods Pro', 'max_input_channels': 0, 'max_output_channels': 2},
        {'name': 'USB Headset', 'max_input_channels': 0, 'max_output_channels': 2},
        {'name': 'USB Headset', 'max_input_channels': 1, 'max_output_channels': 0},
    ]

    class FakeSoundDevice:
        @staticmethod
        def query_devices(kind=None):
            if kind == 'input':
                return fake_devices[0]
            if kind == 'output':
                return fake_devices[2]
            return fake_devices

    monkeypatch.setattr(device_manager, 'sd', FakeSoundDevice)
    dm = object.__new__(device_manager.DeviceManager)
    defaults = dm._get_default_devices_macos()

    # Input must stay at index 0 (not overwritten by same-named output-only index 1).
    assert defaults['default_input'] == 0
    # Output must stay at index 2 (not overwritten by same-named input-only index 3).
    assert defaults['default_output'] == 2
