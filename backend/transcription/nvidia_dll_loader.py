"""Configure the isolated CUDA loader for admitted Windows Whisper jobs."""

from __future__ import annotations

import os


def configure_whisper_cuda() -> None:
    if os.name == "nt" and os.environ.get("AVANEVIS_WINDOWS_CUDA_REQUIRED") == "1":
        managed_dir = os.environ.get("AVANEVIS_WINDOWS_CUDA_DIR", "").strip()
        system_dirs = os.environ.get("AVANEVIS_WINDOWS_SYSTEM_CUDA_DIRS", "").strip()
        if system_dirs and not managed_dir:
            from .windows_cuda import configure_system_cuda

            configure_system_cuda(system_dirs)
            return

        from .windows_cuda import configure_managed_cuda

        configure_managed_cuda(
            os.environ.get("AVANEVIS_WINDOWS_CUDA_DIR", ""),
            os.environ.get("AVANEVIS_WINDOWS_CUDNN_SHA256", ""),
        )
