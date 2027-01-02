"""Import isolation for a Parakeet child.

This module must stay importable without onnxruntime, mlx, or any add-on
site-packages. It prepares sys.path and rejects unsafe wheel entries.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import sysconfig
import zipfile
from pathlib import Path
from typing import Iterable, List, Optional, Sequence

from common.linux_maps import mapped_file_paths


_DISALLOWED_IMPORT_PARTS = {"site-packages", "dist-packages"}
# Tiny Identity graph used only to prove a CUDA session executes. It is not a model download.
_CUDA_PROBE_MODEL = bytes.fromhex(
    "08084202100d3a550a190a05696e70757412066f757470757422084964656e74697479"
    "120570726f62655a170a05696e707574120e0a0c080112080a0208010a02080462180a"
    "066f7574707574120e0a0c080112080a0208010a020804"
)
_DLL_DIR_HANDLES: List[object] = []
_REGISTERED_WINDOWS_DLL_DIRS: set[str] = set()
_PRELOADED_WINDOWS_PROCESS_KEYS: dict[tuple[str, str, bool], List[str]] = {}
# CUDA 13 (H-5): the consolidated NVIDIA wheels place every toolkit DLL under
# nvidia/cu13/bin/x86_64; cuDNN keeps nvidia/cudnn/bin. Dependents load after
# the libraries they require: nvJitLink, the runtime and cuBLASLt ahead of
# cuBLAS, NVRTC builtins ahead of NVRTC.
_WINDOWS_CUDA_DLLS = (
    ("nvidia", "cu13", "bin", "x86_64", "nvJitLink_130_0.dll"),
    ("nvidia", "cu13", "bin", "x86_64", "cudart64_13.dll"),
    ("nvidia", "cu13", "bin", "x86_64", "cublasLt64_13.dll"),
    ("nvidia", "cu13", "bin", "x86_64", "cublas64_13.dll"),
    ("nvidia", "cu13", "bin", "x86_64", "nvrtc-builtins64_135.dll"),
    ("nvidia", "cu13", "bin", "x86_64", "nvrtc64_130_0.dll"),
    ("nvidia", "cu13", "bin", "x86_64", "cufft64_12.dll"),
    ("nvidia", "cu13", "bin", "x86_64", "curand64_10.dll"),
    ("nvidia", "cudnn", "bin", "cudnn_engines_runtime_compiled64_9.dll"),
    ("nvidia", "cudnn", "bin", "cudnn_engines_precompiled64_9.dll"),
    ("nvidia", "cudnn", "bin", "cudnn_heuristic64_9.dll"),
    ("nvidia", "cudnn", "bin", "cudnn_ops64_9.dll"),
    ("nvidia", "cudnn", "bin", "cudnn_adv64_9.dll"),
    ("nvidia", "cudnn", "bin", "cudnn_graph64_9.dll"),
    ("nvidia", "cudnn", "bin", "cudnn_engines_tensor_ir64_9.dll"),
    ("nvidia", "cudnn", "bin", "cudnn_cnn64_9.dll"),
    ("nvidia", "cudnn", "bin", "cudnn_ext64_9.dll"),
    ("nvidia", "cudnn", "bin", "cudnn64_9.dll"),
)


def _is_disallowed_import_root(entry: str) -> bool:
    parts = [part for part in str(entry).replace("\\", "/").split("/") if part]
    return any(part in _DISALLOWED_IMPORT_PARTS for part in parts)


def read_pth_paths(pth_file: Path) -> List[str]:
    """Resolve embedded ``._pth`` entries beside that file, not the process cwd.

    ``import site`` is ignored. Enabling site would pull ambient site-packages
    back onto the path the ``_pth`` file is meant to control.
    """
    pth = Path(pth_file)
    root = pth.resolve().parent
    paths: List[str] = []
    for line in pth.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or stripped == "import site":
            continue
        candidate = Path(stripped)
        if candidate.is_absolute():
            paths.append(str(candidate))
        else:
            paths.append(str((root / candidate).resolve()))
    return paths


def positive_stdlib_paths(*, executable: Optional[str] = None) -> List[str]:
    """Return standard-library roots only.

    Ambient ``sys.path`` entries are not filtered by name. ``dist-packages`` and
    other non-stdlib directories stay off the path because they are never added.
    """
    found: List[str] = []

    def add(entry: Optional[str]) -> None:
        if not entry:
            return
        text = str(entry)
        if text in found or _is_disallowed_import_root(text):
            return
        found.append(text)

    for key in ("stdlib", "platstdlib"):
        add(sysconfig.get_path(key))
    stdlib = sysconfig.get_path("stdlib")
    if stdlib:
        dynload = Path(stdlib) / "lib-dynload"
        if dynload.is_dir():
            add(str(dynload))
        # Windows keeps _ctypes.pyd and the other stdlib extensions in DLLs,
        # beside the prefix, not inside Lib. -S does not add that directory.
        windows_dlls = Path(stdlib).parent / "DLLs"
        if (windows_dlls / "_ctypes.pyd").is_file():
            add(str(windows_dlls))
    exe = Path(executable or sys.executable).resolve()
    if (exe.parent / "_ctypes.pyd").is_file():
        add(str(exe.parent))
    if (exe.parent / "DLLs" / "_ctypes.pyd").is_file():
        add(str(exe.parent / "DLLs"))
    bundled_zip = exe.parent / f"python{sys.version_info.major}{sys.version_info.minor}.zip"
    if bundled_zip.is_file():
        add(str(bundled_zip))
    return found


def build_isolated_sys_path(
    *,
    runtime_dir: str,
    backend_dir: str,
    pth_file: Optional[str] = None,
    current_path: Optional[Sequence[str]] = None,
    ambient_pythonpath: str = "",
    stdlib_paths: Optional[Sequence[str]] = None,
    executable: Optional[str] = None,
    bundled_site_packages: Optional[str] = None,
) -> List[str]:
    """Return the only import roots a Parakeet child may use.

    A Windows ``python314._pth`` file contributes its listed roots. Standard
    library directories are added by identity. ``current_path`` is accepted so
    older callers keep working, and it is not an allowlist: ambient modules,
    ``site-packages``, and ``dist-packages`` are never copied in.
    ``bundled_site_packages`` is only included when explicitly provided for the
    CPU adapter so it can import the app's bundled CPU ONNX Runtime and NumPy.
    """
    del current_path
    runtime = str(Path(runtime_dir).resolve())
    backend = str(Path(backend_dir).resolve())
    ordered: List[str] = []

    def add(entry: str) -> None:
        if entry and entry not in ordered and not _is_disallowed_import_root(entry):
            ordered.append(entry)

    add(runtime)
    add(backend)
    if bundled_site_packages:
        bundled = str(Path(bundled_site_packages).resolve())
        if bundled and bundled not in ordered:
            ordered.append(bundled)
    if pth_file:
        for entry in read_pth_paths(Path(pth_file)):
            add(entry)
    discovered = list(stdlib_paths) if stdlib_paths is not None else positive_stdlib_paths(executable=executable)
    for entry in discovered:
        add(str(entry))
    blocked = set(_ambient_entries(ambient_pythonpath))
    for entry in list(blocked):
        try:
            blocked.add(str(Path(entry).resolve()))
        except OSError:
            continue
    return [entry for entry in ordered if entry not in blocked]


def _ambient_entries(ambient_pythonpath: str) -> set[str]:
    if not ambient_pythonpath:
        return set()
    return {entry for entry in ambient_pythonpath.split(os.pathsep) if entry}


def _module_locations(module: object) -> List[str]:
    locations: List[str] = []
    file_name = getattr(module, "__file__", None)
    if isinstance(file_name, str) and file_name:
        locations.append(file_name)
    module_path = getattr(module, "__path__", None)
    if module_path:
        for entry in list(module_path):
            if isinstance(entry, str) and entry:
                locations.append(entry)
    return locations


def _location_is_allowed(
    location: str,
    allowed_roots: Sequence[str],
    explicit_roots: Sequence[str] = (),
) -> bool:
    try:
        resolved = str(Path(location).resolve())
    except OSError:
        return False
    for root in explicit_roots:
        if not root:
            continue
        prefix = root if root.endswith(".zip") else root + os.sep
        if resolved == root or resolved.startswith(prefix):
            return True
    if _is_disallowed_import_root(location) or _is_disallowed_import_root(resolved):
        return False
    for root in allowed_roots:
        if not root:
            continue
        prefix = root if root.endswith(".zip") else root + os.sep
        if resolved == root or resolved.startswith(prefix):
            return True
    return False


def discard_ambient_modules(
    allowed_roots: Sequence[str],
    explicit_roots: Sequence[str] = (),
) -> None:
    """Drop modules imported before isolation, so later imports cannot reuse them.

    Builtins and frozen modules have no file and stay. Everything else must live
    under an allowed root and must not be a site-packages or dist-packages path
    unless explicitly permitted via ``explicit_roots``.
    """
    allowed = [str(Path(root).resolve()) if root and not str(root).endswith(".zip") else str(root)
               for root in allowed_roots if root]
    explicit = [str(Path(root).resolve()) if root and not str(root).endswith(".zip") else str(root)
                for root in explicit_roots if root]
    for name in list(sys.modules):
        module = sys.modules.get(name)
        if module is None:
            continue
        locations = _module_locations(module)
        if not locations:
            continue
        if any(not _location_is_allowed(location, allowed, explicit) for location in locations):
            sys.modules.pop(name, None)


def apply_isolated_path(paths: Iterable[str]) -> None:
    sys.path[:] = list(paths)


def assert_device(actual: str, expected: str) -> None:
    if str(actual or "").strip().lower() in {"", "cpu"} or str(actual).strip().lower() != str(expected).strip().lower():
        raise SystemExit("PARAKEET_GPU_UNAVAILABLE")


def _unavailable_device() -> dict:
    return {"device": "cpu", "deviceAvailable": False}


def _running_on_windows() -> bool:
    return os.name == "nt"


def preload_windows_cuda_dlls(runtime_dir: str, *, loader=None, add_directory=None) -> List[str]:
    """Load pinned NVIDIA DLLs before ONNX Runtime imports its CUDA provider.

    ``os.add_dll_directory`` is not enough: the provider loads dependencies with
    a search that does not see those directories unless the DLLs are already
    mapped. Missing files are skipped so a partial tree still fails closed in
    the CUDA session check.
    """
    if not _running_on_windows():
        return []
    import ctypes

    if __package__:
        from .windows_cuda import (
            configure_system_cuda,
            is_verified_regular_file,
            lock_down_default_dll_directories,
        )
    else:
        from transcription.windows_cuda import (
            configure_system_cuda,
            is_verified_regular_file,
            lock_down_default_dll_directories,
        )

    system_dirs_raw = os.environ.get("AVANEVIS_WINDOWS_SYSTEM_CUDA_DIRS", "").strip()
    store_mode = os.environ.get("AVANEVIS_WINDOWS_STORE_MODE", "").strip() == "1"
    cache_key = (str(runtime_dir or ""), system_dirs_raw, store_mode)
    if loader is None and add_directory is None and cache_key in _PRELOADED_WINDOWS_PROCESS_KEYS:
        return list(_PRELOADED_WINDOWS_PROCESS_KEYS[cache_key])

    root = Path(runtime_dir) if runtime_dir else None
    # Decision C1: one source per process. Decide whether the pinned runtime
    # carries NVIDIA DLLs BEFORE registering system CUDA directories so both
    # sources are never on the process DLL search path together.
    use_runtime = root is not None and any(
        is_verified_regular_file(root.joinpath(*parts)) for parts in _WINDOWS_CUDA_DLLS
    )
    verified_system_dirs: List[str] = []
    if use_runtime:
        lock_down_default_dll_directories()
    elif system_dirs_raw:
        verified_system_dirs = configure_system_cuda(system_dirs_raw)
    elif store_mode:
        # Store fail-closed isolation: lock down DLL search even when no CUDA 13 + cuDNN 9
        # toolkit dirs are present, preventing CWD/ambient PATH DLL loading.
        lock_down_default_dll_directories()
        if loader is None and add_directory is None:
            _PRELOADED_WINDOWS_PROCESS_KEYS[cache_key] = []
        return []

    if not use_runtime and not verified_system_dirs:
        return []

    add_dir = add_directory if add_directory is not None else getattr(os, "add_dll_directory", None)
    load = loader or (lambda dll_path: ctypes.WinDLL(dll_path))
    loaded: List[str] = []
    seen_dirs = {os.path.normcase(os.path.normpath(d)) for d in verified_system_dirs}
    if add_directory is None:
        seen_dirs.update(_REGISTERED_WINDOWS_DLL_DIRS)
    for parts in _WINDOWS_CUDA_DLLS:
        dll = None
        if use_runtime:
            candidate = root.joinpath(*parts)
            if is_verified_regular_file(candidate):
                dll = candidate
        else:
            dll_name = parts[-1]
            for sys_dir in verified_system_dirs:
                candidate = Path(sys_dir) / dll_name
                if is_verified_regular_file(candidate):
                    dll = candidate
                    break
        if dll is None:
            continue
        directory = str(dll.parent)
        dir_key = os.path.normcase(os.path.normpath(directory))
        if add_dir is not None and dir_key not in seen_dirs:
            seen_dirs.add(dir_key)
            if add_directory is None:
                _REGISTERED_WINDOWS_DLL_DIRS.add(dir_key)
            try:
                handle = add_dir(directory)
            except OSError:
                handle = None
            if handle is not None:
                _DLL_DIR_HANDLES.append(handle)
        try:
            load(str(dll))
        except OSError as exc:
            if getattr(exc, "winerror", None) == 206:
                print(
                    f"[parakeet-bootstrap] WinError 206 (MAX_PATH, {len(str(dll))} chars) loading {dll.name}",
                    file=sys.stderr,
                )
            continue
        loaded.append(dll.name)
    if loader is None and add_directory is None:
        _PRELOADED_WINDOWS_PROCESS_KEYS[cache_key] = list(loaded)
    return loaded


def _retain_windows_dll_directories(runtime_dir: str) -> None:
    if os.name != "nt" or not hasattr(os, "add_dll_directory") or not runtime_dir:
        return
    root = Path(runtime_dir).resolve()
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        current = Path(dirpath)
        dirnames[:] = [name for name in dirnames if not (current / name).is_symlink()]
        if not any(name.lower().endswith(".dll") for name in filenames):
            continue
        dir_key = os.path.normcase(os.path.normpath(dirpath))
        if dir_key in _REGISTERED_WINDOWS_DLL_DIRS:
            continue
        try:
            _DLL_DIR_HANDLES.append(os.add_dll_directory(dirpath))
            _REGISTERED_WINDOWS_DLL_DIRS.add(dir_key)
        except OSError:
            continue


# Linux NVIDIA user-space libraries that must come from the pinned CUDA 13
# runtime. The driver (libcuda.so.1, libnvidia-*) is the only system source.
_LINUX_CUDA_LIBRARY = re.compile(
    r"^lib(?:cudart|cublas|cublasLt|cufft|cufftw|curand|nvrtc|nvrtc-builtins|nvJitLink|nvblas|cudnn[a-z_]*)\.so(?:\.[0-9]+)*$"
)
_LINUX_CUDA_EXPECTED_MAJOR = "13"


def linux_cuda_library_violations(allowed_root: str, maps_text: str) -> List[str]:
    """Return mapped NVIDIA user-space libraries outside ``allowed_root`` or not CUDA 13.

    cuDNN keeps its own ``.so.9`` major; cuFFT and cuRAND keep theirs but must
    still load from the pinned tree.
    """
    root = os.path.realpath(allowed_root) if allowed_root else ""
    violations: List[str] = []
    seen = set()
    for mapped in mapped_file_paths(maps_text):
        name = os.path.basename(mapped)
        if mapped in seen or not _LINUX_CUDA_LIBRARY.match(name):
            continue
        seen.add(mapped)
        real = os.path.realpath(mapped)
        inside = bool(root) and (real == root or real.startswith(root + os.sep))
        cuda_toolkit = name.startswith(("libcudart", "libcublas", "libnvrtc", "libnvJitLink", "libnvblas"))
        wrong_major = cuda_toolkit and not re.search(r"\.so\." + _LINUX_CUDA_EXPECTED_MAJOR + r"(?:\.|$)", name)
        if not inside or wrong_major:
            violations.append(mapped)
    return violations


def verify_linux_cuda_library_sources(allowed_root: str, *, maps_path: str = "/proc/self/maps") -> None:
    """Fail closed unless every mapped CUDA/cuDNN library comes from the pinned tree."""
    if not sys.platform.startswith("linux"):
        return
    with open(maps_path, "r", encoding="utf-8", errors="replace") as handle:
        maps_text = handle.read()
    violations = linux_cuda_library_violations(allowed_root, maps_text)
    if violations:
        raise RuntimeError("PARAKEET_GPU_UNAVAILABLE: CUDA libraries loaded from outside the pinned runtime: "
                           + ", ".join(sorted(violations)[:5]))


def pinned_runtime_root(ort_module) -> str:
    """The pinned Parakeet runtime root is the directory holding onnxruntime/."""
    return str(Path(ort_module.__file__).resolve().parent.parent)


def probe_cuda_device(
    runtime_dir: str = "",
    *,
    ort_module=None,
    array_module=None,
) -> dict:
    """Run a CUDA session inside this interpreter. Provider lists are not enough."""
    try:
        _retain_windows_dll_directories(runtime_dir)
        preload_windows_cuda_dlls(runtime_dir)
        ort = ort_module
        if ort is None:
            import onnxruntime as ort  # type: ignore
        numpy = array_module
        if numpy is None:
            import numpy as numpy  # type: ignore
    except Exception:
        return _unavailable_device()
    try:
        if "CUDAExecutionProvider" not in list(ort.get_available_providers()):
            return _unavailable_device()
        session = ort.InferenceSession(_CUDA_PROBE_MODEL, providers=["CUDAExecutionProvider"])
        providers = list(session.get_providers())
        if not providers or providers[0] != "CUDAExecutionProvider":
            return _unavailable_device()
        output = session.run(None, {"input": numpy.ones((1, 4), dtype=numpy.float32)})
        if not output:
            return _unavailable_device()
        if getattr(ort, "__file__", None):
            verify_linux_cuda_library_sources(pinned_runtime_root(ort))
        return {"device": "cuda", "deviceAvailable": True}
    except Exception:
        return _unavailable_device()


def probe_metal_device(*, mlx_core=None) -> dict:
    """Require Metal to be available and to evaluate a GPU operation."""
    try:
        mx = mlx_core
        if mx is None:
            import mlx.core as mx  # type: ignore
        if not mx.metal.is_available():
            return _unavailable_device()
        mx.set_default_device(mx.gpu)
        value = mx.ones((2, 2))
        result = value.sum()
        mx.eval(result)
        if float(result) != 4.0:
            return _unavailable_device()
        return {"device": "metal", "deviceAvailable": True}
    except Exception:
        return _unavailable_device()


def probe_cpu_device(
    *,
    ort_module=None,
    array_module=None,
    asr_module=None,
) -> dict:
    """Verify onnx_asr and bundled CPU onnxruntime execute an Identity graph."""
    os.environ["ORT_DISABLE_TELEMETRY"] = "1"
    os.environ["ORT_RUNNING_UNIT_TESTS"] = "1"
    try:
        ort = ort_module
        if ort is None:
            import onnxruntime as ort  # type: ignore
        numpy = array_module
        if numpy is None:
            import numpy as numpy  # type: ignore
        asr = asr_module
        if asr is None:
            import onnx_asr as asr  # type: ignore
        del asr
    except Exception:
        return _unavailable_device()
    try:
        if "CPUExecutionProvider" not in list(ort.get_available_providers()):
            return _unavailable_device()
        session = ort.InferenceSession(_CUDA_PROBE_MODEL, providers=["CPUExecutionProvider"])
        providers = list(session.get_providers())
        if not providers or providers[0] != "CPUExecutionProvider":
            return _unavailable_device()
        output = session.run(None, {"input": numpy.ones((1, 4), dtype=numpy.float32)})
        if not output:
            return _unavailable_device()
        return {"device": "cpu", "deviceAvailable": True}
    except Exception:
        return _unavailable_device()


def probe_device(expected: str, runtime_dir: str = "") -> dict:
    kind = str(expected or "").strip().lower()
    if kind == "cuda":
        return probe_cuda_device(runtime_dir)
    if kind == "metal":
        return probe_metal_device()
    if kind == "cpu":
        return probe_cpu_device()
    return _unavailable_device()


def _is_unsafe_zip_name(name: str) -> bool:
    normalized = name.replace("\\", "/")
    if normalized.startswith("/") or normalized.startswith("../") or "/../" in f"/{normalized}/":
        return True
    parts = [part for part in normalized.split("/") if part not in ("", ".")]
    return ".." in parts or any(part.endswith(":") for part in parts)


def safe_extract_wheel(wheel_path: Path, destination: Path) -> None:
    """Extract a wheel zip, rejecting absolute paths, parent segments, and links."""
    destination.mkdir(parents=True, exist_ok=True)
    root = destination.resolve()
    with zipfile.ZipFile(wheel_path) as archive:
        for info in archive.infolist():
            if _is_unsafe_zip_name(info.filename):
                raise SystemExit("UNSAFE_ARCHIVE")
            mode = (info.external_attr >> 16) & 0xFFFF
            if mode and (mode & 0xF000) == 0xA000:
                raise SystemExit("UNSAFE_ARCHIVE")
            target = (root / info.filename).resolve()
            if target != root and root not in target.parents:
                raise SystemExit("UNSAFE_ARCHIVE")
        archive.extractall(root)


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Parakeet import isolation")
    parser.add_argument("--runtime", required=True)
    parser.add_argument("--backend", required=True)
    parser.add_argument("--pth", default="")
    parser.add_argument("--bundled-site-packages", default="")
    parser.add_argument("--ambient-pythonpath", default="")
    parser.add_argument("--expect-device", default="")
    parser.add_argument("--actual-device", default="")
    parser.add_argument("--probe-device", default="")
    parser.add_argument("--probe-cpu", action="store_true")
    parser.add_argument("--run-module", default="")
    parser.add_argument("--module-args", nargs=argparse.REMAINDER, default=[])
    parser.add_argument("--extract-wheel", default="")
    parser.add_argument("--extract-dest", default="")
    args = parser.parse_args(argv)

    explicit_roots = [args.bundled_site_packages] if args.bundled_site_packages else []
    paths = build_isolated_sys_path(
        runtime_dir=args.runtime,
        backend_dir=args.backend,
        pth_file=args.pth or None,
        ambient_pythonpath=args.ambient_pythonpath,
        bundled_site_packages=args.bundled_site_packages or None,
    )
    discard_ambient_modules(paths, explicit_roots=explicit_roots)
    apply_isolated_path(paths)
    if os.name == "nt" and args.runtime and (args.probe_device or args.probe_cpu or args.run_module):
        preload_windows_cuda_dlls(args.runtime)
    if args.extract_wheel:
        safe_extract_wheel(Path(args.extract_wheel), Path(args.extract_dest or args.runtime))
        return 0
    if args.probe_cpu:
        sys.stdout.write(json.dumps(probe_cpu_device()) + "\n")
        return 0
    if args.probe_device:
        sys.stdout.write(json.dumps(probe_device(args.probe_device, args.runtime)) + "\n")
        return 0
    if args.run_module:
        if args.run_module == "transcription.parakeet_transcriber":
            from transcription.parakeet_transcriber import main as run_module
        elif args.run_module == "transcription.parakeet_start_copy":
            from transcription.parakeet_start_copy import main as run_module
        else:
            raise SystemExit("INVALID_PARAKEET_MODULE")
        return run_module(args.module_args)
    if args.expect_device:
        assert_device(args.actual_device, args.expect_device)
    sys.stdout.write("\n".join(paths) + "\n")
    return 0


if __name__ == "__main__":
    from common.app_watch import end_with_app
    from common.process_priority import lower_process_priority
    end_with_app()
    lower_process_priority()
    raise SystemExit(main())
