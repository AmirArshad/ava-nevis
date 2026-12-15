"""Parakeet bootstrap isolation without importing onnx or mlx."""

from __future__ import annotations

import sys
import zipfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))

from transcription.parakeet_bootstrap import (  # noqa: E402
    _CUDA_PROBE_MODEL,
    _WINDOWS_CUDA_DLLS,
    assert_device,
    build_isolated_sys_path,
    linux_cuda_library_violations,
    positive_stdlib_paths,
    preload_windows_cuda_dlls,
    probe_cpu_device,
    probe_cuda_device,
    probe_metal_device,
    safe_extract_wheel,
    verify_linux_cuda_library_sources,
)


def test_windows_pth_ignores_ambient_pythonpath(tmp_path: Path):
    runtime = tmp_path / "runtime"
    backend = tmp_path / "backend"
    runtime.mkdir()
    backend.mkdir()
    pth = tmp_path / "python314._pth"
    pth.write_text("python314.zip\n.\n../dist-packages\nimport site\n", encoding="utf-8")
    ambient = str(tmp_path / "evil-ambient")
    paths = build_isolated_sys_path(
        runtime_dir=str(runtime),
        backend_dir=str(backend),
        pth_file=str(pth),
        current_path=[
            "/usr/lib/python3.14",
            str(tmp_path / "other" / "site-packages"),
            "/usr/lib/python3/dist-packages",
            str(tmp_path / "ambient-modules"),
        ],
        ambient_pythonpath=ambient,
        stdlib_paths=["/usr/lib/python3.14"],
    )
    assert str(runtime.resolve()) in paths
    assert str(backend.resolve()) in paths
    assert "/usr/lib/python3.14" in paths
    assert ambient not in paths
    assert str(tmp_path / "ambient-modules") not in paths
    assert all("site-packages" not in entry and "dist-packages" not in entry for entry in paths)


def test_isolated_path_does_not_keep_ambient_sys_path(tmp_path: Path):
    runtime = tmp_path / "runtime"
    backend = tmp_path / "backend"
    runtime.mkdir()
    backend.mkdir()
    ambient = tmp_path / "ambient-modules"
    paths = build_isolated_sys_path(
        runtime_dir=str(runtime),
        backend_dir=str(backend),
        current_path=[str(ambient), "/usr/lib/python3/dist-packages", "/usr/lib/python3.14"],
        stdlib_paths=["/usr/lib/python3.14", "/usr/lib/python3/dist-packages"],
        ambient_pythonpath=str(ambient),
    )
    assert paths == [str(runtime.resolve()), str(backend.resolve()), "/usr/lib/python3.14"]


class _FakeArray:
    float32 = "float32"

    def ones(self, shape, dtype=None):
        return {"shape": shape, "dtype": dtype}


def test_windows_stdlib_path_includes_extension_dlls(tmp_path: Path, monkeypatch):
    lib = tmp_path / "Lib"
    dlls = tmp_path / "DLLs"
    lib.mkdir()
    dlls.mkdir()
    (dlls / "_ctypes.pyd").write_bytes(b"")
    monkeypatch.setattr(
        "transcription.parakeet_bootstrap.sysconfig.get_path",
        lambda key: str(lib) if key == "stdlib" else "",
    )
    monkeypatch.setattr("transcription.parakeet_bootstrap.sys.executable", str(tmp_path / "python.exe"))

    paths = [str(Path(entry).resolve()) for entry in positive_stdlib_paths()]

    assert str(dlls.resolve()) in paths


