"""Explicit offline check of the search words in the language of the recordings, with an installed model.

No downloads and no real recordings: it builds a small library and its search index from
tests/manual/chat-search-language-fixtures.json in a new folder that the caller names, starts the
installed llama-server on that model, and searches for every question three ways: asked in the
language of the recording, in English without the step, and in English with it. Every search and
every model call is the process that the app starts, with the payload that the app sends.

It writes one JSON line for each question to results.jsonl and the numbers of the pass mark to
summary.json. Exit code 0 means that all three hold. It takes one to two minutes: the searches
without the model run four at a time, then the timed ones run one after another. Run it on a Mac when
no model is loaded in the app. It says nothing about the quality of answers.

    .venv/bin/python scripts/check-chat-search-languages.py --runtime-dir DIR --model-path FILE --output NEW_DIR
"""
import argparse
import contextlib
import json
import os
import secrets
import socket
import statistics
import subprocess
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / "backend"
FIXTURES = ROOT / "tests" / "manual" / "chat-search-language-fixtures.json"
sys.path.insert(0, str(BACKEND))
from search.history_index import sync_history_index
from summaries.llama_runtime import resolve_llama_runtime

MIN_SHARE = 0.8
MAX_MEDIAN_SECONDS = 5
SERVER_START_SECONDS = 180


def build_library(fixtures, folder):
    """The recordings folder and the index, as the app would have them."""
    recordings = folder / "recordings"
    recordings.mkdir(parents=True)
    records = []
    for number, recording in enumerate(fixtures["recordings"], start=1):
        lines = []
        for index, text in enumerate(recording["turns"]):
            start, end = 20 * index, 20 * index + 15
            speaker = recording["speakers"][index % 2]
            lines.append(f"**[{start // 60:02d}:{start % 60:02d} - {end // 60:02d}:{end % 60:02d}]** **{speaker}:**\n{text}\n")
        transcript = recordings / f"{recording['id']}_transcript.md"
        transcript.write_text("\n".join(lines), encoding="utf-8")
        records.append({
            "id": recording["id"], "title": recording["title"], "date": f"2026-09-{number:02d}T09:00:00", "language": "auto",
            "durationSeconds": 20 * len(lines), "transcriptPath": str(transcript), "transcriptionStatus": "completed",
        })
    (recordings / "meetings.json").write_text(json.dumps(records, ensure_ascii=False), encoding="utf-8")
    index = folder / "search" / "history-index.sqlite"
    sync_history_index(recordings, index)
    return recordings, index


