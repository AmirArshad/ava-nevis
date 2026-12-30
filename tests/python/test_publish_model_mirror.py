"""`publish-model-mirror.py --verify` asks the published copy every time (16a-6)."""
import hashlib
import importlib.util
import io
import json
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


def load_script():
    spec = importlib.util.spec_from_file_location("publish_model_mirror_unpatched", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_the_tinyasr_copy_holds_every_gzip_of_the_lock_and_names_the_licences():
    module = load_script()
    lock = json.loads((SCRIPT.parents[1] / "build" / "tinyasr" / "tinyasr-models.lock.json").read_text("utf-8"))
    entry = next(item for item in json.loads(module.MIRRORS.read_text("utf-8"))["mirrors"]
                 if item["upstreamRepository"] == lock["repository"])
    assert entry["upstreamRevision"] == lock["revision"]

    files = module.pinned_files(entry["upstreamRepository"], entry["upstreamRevision"])
    paths = [item["path"] for item in files]
    assert len(paths) == len(lock["models"]) + 2
    assert {"models/tinylid.bin.gz", "models/silero_vad.onnx.gz", "models/fa.tzf.gz"} <= set(paths)
    assert all(path.endswith(".gz") for path in paths)

    card = module.model_card(entry, files)
    assert "{" not in card
    assert all(item["sha256"] in card for item in files)
    texts = [local.read_text("utf-8") for local in module.notices("tinyasr").values()]
    for owner in ("Apache License", "Silero Team", "OpenAI"):
        assert any(owner in text for text in texts)


def test_verify_says_that_a_copy_is_not_published_yet(mirror, monkeypatch, tmp_path):
    module, _content = mirror
    config = tmp_path / "mirrors.json"
    config.write_text(json.dumps({"tag": "t", "mirrors": [{
        "upstreamRepository": "a/b", "upstreamRevision": "c", "repository": "avanevis/silero-vad-onnx", "revision": None,
    }]}), "utf-8")
    monkeypatch.setattr(module, "MIRRORS", config)
    with pytest.raises(SystemExit, match="not published yet"):
        module.main()
