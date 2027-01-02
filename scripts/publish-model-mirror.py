"""Publish unmodified copies of the pinned speech models to Hugging Face.

See docs/development/MODEL_HOSTING.md. Needs `huggingface_hub`.

    python scripts/publish-model-mirror.py --cache DIR                      # dry run
    python scripts/publish-model-mirror.py --cache DIR --upload --token-file FILE
    python scripts/publish-model-mirror.py --cache DIR --verify             # no token

File lists and checksums come from the app's own locks. The script only adds files: it
refuses to change or delete a published file, and to move an existing tag.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import tempfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MIRRORS = ROOT / "build" / "shared" / "model-mirrors.json"
CARDS = ROOT / "scripts" / "model-mirrors"
SPEAKRS_LEGAL = ROOT / "legal" / "speakrs-model-pack"
CC_BY = SPEAKRS_LEGAL / "LICENSES" / "CC-BY-4.0.txt"
APACHE_2 = SPEAKRS_LEGAL / "LICENSES" / "Apache-2.0.txt"
TINYASR_LEGAL = ROOT / "legal" / "tinyasr"
HUB = "https://huggingface.co"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def pinned_files(repository: str, revision: str) -> list[dict]:
    """Every file the app pins from one upstream commit, without duplicates."""
    found: dict[str, dict] = {}

    def add(entry: dict) -> None:
        previous = found.setdefault(entry["path"], entry)
        if (previous["sha256"], previous["sizeBytes"]) != (entry["sha256"], entry["sizeBytes"]):
            raise SystemExit(f"Conflicting pins for {repository}/{entry['path']}")

    for lock_path in sorted((ROOT / "build" / "parakeet").glob("*.lock.json")):
        lock = json.loads(lock_path.read_text("utf-8"))
        for group in (lock.get("model"), lock.get("vad")):
            if group and (group["repository"], group["revision"]) == (repository, revision):
                for entry in group["files"]:
                    add(entry)
    for lock_path in sorted((ROOT / "build" / "qwen3-asr").glob("*.lock.json")):
        lock = json.loads(lock_path.read_text("utf-8"))
        for model in (lock.get("models") or {}).values():
            if model and (model.get("repository"), model.get("revision")) == (repository, revision):
                for entry in model.get("files") or []:
                    add(entry)
    if repository == "avencera/speakrs-models":
        pins = json.loads((ROOT / "build" / "shared" / "speakrs-model-files.json").read_text("utf-8"))
        for entry in pins["cudaPins"] + pins["coremlPins"]:
            add(entry)
    tinyasr = json.loads((ROOT / "build" / "tinyasr" / "tinyasr-models.lock.json").read_text("utf-8"))
    if (tinyasr["repository"], tinyasr["revision"]) == (repository, revision):
        # Published as the makers publish them, so the pins of the gzip files count.
        for item in [tinyasr["voiceActivity"], tinyasr["languageDetector"], *(model["file"] for model in tinyasr["models"])]:
            add(item["packed"])
    if not found:
        raise SystemExit(f"No pinned files use {repository}@{revision}")
    return [found[name] for name in sorted(found)]


def notices(name: str) -> dict[str, Path]:
    if name == "speakrs-models":
        wanted = ["ATTRIBUTION.md", "LICENSES/CC-BY-4.0.txt", "LICENSES/MIT-pyannote.txt", "LICENSES/Apache-2.0.txt"]
        return {item: SPEAKRS_LEGAL / item for item in wanted}
    if name == "silero-vad-onnx":
        return {"LICENSE": CARDS / "silero-vad-LICENSE.txt"}
    if name == "tinyasr":
        return {"LICENSE": TINYASR_LEGAL / "TinyASR-LICENSE.txt",
                "LICENSES/silero-vad-MIT.txt": TINYASR_LEGAL / "silero-vad-LICENSE.txt",
                "LICENSES/whisper-MIT.txt": TINYASR_LEGAL / "whisper-LICENSE.txt"}
    if name.startswith("qwen3-asr-"):
        return {"LICENSE": APACHE_2}
    return {"LICENSE": CC_BY}


def model_card(mirror: dict, files: list[dict]) -> str:
    name = mirror["repository"].split("/")[1]
    table = ["| File | Bytes | SHA-256 |", "|---|---|---|"]
    table += [f"| `{item['path']}` | {item['sizeBytes']} | `{item['sha256']}` |" for item in files]
    text = (CARDS / f"{name}.md").read_text("utf-8")
    for key, value in {
        "{upstream}": mirror["upstreamRepository"],
        "{upstream_revision}": mirror["upstreamRevision"],
        "{checksums}": "\n".join(table),
    }.items():
        text = text.replace(key, value)
    return text.rstrip() + "\n"


def fetch(repository: str, revision: str, item: dict, destination: Path) -> None:
    if destination.is_file() and destination.stat().st_size == item["sizeBytes"] \
            and sha256_file(destination) == item["sha256"]:
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    digest, size = hashlib.sha256(), 0
    partial = destination.with_name(destination.name + ".partial")
    # No token is ever sent here, so this also proves the files are public.
    with urllib.request.urlopen(f"{HUB}/{repository}/resolve/{revision}/{item['path']}", timeout=120) as response, \
            partial.open("wb") as handle:
        while chunk := response.read(1 << 20):
            digest.update(chunk)
            size += len(chunk)
            handle.write(chunk)
    if (size, digest.hexdigest()) != (item["sizeBytes"], item["sha256"]):
        partial.unlink()
        raise SystemExit(f"Checksum mismatch: {repository}@{revision}/{item['path']}")
    partial.replace(destination)


def published_sha256(api, repository: str, entry) -> str:
    if entry.lfs:
        return entry.lfs.sha256
    with urllib.request.urlopen(f"{HUB}/{repository}/resolve/main/{entry.path}", timeout=120) as response:
        return hashlib.sha256(response.read()).hexdigest()


def upload(api, mirror: dict, files: list[dict], source: Path, tag: str) -> str:
    from huggingface_hub import CommitOperationAdd
    from huggingface_hub.hf_api import RepoFile

    repository = mirror["repository"]
    name = repository.split("/")[1]
    api.create_repo(repository, repo_type="model", private=False, exist_ok=True)
    if any(item.name == tag for item in api.list_repo_refs(repository).tags):
        raise SystemExit(f"{repository} already has tag {tag}. Published versions never change; use a new tag.")
    existing = {item.path: item for item in api.list_repo_tree(repository, recursive=True) if isinstance(item, RepoFile)}
    operations = []
    for item in files:
        if item["path"] in existing:
            if published_sha256(api, repository, existing[item["path"]]) != item["sha256"]:
                raise SystemExit(f"{repository}/{item['path']} is already published with other bytes. "
                                 "Put a changed file in a new folder instead of replacing it.")
            continue
        operations.append(CommitOperationAdd(item["path"], source / item["path"]))
    for path, local in notices(name).items():
        operations.append(CommitOperationAdd(path, local.read_bytes()))
    operations.append(CommitOperationAdd("README.md", model_card(mirror, files).encode("utf-8")))
    commit = api.create_commit(
        repository, operations, parent_commit=api.model_info(repository).sha,
        commit_message=f"Add unmodified files from {mirror['upstreamRepository']}@{mirror['upstreamRevision'][:7]}",
    )
    api.create_tag(repository, tag=tag, revision=commit.oid)
    return commit.oid


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--cache", type=Path, required=True, help="folder for the model files (about 6 GB)")
    parser.add_argument("--only", help="publish one repository, e.g. silero-vad-onnx")
    parser.add_argument("--upload", action="store_true")
    parser.add_argument("--verify", action="store_true", help="download the published copies and check them")
    parser.add_argument("--token-file", type=Path, help="file holding a write token; never printed")
    args = parser.parse_args()
    if args.upload and not args.token_file:
        parser.error("--upload needs --token-file")

    config = json.loads(MIRRORS.read_text("utf-8"))
    mirrors = [item for item in config["mirrors"] if args.only in (None, item["repository"].split("/")[1])]
    if not mirrors:
        parser.error(f"unknown repository: {args.only}")
    if args.verify:
        for mirror in mirrors:
            if not mirror["revision"]:
                raise SystemExit(f"{mirror['repository']} is not published yet: it has no revision")
            files = pinned_files(mirror["upstreamRepository"], mirror["upstreamRevision"])
            # A new folder each time: `fetch` keeps a file that is already there, and then nothing
            # would ask whether the published copy still exists.
            args.cache.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix="verify-", dir=args.cache) as target:
                for item in files:
                    fetch(mirror["repository"], mirror["revision"], item, Path(target) / item["path"])
            print(f"OK {mirror['repository']}@{mirror['revision']}: {len(files)} files match")
        return 0

    api = None
    if args.upload:
        from huggingface_hub import HfApi
        api = HfApi(token=args.token_file.read_text("utf-8").strip())
    for mirror in mirrors:
        files = pinned_files(mirror["upstreamRepository"], mirror["upstreamRevision"])
        source = args.cache / "upstream" / mirror["upstreamRepository"]
        for item in files:
            fetch(mirror["upstreamRepository"], mirror["upstreamRevision"], item, source / item["path"])
        size = sum(item["sizeBytes"] for item in files) / 1e9
        model_card(mirror, files)
        for local in notices(mirror["repository"].split("/")[1]).values():
            local.read_bytes()
        print(f"Checked {mirror['upstreamRepository']}: {len(files)} files, {size:.2f} GB", flush=True)
        if api:
            mirror["revision"] = upload(api, mirror, files, source, mirror.get("tag", config["tag"]))
            MIRRORS.write_text(json.dumps(config, indent=2) + "\n", "utf-8", newline="\n")
            print(f"Published {mirror['repository']}@{mirror['revision']}", flush=True)
    if not api:
        print("Dry run only. Nothing was uploaded.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
