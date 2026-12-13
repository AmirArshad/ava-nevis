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


def test_get_default_devices_macos_prefers_reported_index_and_first_match_for_duplicate_names(monkeypatch):
    fake_devices = [
        {'index': 0, 'name': 'USB Mic', 'max_input_channels': 1, 'max_output_channels': 0},
        {'index': 1, 'name': 'USB Mic', 'max_input_channels': 1, 'max_output_channels': 0},
        {'index': 2, 'name': 'Studio Monitor', 'max_input_channels': 0, 'max_output_channels': 2},
        {'index': 3, 'name': 'Studio Monitor', 'max_input_channels': 0, 'max_output_channels': 2},
    ]

    class IndexSoundDevice:
        @staticmethod
        def query_devices(kind=None):
            if kind == 'input':
                return fake_devices[0]
            if kind == 'output':
                return fake_devices[3]
            return fake_devices

    monkeypatch.setattr(device_manager, 'sd', IndexSoundDevice)
    dm = object.__new__(device_manager.DeviceManager)
    assert dm._get_default_devices_macos() == {'default_input': 0, 'default_output': 3}

    # Without an explicit 'index', fall back to the first matching device rather than the last.
    class NameOnlySoundDevice:
        @staticmethod
        def query_devices(kind=None):
            if kind == 'input':
                return {'name': 'USB Mic', 'max_input_channels': 1, 'max_output_channels': 0}
            if kind == 'output':
                return {'name': 'Studio Monitor', 'max_input_channels': 0, 'max_output_channels': 2}
            return fake_devices

    monkeypatch.setattr(device_manager, 'sd', NameOnlySoundDevice)
    assert dm._get_default_devices_macos() == {'default_input': 0, 'default_output': 2}


def test_get_default_devices_macos_isolates_missing_output_from_valid_input(monkeypatch):
    fake_devices = [
        {'index': 0, 'name': 'MacBook Pro Microphone', 'max_input_channels': 1, 'max_output_channels': 0},
    ]

    class InputOnlySoundDevice:
        @staticmethod
        def query_devices(kind=None):
            if kind == 'input':
                return fake_devices[0]
            if kind == 'output':
                raise RuntimeError('Error querying device -1')
            return fake_devices

    monkeypatch.setattr(device_manager, 'sd', InputOnlySoundDevice)
    dm = object.__new__(device_manager.DeviceManager)
    assert dm._get_default_devices_macos() == {'default_input': 0, 'default_output': -1}
