"""CUDA probe and Windows CUDA loader helpers (managed runtime status; H-4 owns removal)."""

import json
import os
import subprocess

import pytest

from backend.transcription.cuda_probe import (
    NvidiaSmiProbeError,
    build_probe_report,
    find_unsupported_runtime_profiles,
    probe_nvidia_smi_devices,
)
from backend.transcription import nvidia_dll_loader


def test_cuda_probe_detects_unsupported_newer_runtime(tmp_path):
    cuda13_bin = tmp_path / 'cuda13-bin'
    cuda13_bin.mkdir()
    (cuda13_bin / 'cublas64_13.dll').write_text('dll')

    report = build_probe_report(
        profiles=[{
            'id': 'cuda12',
            'requiredDlls': ['cublas64_12.dll', 'cublasLt64_12.dll', 'cudnn64_9.dll'],
        }],
        supported_profiles=['cuda12'],
        unsupported_hints=[{
            'id': 'cuda13',
            'expectedDllPrefixes': ['cublas64_13', 'cublaslt64_13', 'cudnn64_9'],
        }],
        device_count_getter=lambda: 1,
        load_dll=lambda dll: (_ for _ in ()).throw(OSError(dll)),
        path_value=str(cuda13_bin),
    )

    assert report['deviceAvailable'] is True
    assert report['runtimeLoadable'] is False
    assert report['missingLibraries'] == ['cublas64_12.dll', 'cublasLt64_12.dll', 'cudnn64_9.dll']
    assert report['unsupportedDetectedProfiles'] == ['cuda13']
    assert report['installedProfile'] == 'cuda13'
    assert report['statusCode'] == 'unsupportedRuntimeMajor'


def test_cuda_probe_detects_linux_shared_library_runtime_major(tmp_path):
    cuda13_lib = tmp_path / 'cuda13-lib'
    cuda13_lib.mkdir()
    (cuda13_lib / 'libcublas.so.13').write_text('shared object')

    report = build_probe_report(
        profiles=[{
            'id': 'cuda12',
            'requiredDlls': ['libcublas.so.12', 'libcublasLt.so.12', 'libcudnn.so.9'],
        }],
        supported_profiles=['cuda12'],
        unsupported_hints=[{
            'id': 'cuda13',
            'expectedDllPrefixes': ['libcublas.so.13'],
        }],
        device_count_getter=lambda: 1,
        load_dll=lambda library: (_ for _ in ()).throw(OSError(library)),
        path_value=str(cuda13_lib),
    )

    assert report['unsupportedDetectedProfiles'] == ['cuda13']
    assert report['statusCode'] == 'unsupportedRuntimeMajor'


def test_cuda_probe_reports_ready_supported_runtime():
    report = build_probe_report(
        profiles=[{
            'id': 'cuda12',
            'requiredDlls': ['cublas64_12.dll', 'cublasLt64_12.dll', 'cudnn64_9.dll'],
        }],
        supported_profiles=['cuda12'],
        unsupported_hints=[],
        device_count_getter=lambda: 1,
        load_dll=lambda dll: object(),
        path_value='',
    )

    assert report['deviceAvailable'] is True
    assert report['runtimeLoadable'] is True
    assert report['missingLibraries'] == []
    assert report['matchedProfile'] == 'cuda12'
    assert report['installedProfile'] == 'cuda12'
    assert report['statusCode'] == 'ready'


def test_cuda_probe_print_report_emits_single_json_object(capsys):
    from backend.transcription.cuda_probe import _print_report

    report = {
        'deviceAvailable': True,
        'runtimeLoadable': False,
        'missingLibraries': ['cublas64_12.dll'],
        'runtime': 'ctranslate2',
        'matchedProfile': '',
        'installedProfile': '',
        'unsupportedDetectedProfiles': [],
        'supportedProfiles': ['cuda12'],
        'recommendedInstallProfile': 'cuda12',
        'statusCode': 'missingLibraries',
        'error': 'line1\ndeviceAvailable:True',
    }
    _print_report(report)
    captured = capsys.readouterr()
    parsed = json.loads(captured.out.strip())
    assert parsed['deviceAvailable'] is True
    assert parsed['runtimeLoadable'] is False
    assert parsed['error'] == 'line1\ndeviceAvailable:True'
    assert '\n' not in captured.out.strip() or captured.out.count('{') == 1


