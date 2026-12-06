"""Tests for Windows managed and Store system-toolkit CUDA DLL loading."""

from __future__ import annotations

import os
from pathlib import Path
import sys
import types

import pytest

from backend.transcription import nvidia_dll_loader, parakeet_bootstrap, windows_cuda


def _make_fake_kernel32(calls: list[int], return_value: int = 1):
    class FakeKernel32:
        def SetDefaultDllDirectories(self, flags: int) -> int:
            calls.append(flags)
            return return_value

    return FakeKernel32()


def test_configure_system_cuda_sets_0x1800_and_adds_verified_dirs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    cuda_bin = tmp_path / "CUDA" / "v12.8" / "bin"
    cudnn_bin = tmp_path / "CUDNN" / "v9.10" / "bin" / "12.8"
    cuda_bin.mkdir(parents=True)
    cudnn_bin.mkdir(parents=True)

    dll_flag_calls: list[int] = []
    added_dirs: list[str] = []
    monkeypatch.setattr(windows_cuda, "_DLL_DIRECTORY_HANDLES", [])
    monkeypatch.setattr(
        windows_cuda.ctypes,
        "WinDLL",
        lambda name, **kw: _make_fake_kernel32(dll_flag_calls) if name == "kernel32.dll" else None,
        raising=False,
    )
    monkeypatch.setattr(
        windows_cuda.os,
        "add_dll_directory",
        lambda directory: added_dirs.append(directory) or f"handle:{directory}",
        raising=False,
    )

    registered = windows_cuda.configure_system_cuda(f"{cuda_bin};{cudnn_bin};{cuda_bin}")

    assert dll_flag_calls == [0x1800]
    assert registered == [str(cuda_bin), str(cudnn_bin)]
    assert added_dirs == [str(cuda_bin), str(cudnn_bin)]
    assert len(windows_cuda._DLL_DIRECTORY_HANDLES) == 2


@pytest.mark.parametrize(
    "bad_input",
    [
        "",
        [],
        "relative/cuda/bin",
        "./bin",
        "../cuda/bin",
        "C:relative\\cuda",
        "\\Windows\\System32",
        "\\\\server\\share\\cuda",
        "//server/share/cuda",
        "/tmp/cuda/../evil",
        "/tmp/with\x00null",
    ],
)
def test_configure_system_cuda_rejects_unsafe_or_relative_paths_before_winapi(
    bad_input,
    monkeypatch: pytest.MonkeyPatch,
):
    dll_flag_calls: list[int] = []
    added_dirs: list[str] = []
    monkeypatch.setattr(
        windows_cuda.ctypes,
        "WinDLL",
        lambda name, **kw: _make_fake_kernel32(dll_flag_calls),
        raising=False,
    )
    monkeypatch.setattr(
        windows_cuda.os,
        "add_dll_directory",
        lambda directory: added_dirs.append(directory),
        raising=False,
    )

    with pytest.raises(ValueError):
        windows_cuda.configure_system_cuda(bad_input)

    assert dll_flag_calls == []
    assert added_dirs == []