def run_backend(module, payload, *args):
    result = subprocess.run(
        [sys.executable, "-m", module, *args, "--stdin-json"], input=json.dumps(payload), cwd=BACKEND,
        capture_output=True, text=True, encoding="utf-8", timeout=60, env={**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"},
    )
    if result.returncode != 0:
        raise RuntimeError(f"{module}: {result.stderr.strip()[-400:]}")
    return json.loads(result.stdout)


def ask(question, meeting_ids, planted, library, server, *, step):
    """What the search by words hands to the model for one question."""
    recordings, index = library

    def search(**extra):
        return run_backend("history_qa.retrieval", {
            "question": question, "scope": {"type": "selected_meetings", "meetingIds": meeting_ids}, "contextTokens": 32768,
            "sync": False, **({} if step else {"searchInOtherLanguages": False}), **extra,
        }, "--recordings-dir", str(recordings), "--index-path", str(index))

    result = search()
    if result["retrievalMode"] != "targeted":
        raise RuntimeError(f"Not a search by words: {question}")
    row = {"question": question, "modelCall": "wordRequest" in result}
    if row["modelCall"]:
        started = time.monotonic()
        try:
            row["words"] = run_backend("history_qa.search_words", {"question": question, **result["wordRequest"], **server})["words"]
        except RuntimeError as error:
            row.update(words=[], error=str(error))
        row["callSeconds"] = round(time.monotonic() - started, 2)
        if row["words"]:
            result = search(extraSearchWords=row["words"])
        row["stepSeconds"] = round(time.monotonic() - started, 2)
    positions = [number for number, item in enumerate(result["evidence"], start=1) if planted in item["text"]]
    return {
        **row, "found": bool(positions), "position": positions[0] if positions else None,
        "passages": [item["passageKey"] for item in result["evidence"]],
    }


def measure(fixtures, library, server, write_row):
    by_id = {recording["id"]: recording for recording in fixtures["recordings"]}

    def run(question, key, step):
        recording_id, turn = question["passage"].split(":")
        planted = by_id[recording_id]["turns"][int(turn) - 1]
        meeting_ids = [recording["id"] for recording in fixtures["recordings"] if recording["language"] == question["language"]]
        return ask(question[key], meeting_ids, planted, library, server, step=step)

    def run_without_the_model(question):
        own, own_off = run(question, "own", True), run(question, "own", False)
        return {
            "passage": question["passage"], "language": question["language"], "own": own,
            "ownIsTheSameWithoutTheStep": own["passages"] == own_off["passages"],
            "englishWithoutTheStep": run(question, "english", False),
        }

    with ThreadPoolExecutor(max_workers=4) as pool:
        rows = list(pool.map(run_without_the_model, fixtures["questions"]))
    # Alone, because these are timed.
    for question, row in zip(fixtures["questions"], rows):
        row["englishWithTheStep"] = run(question, "english", True)
        write_row(row)
    return rows


def summarize(rows):
    base = sum(row["own"]["found"] for row in rows)
    found = sum(row["englishWithTheStep"]["found"] for row in rows)
    seconds = [row["englishWithTheStep"].get("stepSeconds", 0) for row in rows]
    unchanged = sum(row["ownIsTheSameWithoutTheStep"] and not row["own"]["modelCall"] for row in rows)
    marks = {
        "found": found >= MIN_SHARE * base and base > 0,
        "time": statistics.median(seconds) <= MAX_MEDIAN_SECONDS,
        "sameLanguageUnchanged": unchanged == len(rows),
    }
    return {
        "questions": len(rows), "foundInTheLanguageOfTheRecording": base, "foundInEnglishWithTheStep": found,
        "foundInEnglishWithoutTheStep": sum(row["englishWithoutTheStep"]["found"] for row in rows),
        "medianStepSeconds": statistics.median(seconds), "slowestStepSeconds": max(seconds),
        "sameLanguageUnchanged": unchanged,
        "callsWithoutUsableWords": sum(row["englishWithTheStep"].get("words") == [] for row in rows),
        "questionsWithoutACall": sum(not row["englishWithTheStep"]["modelCall"] for row in rows),
        "marks": marks, "pass": all(marks.values()),
    }


@contextlib.contextmanager
def start_server(runtime_dir, model_path, log_path):
    """The installed server with the flags of the app, on this computer only, ended on every way out."""
    executable = Path(resolve_llama_runtime(runtime_dir=runtime_dir, model_path=model_path)["executable"])
    executable = executable.with_name(executable.name.replace("llama-cli", "llama-server"))
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    token = secrets.token_hex(32)
    url = f"http://127.0.0.1:{port}"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with open(log_path, "wb") as log:
        process = subprocess.Popen([
            str(executable), "--host", "127.0.0.1", "--port", str(port), "--model", str(model_path), "--ctx-size", "32768",
            "--n-gpu-layers", "-1", "--parallel", "1", "--no-webui", "--no-warmup", "--flash-attn", "auto", "--cache-ram", "1024",
            "--reasoning", "off",
        ], cwd=executable.parent, env={**os.environ, "LLAMA_API_KEY": token}, stdout=log, stderr=log)
        try:
            deadline = time.monotonic() + SERVER_START_SECONDS
            while True:
                if process.poll() is not None:
                    raise RuntimeError(f"llama-server ended with code {process.returncode}. See {log_path}")
                try:
                    with opener.open(f"{url}/health", timeout=2):
                        break
                except (urllib.error.URLError, OSError):
                    if time.monotonic() > deadline:
                        raise RuntimeError(f"llama-server did not get ready. See {log_path}") from None
                    time.sleep(0.25)
            yield {"serverUrl": url, "serverToken": token}
        finally:
            process.terminate()
            try:
                process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--runtime-dir", required=True, help="The installed llama.cpp runtime folder")
    parser.add_argument("--model-path", required=True, help="The installed model file (.gguf)")
    parser.add_argument("--output", required=True, help="A new or empty folder for the library, the index and the results")
    args = parser.parse_args()
    for key in ("HF_TOKEN", "HUGGINGFACE_HUB_TOKEN", "HUGGING_FACE_HUB_TOKEN"):
        os.environ.pop(key, None)
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_TOKEN_PATH=os.devnull)
    output = Path(args.output).resolve()
    if output.exists() and any(output.iterdir()):
        parser.error("--output must be a new or empty folder")
    fixtures = json.loads(FIXTURES.read_text(encoding="utf-8"))
    library = build_library(fixtures, output)
    with start_server(args.runtime_dir, args.model_path, output / "server.log") as server, \
            open(output / "results.jsonl", "w", encoding="utf-8") as results:
        # The first call after a start is slower, and the mark counts a model that is loaded.
        run_backend("history_qa.search_words", {"question": "Where is the ladder?", "languages": ["it"], "words": ["ladder"], **server})

        def write_row(row):
            results.write(json.dumps(row, ensure_ascii=False) + "\n")
            results.flush()
            step = row["englishWithTheStep"]
            print(row["passage"], "found" if step["found"] else "MISSED", step.get("stepSeconds"), step.get("words"), flush=True)

        summary = summarize(measure(fixtures, library, server, write_row))
    (output / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(json.dumps(summary, indent=2), flush=True)
    sys.exit(0 if summary["pass"] else 1)


if __name__ == "__main__":
    main()