def test_cuda_probe_prefers_ready_supported_runtime_even_with_cuda13_on_path(tmp_path):
    cuda13_bin = tmp_path / 'cuda13-bin'
    cuda13_bin.mkdir()
    (cuda13_bin / 'cublas64_13.dll').write_text('dll')

    report = build_probe_report(
        profiles=[{
            'id': 'cuda12',
            'requiredDlls': ['cublas64_12.dll', 'cublasLt64_12.dll', 'cudnn64_9.dll'],
        }],
        supported_profiles=['cuda12'],
        unsupported_hints=[{
            'id': 'cuda13',
            'expectedDllPrefixes': ['cublas64_13', 'cublaslt64_13'],
        }],
        device_count_getter=lambda: 1,
        load_dll=lambda dll: object(),
        path_value=str(cuda13_bin),
    )

    assert report['runtimeLoadable'] is True
    assert report['matchedProfile'] == 'cuda12'
    assert report['unsupportedDetectedProfiles'] == ['cuda13']
    assert report['installedProfile'] == 'cuda12'
    assert report['statusCode'] == 'ready'


class _FakeCompletedProcess:
    def __init__(self, returncode=0, stdout='', stderr=''):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


def test_nvidia_smi_probe_returns_structured_device_rows():
    devices = probe_nvidia_smi_devices(
        runner=lambda *args, **kwargs: _FakeCompletedProcess(
            stdout='NVIDIA GeForce RTX 4070, 610.57.04, 8.9\n',
        ),
    )
    assert devices == [{
        'name': 'NVIDIA GeForce RTX 4070',
        'driverVersion': '610.57.04',
        'computeCapability': '8.9',
    }]


def test_nvidia_smi_probe_classifies_missing_timeout_nonzero_and_malformed():
    with pytest.raises(NvidiaSmiProbeError, match='was not found') as missing:
        probe_nvidia_smi_devices(runner=lambda *args, **kwargs: (_ for _ in ()).throw(FileNotFoundError('nvidia-smi')))
    assert missing.value.kind == 'missing_executable'

    with pytest.raises(NvidiaSmiProbeError, match='timed out') as timed_out:
        probe_nvidia_smi_devices(
            runner=lambda *args, **kwargs: (_ for _ in ()).throw(
                subprocess.TimeoutExpired(cmd='nvidia-smi', timeout=10)
            ),
        )
    assert timed_out.value.kind == 'timeout'

    with pytest.raises(NvidiaSmiProbeError, match='exited with code 1') as nonzero:
        probe_nvidia_smi_devices(runner=lambda *args, **kwargs: _FakeCompletedProcess(returncode=1, stderr='driver'))
    assert nonzero.value.kind == 'nonzero_exit'

    with pytest.raises(NvidiaSmiProbeError, match='Unexpected nvidia-smi row') as malformed:
        probe_nvidia_smi_devices(
            runner=lambda *args, **kwargs: _FakeCompletedProcess(stdout='NVIDIA GeForce RTX 4070, 610.57.04\n'),
        )
    assert malformed.value.kind == 'malformed_output'


def test_cuda_probe_nvidia_smi_failures_override_status_to_probe_error():
    def raise_missing():
        raise NvidiaSmiProbeError('missing_executable', 'nvidia-smi was not found on PATH.')

    report = build_probe_report(
        profiles=[{'id': 'cuda12', 'requiredDlls': ['libcublas.so.12']}],
        supported_profiles=['cuda12'],
        unsupported_hints=[],
        device_count_getter=raise_missing,
        load_dll=lambda name: object(),
        path_value='',
        platform='linux',
    )
    assert report['statusCode'] == 'probeError'
    assert report['deviceAvailable'] is False
    assert 'nvidia-smi' in report['error']


def test_cuda_probe_ignores_ambient_path_when_library_search_dirs_are_empty(tmp_path, monkeypatch):
    cuda13_lib = tmp_path / 'cuda13-lib'
    cuda13_lib.mkdir()
    (cuda13_lib / 'libcublas.so.13').write_text('shared object')
    monkeypatch.setenv('PATH', str(cuda13_lib))

    report = build_probe_report(
        profiles=[{'id': 'cuda12', 'requiredDlls': ['libcublas.so.12']}],
        supported_profiles=['cuda12'],
        unsupported_hints=[{'id': 'cuda13', 'expectedDllPrefixes': ['libcublas.so.13']}],
        device_count_getter=lambda: 1,
        load_dll=lambda name: object(),
        path_value='',
        platform='linux',
    )
    assert report['unsupportedDetectedProfiles'] == []
    assert report['statusCode'] == 'ready'


