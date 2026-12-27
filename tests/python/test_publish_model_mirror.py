"""`publish-model-mirror.py --verify` asks the published copy every time (16a-6)."""
import hashlib
import importlib.util
import io
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "publish-model-mirror.py"


@pytest.fixture
def mirror(monkeypatch, tmp_path):
    spec = importlib.util.spec_from_file_location("publish_model_mirror", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    content = b"weights"
    pin = {"path": "nested/model.bin", "sizeBytes": len(content), "sha256": hashlib.sha256(content).hexdigest()}
    monkeypatch.setattr(module, "pinned_files", lambda *_: [pin])
    monkeypatch.setattr(sys, "argv", [str(SCRIPT), "--cache", str(tmp_path), "--only", "silero-vad-onnx", "--verify"])
    return module, content


def test_verify_downloads_again_and_leaves_no_copy(mirror, monkeypatch, tmp_path):
    module, content = mirror
    asked = []
    monkeypatch.setattr(module.urllib.request, "urlopen", lambda url, timeout: asked.append(url) or io.BytesIO(content))
    assert module.main() == 0
    assert module.main() == 0
    assert len(asked) == 2
    assert list(tmp_path.iterdir()) == []


def test_verify_fails_when_the_published_copy_is_gone(mirror, monkeypatch):
    module, content = mirror
    monkeypatch.setattr(module.urllib.request, "urlopen", lambda url, timeout: io.BytesIO(content))
    assert module.main() == 0

    def gone(url, timeout):
        raise OSError("HTTP 404")

    monkeypatch.setattr(module.urllib.request, "urlopen", gone)
    with pytest.raises(OSError, match="404"):
        module.main()


def test_verify_refuses_other_bytes(mirror, monkeypatch):
    module, _ = mirror
    monkeypatch.setattr(module.urllib.request, "urlopen", lambda url, timeout: io.BytesIO(b"changed"))
    with pytest.raises(SystemExit, match="Checksum mismatch"):
        module.main()