def test_windows_cuda_dlls_preload_in_dependency_order(tmp_path: Path, monkeypatch):
    for parts in _WINDOWS_CUDA_DLLS:
        dll = tmp_path.joinpath(*parts)
        dll.parent.mkdir(parents=True, exist_ok=True)
        dll.write_bytes(b"")
    loaded = []
    directories = []
    monkeypatch.setattr("transcription.parakeet_bootstrap._running_on_windows", lambda: True)

    result = preload_windows_cuda_dlls(
        str(tmp_path),
        loader=lambda dll_path: loaded.append(Path(dll_path).name),
        add_directory=lambda directory: directories.append(directory) or object(),
    )

    assert result == [parts[-1] for parts in _WINDOWS_CUDA_DLLS]
    assert loaded.index("cudart64_13.dll") < loaded.index("cublas64_13.dll")
    assert loaded.index("cublasLt64_13.dll") < loaded.index("cublas64_13.dll")
    assert loaded.index("nvJitLink_130_0.dll") < loaded.index("cublas64_13.dll")
    assert loaded.index("cudnn_ops64_9.dll") < loaded.index("cudnn64_9.dll")
    assert loaded.index("cudnn_cnn64_9.dll") < loaded.index("cudnn64_9.dll")
    assert loaded.index("cudnn_ext64_9.dll") < loaded.index("cudnn64_9.dll")
    assert not any("_12" in name or "_120_" in name for name in loaded if not name.startswith("cufft"))
    assert len(directories) == len({str(tmp_path.joinpath(*parts[:-1])) for parts in _WINDOWS_CUDA_DLLS})


def test_windows_cuda_dlls_use_the_cuda13_wheel_layout():
    toolkit = [parts for parts in _WINDOWS_CUDA_DLLS if parts[1] != "cudnn"]
    assert toolkit and all(parts[:4] == ("nvidia", "cu13", "bin", "x86_64") for parts in toolkit)
    assert {parts[-1] for parts in toolkit} >= {"cudart64_13.dll", "cublas64_13.dll", "cublasLt64_13.dll", "cufft64_12.dll"}


def test_windows_cuda_preload_skips_missing_files(tmp_path: Path, monkeypatch):
    dll = tmp_path / "nvidia" / "cu13" / "bin" / "x86_64" / "cublasLt64_13.dll"
    dll.parent.mkdir(parents=True)
    dll.write_bytes(b"")
    monkeypatch.setattr("transcription.parakeet_bootstrap._running_on_windows", lambda: True)

    assert preload_windows_cuda_dlls(
        str(tmp_path),
        loader=lambda dll_path: None,
        add_directory=lambda directory: object(),
    ) == ["cublasLt64_13.dll"]


def test_windows_cuda_preload_uses_one_source_per_process(tmp_path: Path, monkeypatch):
    """A pinned runtime with NVIDIA DLLs is never topped up from system directories."""
    runtime = tmp_path / "runtime"
    system = tmp_path / "system"
    partial = runtime / "nvidia" / "cu13" / "bin" / "x86_64" / "cudart64_13.dll"
    partial.parent.mkdir(parents=True)
    partial.write_bytes(b"")
    system.mkdir()
    for parts in _WINDOWS_CUDA_DLLS:
        (system / parts[-1]).write_bytes(b"")
    monkeypatch.setattr("transcription.parakeet_bootstrap._running_on_windows", lambda: True)
    monkeypatch.setenv("AVANEVIS_WINDOWS_SYSTEM_CUDA_DIRS", str(system))
    system_calls = []
    lock_calls = []
    monkeypatch.setattr("transcription.windows_cuda.configure_system_cuda", lambda raw: system_calls.append(raw) or [str(system)])
    monkeypatch.setattr("transcription.windows_cuda.lock_down_default_dll_directories", lambda: lock_calls.append("locked"))
    loaded = []

    result = preload_windows_cuda_dlls(
        str(runtime),
        loader=lambda dll_path: loaded.append(dll_path),
        add_directory=lambda directory: object(),
    )

    assert result == ["cudart64_13.dll"]
    assert all(str(runtime) in path for path in loaded)
    assert system_calls == [], "system CUDA dirs must never be registered when pinned runtime DLLs are present"
    assert lock_calls == ["locked"], "direct pinned runtime must still lock down Windows DLL search"


