"""Configure the isolated CUDA loader for admitted Windows Whisper jobs."""

from __future__ import annotations

import os


def configure_whisper_cuda() -> None:
    if os.name == "nt" and os.environ.get("AVANEVIS_WINDOWS_CUDA_REQUIRED") == "1":
        from .windows_cuda import configure_managed_cuda

        configure_managed_cuda(
            os.environ.get("AVANEVIS_WINDOWS_CUDA_DIR", ""),
            os.environ.get("AVANEVIS_WINDOWS_CUDNN_SHA256", ""),
        )
