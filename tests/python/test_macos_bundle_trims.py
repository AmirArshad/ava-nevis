"""Regression checks for the packaged runtime after Whisper left (H-3)."""

import re
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[2]
PREPARE_RESOURCES = REPO_ROOT / 'build' / 'prepare-resources.js'
MACOS_BUILD_REQUIREMENTS = REPO_ROOT / 'requirements-macos-build.txt'
BACKEND = REPO_ROOT / 'backend'
RETIRED_MODULES = ('torch', 'mlx_whisper', 'faster_whisper', 'ctranslate2')
# The Windows managed Whisper CUDA runtime probes still import ctranslate2 and
# now fail closed; that runtime and its probes are removed in H-4.
H4_PENDING = {'backend/transcription/windows_cuda.py'}


def test_macos_build_pins_no_torch_or_whisper():
    pins = {
        line.split('==', 1)[0].strip().lower()
        for line in MACOS_BUILD_REQUIREMENTS.read_text(encoding='utf-8').splitlines()
        if line.strip() and not line.lstrip().startswith('#')
    }
    assert not pins & {'torch', 'mlx-whisper', 'faster-whisper', 'ctranslate2'}


def test_macos_packaged_python_asserts_retired_modules_are_absent():
    contents = PREPARE_RESOURCES.read_text(encoding='utf-8')
    for name in RETIRED_MODULES:
        assert f"'{name}'" in contents
    assert 'find_spec(n) is None' in contents


def test_backend_never_imports_retired_modules():
    pattern = re.compile(
        r'^\s*(?:import|from)\s+(' + '|'.join(RETIRED_MODULES) + r')\b',
        re.MULTILINE,
    )
    offenders = [
        str(path.relative_to(REPO_ROOT))
        for path in BACKEND.rglob('*.py')
        if pattern.search(path.read_text(encoding='utf-8'))
        and path.relative_to(REPO_ROOT).as_posix() not in H4_PENDING
    ]
    assert offenders == []