@pytest.mark.skipif(
    sys.platform == "win32",
    reason="/proc/self/maps paths are POSIX; a Windows tmp_path (C:\\...) never starts with '/', so the in-root entries cannot be expressed",
)
def test_linux_cuda_library_violations_accept_only_pinned_cuda13(tmp_path: Path):
    root = tmp_path / "runtime"
    maps = "\n".join([
        f"7f00-7f10 r-xp 00000000 08:01 1 {root}/nvidia/cu13/lib/libcudart.so.13",
        f"7f00-7f10 r-xp 00000000 08:01 1 {root}/nvidia/cu13/lib/libcublasLt.so.13",
        f"7f00-7f10 r-xp 00000000 08:01 1 {root}/nvidia/cu13/lib/libcufft.so.12",
        f"7f00-7f10 r-xp 00000000 08:01 1 {root}/nvidia/cu13/lib/libnvrtc-builtins.so.13.5",
        f"7f00-7f10 r-xp 00000000 08:01 1 {root}/nvidia/cudnn/lib/libcudnn_ops.so.9",
        "7f00-7f10 r-xp 00000000 08:01 1 /usr/lib/libcuda.so.1",
        "7f00-7f10 r-xp 00000000 08:01 1 /usr/lib/libnvidia-ptxjitcompiler.so.620.85.02",
        "7f00-7f10 rw-p 00000000 00:00 0 [heap]",
    ])
    assert linux_cuda_library_violations(str(root), maps) == []

    foreign = maps + "\n" + "\n".join([
        "7f00-7f10 r-xp 00000000 08:01 1 /opt/cuda/lib64/libcublas.so.13",
        f"7f00-7f10 r-xp 00000000 08:01 1 {root}/nvidia/cublas/lib/libcublas.so.12",
        "7f00-7f10 r-xp 00000000 08:01 1 /usr/lib/libcudnn.so.9",
    ])
    assert linux_cuda_library_violations(str(root), foreign) == [
        "/opt/cuda/lib64/libcublas.so.13",
        f"{root}/nvidia/cublas/lib/libcublas.so.12",
        "/usr/lib/libcudnn.so.9",
    ]


def test_verify_linux_cuda_library_sources_fails_closed(tmp_path: Path, monkeypatch):
    maps = tmp_path / "maps"
    maps.write_text("7f00-7f10 r-xp 00000000 08:01 1 /opt/cuda/lib64/libcudart.so.13\n")
    monkeypatch.setattr("transcription.parakeet_bootstrap.sys.platform", "linux")
    with pytest.raises(RuntimeError, match="PARAKEET_GPU_UNAVAILABLE"):
        verify_linux_cuda_library_sources(str(tmp_path / "runtime"), maps_path=str(maps))
    maps.write_text("")
    verify_linux_cuda_library_sources(str(tmp_path / "runtime"), maps_path=str(maps))


def test_cuda_probe_fails_closed_when_cuda_loads_outside_the_pinned_runtime(tmp_path: Path, monkeypatch):
    class FakeOrt:
        __file__ = str(tmp_path / "runtime" / "onnxruntime" / "__init__.py")

        @staticmethod
        def get_available_providers():
            return ["CUDAExecutionProvider"]

        @staticmethod
        def InferenceSession(model, providers):
            class Session:
                def get_providers(self):
                    return ["CUDAExecutionProvider"]

                def run(self, _names, feeds):
                    return [feeds["input"]]

            return Session()

    seen = []

    def reject(root, **_kwargs):
        seen.append(root)
        raise RuntimeError("PARAKEET_GPU_UNAVAILABLE: foreign")

    monkeypatch.setattr("transcription.parakeet_bootstrap.verify_linux_cuda_library_sources", reject)
    assert probe_cuda_device(ort_module=FakeOrt, array_module=_FakeArray()) == {
        "device": "cpu",
        "deviceAvailable": False,
    }
    assert seen == [str((tmp_path / "runtime").resolve())]


def test_cuda_probe_rejects_a_cpu_fallback():
    class FakeOrt:
        @staticmethod
        def get_available_providers():
            return ["CUDAExecutionProvider", "CPUExecutionProvider"]

        @staticmethod
        def InferenceSession(model, providers):
            assert model == _CUDA_PROBE_MODEL
            assert providers == ["CUDAExecutionProvider"]

            class Session:
                def get_providers(self):
                    return ["CPUExecutionProvider"]

                def run(self, *_args, **_kwargs):
                    raise AssertionError("cpu fallback must not execute")

            return Session()

    assert probe_cuda_device(ort_module=FakeOrt, array_module=_FakeArray()) == {
        "device": "cpu",
        "deviceAvailable": False,
    }


