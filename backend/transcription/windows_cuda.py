"""Stage and load AvaNevis' managed Windows CUDA DLLs."""

from __future__ import annotations

import ctypes
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sys
import zipfile


_DLL_DIRECTORY_HANDLES = []
_SYSTEM32 = 0x00000800
_USER_DIRS = 0x00000400


def configure_managed_cuda(runtime_dir: str, dispatcher_sha256: str) -> None:
    """Keep the dynamic loader on System32 and explicitly registered directories."""
    if sys.implementation.cache_tag != "cpython-313":
        raise RuntimeError("Managed CUDA requires AvaNevis' Python 3.13 runtime.")
    if not runtime_dir or not Path(runtime_dir).is_absolute():
        raise RuntimeError("Managed CUDA was not admitted. Repair CUDA in Settings.")
    kernel32 = ctypes.WinDLL("kernel32.dll", use_last_error=True, winmode=_SYSTEM32)
    if not kernel32.SetDefaultDllDirectories(_SYSTEM32 | _USER_DIRS):
        raise ctypes.WinError(ctypes.get_last_error())
    _DLL_DIRECTORY_HANDLES.append(os.add_dll_directory(runtime_dir))

    # CTranslate2 loads its own cuDNN dispatcher by absolute path. Its runtime
    # components must match this exact build, so reject version drift early.
    if not dispatcher_sha256:
        raise RuntimeError("Managed CUDA cuDNN dispatcher hash is missing. Repair AvaNevis.")
    spec = importlib.util.find_spec("ctranslate2")
    if not spec or not spec.origin:
        raise RuntimeError("CTranslate2 is missing from the transcription runtime.")
    dispatcher = Path(spec.origin).parent / "cudnn64_9.dll"
    if not dispatcher.is_file():
        raise RuntimeError("CTranslate2 is missing its bundled cuDNN dispatcher. Repair AvaNevis.")
    with dispatcher.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != dispatcher_sha256:
            raise RuntimeError("CTranslate2 uses an incompatible cuDNN dispatcher. Repair AvaNevis.")


def extract_pinned_dlls(destination: Path, wheels: list[dict]) -> None:
    for wheel in wheels:
        with zipfile.ZipFile(wheel["filePath"]) as archive:
            for member in wheel["members"]:
                # The caller supplies paths from the immutable wheel catalog.
                # Write flat, exclusive destinations; never extract ZIP paths.
                name = Path(member).name
                if not name.lower().endswith(".dll"):
                    raise ValueError("Unexpected managed CUDA archive member.")
                with archive.open(member) as source, (destination / name).open("xb") as target:
                    shutil.copyfileobj(source, target, length=1024 * 1024)


def probe_managed_cuda() -> dict:
    runtime = os.environ["AVANEVIS_WINDOWS_CUDA_DIR"]
    configure_managed_cuda(runtime, os.environ["AVANEVIS_WINDOWS_CUDNN_SHA256"])
    for name in ("cublasLt64_12.dll", "cublas64_12.dll", "cudnn_ops64_9.dll"):
        ctypes.WinDLL(str(Path(runtime) / name))

    import ctranslate2

    device_available = ctranslate2.get_cuda_device_count() > 0
    runtime_loadable = device_available and "float16" in ctranslate2.get_supported_compute_types("cuda")
    return {
        "deviceAvailable": device_available,
        "runtimeLoadable": runtime_loadable,
        "statusCode": "ready" if runtime_loadable else "runtimeUnavailable",
        "matchedProfile": "cuda12" if runtime_loadable else "",
    }


def main() -> int:
    if sys.argv[1] == "extract":
        extract_pinned_dlls(Path(sys.argv[2]), json.loads(sys.argv[3]))
        return 0

    try:
        report = probe_managed_cuda()
    except Exception as error:
        report = {
            "deviceAvailable": False,
            "runtimeLoadable": False,
            "statusCode": "runtimeUnavailable",
            "error": f"Managed CUDA could not load. Check the NVIDIA driver or repair CUDA in Settings. {error}",
        }
    print(json.dumps(report), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