def test_windows_cuda_loader_uses_only_the_explicitly_admitted_runtime(monkeypatch):
    from backend.transcription import windows_cuda

    calls = []
    monkeypatch.setattr(nvidia_dll_loader.os, "name", "nt")
    monkeypatch.setattr(windows_cuda, "configure_managed_cuda", lambda *args: calls.append(args))
    monkeypatch.setenv("PATH", "ambient-cuda")
    monkeypatch.setenv("AVANEVIS_WINDOWS_CUDA_DIR", "managed")
    monkeypatch.setenv("AVANEVIS_WINDOWS_CUDNN_SHA256", "digest")
    monkeypatch.delenv("AVANEVIS_WINDOWS_CUDA_REQUIRED", raising=False)

    nvidia_dll_loader.configure_whisper_cuda()
    assert calls == []

    monkeypatch.setenv("AVANEVIS_WINDOWS_CUDA_REQUIRED", "1")
    nvidia_dll_loader.configure_whisper_cuda()
    assert calls == [("managed", "digest")]
    assert os.environ["PATH"] == "ambient-cuda"


def test_windows_cuda_configure_managed_cuda_fails_cleanly_without_hash_or_dll(tmp_path, monkeypatch):
    from backend.transcription import windows_cuda

    runtime_dir = tmp_path / "cuda"
    runtime_dir.mkdir()
    monkeypatch.setattr(windows_cuda, "_DLL_DIRECTORY_HANDLES", [])
    monkeypatch.setattr(
        windows_cuda.ctypes,
        "WinDLL",
        lambda *a, **kw: type("K32", (), {"SetDefaultDllDirectories": staticmethod(lambda _flags: 1)})(),
        raising=False,
    )
    monkeypatch.setattr(windows_cuda.os, "add_dll_directory", lambda path: path, raising=False)
    with pytest.raises(RuntimeError, match="dispatcher hash is missing"):
        windows_cuda.configure_managed_cuda(str(runtime_dir), "")

    fake_ct2_dir = tmp_path / "ctranslate2"
    fake_ct2_dir.mkdir()
    monkeypatch.setattr(
        windows_cuda.importlib.util,
        "find_spec",
        lambda name: type("Spec", (), {"origin": str(fake_ct2_dir / "__init__.py")})(),
    )

    with pytest.raises(RuntimeError, match="missing its bundled cuDNN dispatcher"):
        windows_cuda.configure_managed_cuda(str(runtime_dir), "0" * 64)


def test_cuda_probe_unsupported_profile_search_dedupes_path_entries(tmp_path):
    cuda_bin = tmp_path / 'cuda-bin'
    cuda_bin.mkdir()
    (cuda_bin / 'cublasLt64_13.dll').write_text('dll')
    path_value = f'{cuda_bin}{os.pathsep}{cuda_bin}'

    detected = find_unsupported_runtime_profiles(
        [{'id': 'cuda13', 'expectedDllPrefixes': ['cublaslt64_13']}],
        path_value=path_value,
    )

    assert detected == ['cuda13']


def test_cuda_probe_unsupported_profile_ignores_shared_cudnn_runtime(tmp_path):
    cuda12_bin = tmp_path / 'cuda12-bin'
    cuda12_bin.mkdir()
    (cuda12_bin / 'cudnn64_9.dll').write_text('dll')

    detected = find_unsupported_runtime_profiles(
        [{'id': 'cuda13', 'expectedDllPrefixes': ['cublas64_13', 'cublaslt64_13']}],
        path_value=str(cuda12_bin),
    )

    assert detected == []


def test_cuda_probe_defaults_to_the_driver_device_count(monkeypatch):
    from backend.transcription import cuda_probe

    monkeypatch.setattr(cuda_probe, "_get_nvidia_smi_device_count", lambda: 2)
    report = build_probe_report(
        profiles=[{"id": "cuda12", "requiredDlls": ["libcublas.so.12"]}],
        supported_profiles=["cuda12"],
        unsupported_hints=[],
        load_dll=lambda name: object(),
        path_value="",
        platform="linux",
    )
    assert report["deviceAvailable"] is True
    assert report["statusCode"] == "ready"