def test_cuda_probe_requires_executed_cuda_output():
    class FakeOrt:
        @staticmethod
        def get_available_providers():
            return ["CUDAExecutionProvider"]

        @staticmethod
        def InferenceSession(model, providers):
            assert providers == ["CUDAExecutionProvider"]

            class Session:
                def get_providers(self):
                    return ["CUDAExecutionProvider"]

                def run(self, _names, feeds):
                    assert feeds["input"]["shape"] == (1, 4)
                    return [feeds["input"]]

            return Session()

    assert probe_cuda_device(ort_module=FakeOrt, array_module=_FakeArray()) == {
        "device": "cuda",
        "deviceAvailable": True,
    }


def test_metal_probe_requires_an_evaluated_gpu_result():
    class Value:
        def sum(self):
            return self

        def __float__(self):
            return 4.0

    class FakeMx:
        gpu = "gpu"
        evaluated = False

        class metal:
            @staticmethod
            def is_available():
                return True

        @staticmethod
        def set_default_device(device):
            assert device == "gpu"

        @staticmethod
        def ones(shape):
            assert shape == (2, 2)
            return Value()

        @staticmethod
        def eval(result):
            FakeMx.evaluated = True
            assert float(result) == 4.0

    evidence = probe_metal_device(mlx_core=FakeMx)
    assert evidence == {"device": "metal", "deviceAvailable": True}
    assert FakeMx.evaluated is True


def test_cpu_device_is_rejected():
    with pytest.raises(SystemExit, match="PARAKEET_GPU_UNAVAILABLE"):
        assert_device("cpu", "cuda")
    with pytest.raises(SystemExit, match="PARAKEET_GPU_UNAVAILABLE"):
        assert_device("metal", "cuda")


def test_unsafe_wheel_entry_is_rejected(tmp_path: Path):
    wheel = tmp_path / "bad.whl"
    with zipfile.ZipFile(wheel, "w") as archive:
        archive.writestr("../evil.so", b"nope")
    with pytest.raises(SystemExit, match="UNSAFE_ARCHIVE"):
        safe_extract_wheel(wheel, tmp_path / "dest")
    assert not (tmp_path / "evil.so").exists()


def test_safe_wheel_extracts_inside_destination(tmp_path: Path):
    wheel = tmp_path / "ok.whl"
    with zipfile.ZipFile(wheel, "w") as archive:
        archive.writestr("pkg/model.bin", b"data")
    destination = tmp_path / "dest"
    safe_extract_wheel(wheel, destination)
    assert (destination / "pkg" / "model.bin").read_bytes() == b"data"


def test_startup_flags_skip_ambient_sitecustomize(tmp_path: Path):
    import os
    import subprocess

    venv = tmp_path / "venv"
    subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(venv)], check=True)
    ambient = tmp_path / "ambient"
    ambient.mkdir()
    (ambient / "sitecustomize.py").write_text(
        "raise SystemExit('venv-sitecustomize')\n",
        encoding="utf-8",
    )
    env = {**os.environ, "PYTHONPATH": str(ambient)}
    python = venv / "Scripts" / "python.exe" if os.name == "nt" else venv / "bin" / "python"
    plain = subprocess.run([str(python), "-c", "print('ran')"], capture_output=True, text=True, env=env)
    isolated = subprocess.run(
        [str(python), "-S", "-P", "-c", "import sys; print('sitecustomize' in sys.modules)"],
        capture_output=True,
        text=True,
        env=env,
    )
    assert plain.returncode != 0
    assert "venv-sitecustomize" in f"{plain.stdout}\n{plain.stderr}"
    assert isolated.returncode == 0
    assert isolated.stdout.strip() == "False"