def test_configure_system_cuda_rejects_missing_file_symlink_and_symlink_ancestor(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    real_dir = tmp_path / "real_cuda_bin"
    real_dir.mkdir()
    missing_dir = tmp_path / "missing_cuda_bin"
    regular_file = tmp_path / "not_a_dir.dll"
    regular_file.write_bytes(b"MZ")
    symlink_dir = tmp_path / "symlink_cuda_bin"
    symlink_dir.symlink_to(real_dir, target_is_directory=True)
    nested_under_symlink = symlink_dir / "nested"
    (real_dir / "nested").mkdir()

    dll_flag_calls: list[int] = []
    added_dirs: list[str] = []
    monkeypatch.setattr(
        windows_cuda.ctypes,
        "WinDLL",
        lambda name, **kw: _make_fake_kernel32(dll_flag_calls),
        raising=False,
    )
    monkeypatch.setattr(
        windows_cuda.os,
        "add_dll_directory",
        lambda directory: added_dirs.append(directory),
        raising=False,
    )

    for invalid_target in (missing_dir, regular_file, symlink_dir, nested_under_symlink):
        with pytest.raises(ValueError):
            windows_cuda.configure_system_cuda([str(real_dir), str(invalid_target)])

    assert dll_flag_calls == []
    assert added_dirs == []


def test_probe_system_cuda_loads_verified_dlls_and_ignores_symlinked_dll(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    cuda_bin = tmp_path / "cuda_bin"
    cudnn_bin = tmp_path / "cudnn_bin"
    cuda_bin.mkdir()
    cudnn_bin.mkdir()
    (cuda_bin / "cublasLt64_12.dll").write_bytes(b"MZ-lt")
    (cuda_bin / "cublas64_12.dll").write_bytes(b"MZ-cb")
    (cudnn_bin / "cudnn64_9.dll").write_bytes(b"MZ-cd")
    (cudnn_bin / "cudnn_ops64_9.dll").write_bytes(b"MZ-ops")

    loaded_dlls: list[str] = []
    dll_flag_calls: list[int] = []

    def fake_windll(name, **kw):
        if name == "kernel32.dll":
            return _make_fake_kernel32(dll_flag_calls)
        loaded_dlls.append(name)
        return object()

    fake_ct2 = types.SimpleNamespace(
        get_cuda_device_count=lambda: 1,
        get_supported_compute_types=lambda device: {"float16", "int8_float16"},
    )
    monkeypatch.setattr(windows_cuda, "_DLL_DIRECTORY_HANDLES", [])
    monkeypatch.setattr(windows_cuda.ctypes, "WinDLL", fake_windll, raising=False)
    monkeypatch.setattr(windows_cuda.os, "add_dll_directory", lambda d: f"h:{d}", raising=False)
    monkeypatch.setitem(sys.modules, "ctranslate2", fake_ct2)

    report = windows_cuda.probe_system_cuda([str(cuda_bin), str(cudnn_bin)])
    assert report["deviceAvailable"] is True
    assert report["runtimeLoadable"] is True
    assert report["statusCode"] == "ready"
    assert report["matchedProfile"] == "cuda12"
    assert report["mode"] == "system"
    assert dll_flag_calls == [0x1800]
    assert len(loaded_dlls) == 4

    # Replacing cudnn_ops64_9.dll with a symlink must fail closed as missing
    real_ops = tmp_path / "outside_cudnn_ops.dll"
    real_ops.write_bytes(b"MZ-outside-ops")
    (cudnn_bin / "cudnn_ops64_9.dll").unlink()
    (cudnn_bin / "cudnn_ops64_9.dll").symlink_to(real_ops)

    report_missing_ops = windows_cuda.probe_system_cuda([str(cuda_bin), str(cudnn_bin)])
    assert report_missing_ops["runtimeLoadable"] is False
    assert report_missing_ops["statusCode"] == "missingLibraries"
    assert report_missing_ops["missingLibraries"] == ["cudnn_ops64_9.dll"]

    # Replacing cudnn64_9.dll with a symlink must fail closed as missing
    real_cudnn = tmp_path / "outside_cudnn.dll"
    real_cudnn.write_bytes(b"MZ-outside")
    (cudnn_bin / "cudnn64_9.dll").unlink()
    (cudnn_bin / "cudnn64_9.dll").symlink_to(real_cudnn)

    report_missing = windows_cuda.probe_system_cuda([str(cuda_bin), str(cudnn_bin)])
    assert report_missing["runtimeLoadable"] is False
    assert report_missing["statusCode"] == "missingLibraries"
    assert report_missing["missingLibraries"] == ["cudnn64_9.dll", "cudnn_ops64_9.dll"]


def test_nvidia_dll_loader_routes_store_system_cuda_and_preserves_direct_managed_cuda(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    system_calls: list[str] = []
    managed_calls: list[tuple[str, str]] = []
    monkeypatch.setattr(nvidia_dll_loader.os, "name", "nt")
    monkeypatch.setattr(windows_cuda, "configure_system_cuda", lambda dirs: system_calls.append(dirs) or [])
    monkeypatch.setattr(windows_cuda, "configure_managed_cuda", lambda d, sha: managed_calls.append((d, sha)))

    # Store mode: AVANEVIS_WINDOWS_SYSTEM_CUDA_DIRS set, AVANEVIS_WINDOWS_CUDA_DIR unset
    monkeypatch.setenv("AVANEVIS_WINDOWS_CUDA_REQUIRED", "1")
    monkeypatch.delenv("AVANEVIS_WINDOWS_CUDA_DIR", raising=False)
    monkeypatch.setenv("AVANEVIS_WINDOWS_SYSTEM_CUDA_DIRS", str(tmp_path))
    nvidia_dll_loader.configure_whisper_cuda()
    assert system_calls == [str(tmp_path)]
    assert managed_calls == []

    # Direct mode: AVANEVIS_WINDOWS_CUDA_DIR set -> managed loader wins unchanged
    monkeypatch.setenv("AVANEVIS_WINDOWS_CUDA_DIR", str(tmp_path / "managed"))
    monkeypatch.setenv("AVANEVIS_WINDOWS_CUDNN_SHA256", "pinned-sha")
    nvidia_dll_loader.configure_whisper_cuda()
    assert managed_calls == [(str(tmp_path / "managed"), "pinned-sha")]


def test_parakeet_bootstrap_preloads_verified_system_cuda_dlls_in_store_mode(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    bundled_runtime = tmp_path / "parakeet_bundled"
    bundled_runtime.mkdir()
    sys_cuda = tmp_path / "sys_cuda"
    sys_cudnn = tmp_path / "sys_cudnn"
    sys_cuda.mkdir()
    sys_cudnn.mkdir()
    (sys_cuda / "cublas64_12.dll").write_bytes(b"MZ")
    (sys_cudnn / "cudnn64_9.dll").write_bytes(b"MZ")

    configured_calls: list[str] = []
    loaded: list[str] = []
    added: list[str] = []
    monkeypatch.setattr(parakeet_bootstrap, "_running_on_windows", lambda: True)
    monkeypatch.setattr(
        windows_cuda,
        "configure_system_cuda",
        lambda raw: configured_calls.append(raw) or [str(sys_cuda), str(sys_cudnn)],
    )
    monkeypatch.setenv("AVANEVIS_WINDOWS_SYSTEM_CUDA_DIRS", f"{sys_cuda};{sys_cudnn}")

    names = parakeet_bootstrap.preload_windows_cuda_dlls(
        str(bundled_runtime),
        loader=lambda dll_path: loaded.append(dll_path),
        add_directory=lambda directory: added.append(directory) or f"h:{directory}",
    )

    assert configured_calls == [f"{sys_cuda};{sys_cudnn}"]
    assert "cublas64_12.dll" in names
    assert "cudnn64_9.dll" in names
    assert str(sys_cuda / "cublas64_12.dll") in loaded
    assert str(sys_cudnn / "cudnn64_9.dll") in loaded
    # configure_system_cuda already registered sys_cuda and sys_cudnn; never double-register
    assert added == []


def test_parse_system_dll_dirs_splits_only_on_semicolon_for_single_windows_drive_paths():
    captured_errors: list[str] = []
    # Single Windows drive-relative path must NOT split on ':' on POSIX hosts
    with pytest.raises(ValueError) as exc_info:
        windows_cuda.parse_system_dll_dirs("C:relative\\cuda")
    captured_errors.append(str(exc_info.value))
    assert repr("C:relative\\cuda") in captured_errors[0]

    # Single Windows absolute drive path must NOT split into ['C', '\\CUDA\\v12.8\\bin']
    with pytest.raises(ValueError) as abs_exc_info:
        windows_cuda.parse_system_dll_dirs("C:\\CUDA\\v12.8\\bin")
    assert repr("C:\\CUDA\\v12.8\\bin") in str(abs_exc_info.value)


def test_reparse_check_allows_compact_os_wof_and_rejects_name_surrogate_junction(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    target_dir = tmp_path / "compact_cuda_bin"
    target_dir.mkdir()
    real_lstat = os.lstat

    def fake_lstat_wof(path_arg):
        st = real_lstat(path_arg)
        if Path(path_arg) == target_dir:
            return types.SimpleNamespace(
                st_mode=st.st_mode,
                st_reparse_tag=0x80000017,  # IO_REPARSE_TAG_WOF (CompactOS)
            )
        return st

    monkeypatch.setattr(windows_cuda.os, "lstat", fake_lstat_wof)
    assert windows_cuda.validate_system_dll_directory(str(target_dir)) == str(target_dir)

    def fake_lstat_junction(path_arg):
        st = real_lstat(path_arg)
        if Path(path_arg) == target_dir:
            return types.SimpleNamespace(
                st_mode=st.st_mode,
                st_reparse_tag=0xA0000003,  # IO_REPARSE_TAG_MOUNT_POINT (name-surrogate)
            )
        return st

    monkeypatch.setattr(windows_cuda.os, "lstat", fake_lstat_junction)
    with pytest.raises(ValueError, match="symbolic link or reparse point"):
        windows_cuda.validate_system_dll_directory(str(target_dir))


def test_parakeet_bootstrap_locks_down_store_mode_when_system_cuda_dirs_empty(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    bundled_runtime = tmp_path / "parakeet_bundled"
    bundled_runtime.mkdir()
    lock_calls: list[str] = []
    loaded: list[str] = []
    added: list[str] = []
    monkeypatch.setattr(parakeet_bootstrap, "_running_on_windows", lambda: True)
    monkeypatch.setattr(
        windows_cuda,
        "lock_down_default_dll_directories",
        lambda: lock_calls.append("locked"),
    )
    monkeypatch.delenv("AVANEVIS_WINDOWS_SYSTEM_CUDA_DIRS", raising=False)
    monkeypatch.setenv("AVANEVIS_WINDOWS_STORE_MODE", "1")

    names = parakeet_bootstrap.preload_windows_cuda_dlls(
        str(bundled_runtime),
        loader=lambda dll_path: loaded.append(dll_path),
        add_directory=lambda directory: added.append(directory),
    )

    assert lock_calls == ["locked"]
    assert names == []
    assert loaded == []
    assert added == []