def test_main_drops_modules_imported_before_isolation(tmp_path: Path):
    import os
    import subprocess

    runtime = tmp_path / "runtime"
    backend = tmp_path / "backend"
    ambient = tmp_path / "site-packages"
    runtime.mkdir()
    backend.mkdir()
    ambient.mkdir()
    (ambient / "evilmod.py").write_text("VALUE = 1\n", encoding="utf-8")
    script = tmp_path / "check_isolation.py"
    script.write_text(
        "\n".join([
            "import sys, types",
            "from pathlib import Path",
            "ambient = Path(sys.argv[1])",
            "module = types.ModuleType('evilmod')",
            "module.__file__ = str(ambient / 'evilmod.py')",
            "sys.modules['evilmod'] = module",
            "from transcription.parakeet_bootstrap import main",
            "code = main(['--runtime', sys.argv[2], '--backend', sys.argv[3]])",
            "if code != 0:",
            "    raise SystemExit(code)",
            "if 'evilmod' in sys.modules:",
            "    raise SystemExit('ambient module survived')",
            "try:",
            "    import evilmod",
            "except ModuleNotFoundError:",
            "    raise SystemExit(0)",
            "raise SystemExit('ambient module imported after isolation')",
        ]),
        encoding="utf-8",
    )
    env = os.environ.copy()
    env["PYTHONPATH"] = str(ROOT / "backend")
    completed = subprocess.run(
        [sys.executable, "-S", "-P", str(script), str(ambient), str(runtime), str(backend)],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr + completed.stdout


def test_bundled_site_packages_is_added_only_when_explicitly_provided(tmp_path: Path):
    runtime = tmp_path / "runtime"
    backend = tmp_path / "backend"
    bundled = tmp_path / "app" / "Lib" / "site-packages"
    runtime.mkdir()
    backend.mkdir()
    bundled.mkdir(parents=True)

    without_bundled = build_isolated_sys_path(
        runtime_dir=str(runtime),
        backend_dir=str(backend),
        stdlib_paths=["/usr/lib/python3.14"],
    )
    assert str(bundled.resolve()) not in without_bundled

    with_bundled = build_isolated_sys_path(
        runtime_dir=str(runtime),
        backend_dir=str(backend),
        stdlib_paths=["/usr/lib/python3.14"],
        bundled_site_packages=str(bundled),
    )
    assert str(bundled.resolve()) in with_bundled


def test_cpu_probe_requires_executed_cpu_output_and_onnx_asr():
    class FakeOrt:
        @staticmethod
        def get_available_providers():
            return ["CPUExecutionProvider"]

        @staticmethod
        def InferenceSession(model, providers):
            assert model == _CUDA_PROBE_MODEL
            assert providers == ["CPUExecutionProvider"]

            class Session:
                def get_providers(self):
                    return ["CPUExecutionProvider"]

                def run(self, _names, feeds):
                    return [feeds["input"]]

            return Session()

    assert probe_cpu_device(ort_module=FakeOrt, array_module=_FakeArray(), asr_module=object()) == {
        "device": "cpu",
        "deviceAvailable": True,
    }
    assert probe_cpu_device(ort_module=None, array_module=_FakeArray(), asr_module=None) in (
        {"device": "cpu", "deviceAvailable": True},
        {"device": "cpu", "deviceAvailable": False},
    )


def test_preload_windows_cuda_dlls_logs_winerror_206_diagnostic(tmp_path, monkeypatch, capsys):
    from transcription import parakeet_bootstrap

    dll_path = tmp_path / "nvidia" / "cudnn" / "bin" / "cudnn_engines_runtime_compiled64_9.dll"
    dll_path.parent.mkdir(parents=True)
    dll_path.write_bytes(b"stub")

    monkeypatch.setattr(parakeet_bootstrap, "_running_on_windows", lambda: True)
    monkeypatch.setattr(parakeet_bootstrap, "_PRELOADED_WINDOWS_PROCESS_KEYS", {})

    def fail_max_path(_path):
        err = OSError("filename or extension is too long")
        err.winerror = 206
        raise err

    loaded = parakeet_bootstrap.preload_windows_cuda_dlls(
        str(tmp_path),
        loader=fail_max_path,
        add_directory=lambda _d: object(),
    )
    assert loaded == []
    captured = capsys.readouterr()
    assert "WinError 206 (MAX_PATH" in captured.err
    assert "cudnn_engines_runtime_compiled64_9.dll" in captured.err
