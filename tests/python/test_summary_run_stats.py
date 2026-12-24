"""The numbers about a run that the summary JSON sidecar keeps."""

import json
import re
import sys

import pytest

import backend.summaries.run_stats as rs
import backend.summaries.summary_runner as sr
from backend.meeting_manager import MeetingManager
from test_summary_runner import _make_fake_llama_server

N_CTX = 6000
SECRET = "Zanzibar"
KINDS = {
    "transcript-check", "chunk", "chunk-retry", "chunk-repair",
    "merge", "merge-retry", "merge-repair", "summary-check", "other",
}
LANGUAGE_ANSWER = json.dumps({"language": "en", "certain": True, "share": 1.0})
CHUNK_REPLY = json.dumps({"summary": f"The team reviewed the {SECRET} release plan and the next steps for testing.", "topics": []})


def _is_check(req):
    return req["messages"][-1]["content"].startswith("Quoted prose data:")


def _is_merge(req):
    return req["messages"][-1]["content"].startswith("Validated chunk summaries JSON:")


def _overflow(tokens=9000):
    return (400, {"error": {"code": 400, "type": "exceed_context_size_error", "n_prompt_tokens": tokens, "n_ctx": N_CTX}})


def _run(tmp_path, *, on_completion=None, sentences=20, tokenize=lambda text: max(1, len(text) // 4),
         language="en", build="b9-x", run_prompt=None, server=True, prepare=None):
    """One whole summary. Returns (sidecar, what the server received, the result main gets)."""
    transcript = tmp_path / "recording.md"
    transcript.write_text("\n".join(
        f"**[00:{i // 60:02d}:{i % 60:02d} - 00:{i // 60:02d}:{i % 60:02d}] Speaker 1:** Sentence number {i} covers the {SECRET} release plan and the next review."
        for i in range(sentences)
    ), encoding="utf-8")
    folder = tmp_path / f"llama-cpp-{build}" / "extract"
    folder.mkdir(parents=True)
    (folder / ("llama-cli.exe" if sys.platform.startswith("win") else "llama-cli")).write_text("cli", encoding="utf-8")
    model = tmp_path / "model.gguf"
    model.write_text("gguf", encoding="utf-8")

    def reply(req, tokens, number):
        override = on_completion(req, tokens, number) if on_completion else None
        return override if override is not None else LANGUAGE_ANSWER if _is_check(req) else CHUNK_REPLY

    fake, completions = _make_fake_llama_server(effective_n_ctx=N_CTX, tokenize_fn=tokenize, on_completion=reply)
    if prepare:
        prepare(fake)
    try:
        result = sr.generate_summary(
            meeting_id="m-stats",
            transcript_path=str(transcript),
            runtime_dir=str(folder.parent),
            model_path=str(model),
            profile="concise",
            language=language,
            model_id="gemma-4-12b",
            tag="meeting",
            run_prompt=run_prompt,
            server_url=f"http://127.0.0.1:{fake.server_address[1]}" if server else None,
            server_token="tok-stats" if server else None,
        )
    finally:
        fake.shutdown()
        fake.server_close()
    sidecar = json.loads((tmp_path / "recording.summary.json").read_text(encoding="utf-8"))
    return sidecar, completions, result


def _kinds(block):
    return [prompt["kind"] for prompt in block["prompts"]]


def _assert_matches_server(block, completions):
    """Every prompt the server got is listed, in order, with the server's own size."""
    assert [prompt.get("tokens") for prompt in block["prompts"]] == [c["prompt_tokens"] for c in completions]
    assert block["promptCount"] == len(completions)


def test_block_lists_every_sent_prompt_with_the_size_the_server_saw(tmp_path):
    sidecar, completions, result = _run(tmp_path, sentences=600)
    block = sidecar["runStats"]

    _assert_matches_server(block, completions)
    chunks = block["chunks"]
    assert chunks >= 3
    assert _kinds(block) == ["transcript-check", *["chunk", "summary-check"] * chunks, "merge", "summary-check"]
    for prompt, completion in zip(block["prompts"], completions):
        assert prompt["kind"].endswith("-check") == _is_check(completion["req"])
        assert (prompt["kind"] == "merge") == _is_merge(completion["req"])
    assert (block["merges"], block["splits"], block["retries"]) == (1, 0, 0)
    assert block["version"] == 1
    assert block["contextTokens"] == N_CTX
    # The server's own build wins over the folder name.
    assert block["runtimeBuild"] == 13171
    assert 0 <= block["durationMs"] < 600_000
    # Only the sidecar holds the numbers: not the metadata, and not what main and the window get.
    assert "runStats" not in json.dumps(result) and "runStats" not in json.dumps(sidecar["metadata"])


def test_block_holds_numbers_and_fixed_names_only(tmp_path):
    seen = {"n": 0}

    def on_completion(req, _tokens, _number):
        if _is_check(req):
            return None
        seen["n"] += 1
        return f"broken {SECRET} reply" if seen["n"] == 1 else None

    sidecar, _completions, _result = _run(tmp_path, sentences=600, on_completion=on_completion)
    block = sidecar["runStats"]
    assert SECRET in json.dumps(sidecar["summary"])

    strings, numbers = [], []

    def walk(value):
        if isinstance(value, dict):
            assert all(re.fullmatch(r"[a-zA-Z]+", key) for key in value)
            [walk(item) for item in value.values()]
        elif isinstance(value, list):
            [walk(item) for item in value]
        else:
            (strings if isinstance(value, str) else numbers).append(value)

    walk(block)
    assert set(strings) <= KINDS
    assert all(type(number) in (int, bool) for number in numbers)
    assert SECRET not in json.dumps(block) and "Sentence" not in json.dumps(block)


def test_a_chunk_over_the_budget_is_split_and_its_unsent_prompt_is_not_listed(tmp_path, monkeypatch):
    monkeypatch.setattr(sr, "_rechunk_to_measured_budget", lambda _segments, chunks, **_kwargs: chunks)
    sidecar, completions, _result = _run(tmp_path, sentences=250, tokenize=lambda text: max(1, len(text) // 2))
    block = sidecar["runStats"]
    assert block["splits"] >= 1
    assert not any("refused" in prompt for prompt in block["prompts"])
    _assert_matches_server(block, completions)


def test_a_refused_chunk_counts_as_sent_and_as_split(tmp_path):
    sidecar, completions, _result = _run(tmp_path, on_completion=lambda _req, _t, n: _overflow() if n == 2 else None)
    block = sidecar["runStats"]
    assert _kinds(block) == ["transcript-check", "chunk", "chunk", "summary-check", "chunk", "summary-check", "merge", "summary-check"]
    assert [index for index, prompt in enumerate(block["prompts"]) if prompt.get("refused") is True] == [1]
    _assert_matches_server(block, completions)
    assert (block["chunks"], block["merges"], block["splits"], block["retries"]) == (2, 1, 1, 0)


def test_a_refused_merge_reports_no_guess_for_prompts_nobody_measured(tmp_path):
    refused = {"done": False}

    def on_completion(req, _tokens, _number):
        if _is_merge(req) and not refused["done"]:
            refused["done"] = True
            return _overflow()
        return None

    sidecar, completions, _result = _run(tmp_path, sentences=600, on_completion=on_completion)
    block = sidecar["runStats"]
    assert (block["splits"], block["merges"]) == (1, sum(_is_merge(c["req"]) for c in completions) - 1)
    assert block["promptCount"] == len(completions)
    for prompt, completion in zip(block["prompts"], completions):
        assert prompt.get("tokens", completion["prompt_tokens"]) == completion["prompt_tokens"]
        assert "tokens" in prompt or prompt["kind"] == "merge"


@pytest.mark.parametrize("first_reply, kind", [
    ("not json at all", "chunk-repair"),
    ({"choices": [{"finish_reason": "length", "message": {"content": "{"}}]}, "chunk-retry"),
])
def test_a_repair_and_a_shorter_retry_are_named(tmp_path, first_reply, kind):
    def on_completion(_req, _tokens, number):
        if number != 2:
            return None
        return first_reply if isinstance(first_reply, str) else (200, first_reply)

    sidecar, completions, _result = _run(tmp_path, on_completion=on_completion)
    block = sidecar["runStats"]
    assert _kinds(block) == ["transcript-check", "chunk", kind, "summary-check"]
    assert (block["chunks"], block["merges"], block["retries"], block["splits"]) == (1, 0, 1, 0)
    _assert_matches_server(block, completions)


def test_a_retry_after_a_failed_language_check_is_named(tmp_path):
    spanish = json.dumps({"language": "es", "certain": True})
    sidecar, completions, _result = _run(tmp_path, on_completion=lambda _req, _t, n: spanish if n == 3 else None)
    block = sidecar["runStats"]
    assert _kinds(block) == ["transcript-check", "chunk", "summary-check", "chunk-retry", "summary-check"]
    assert block["retries"] == 1
    _assert_matches_server(block, completions)


def _without_route(path):
    def prepare(server):
        handler = server.RequestHandlerClass
        original = handler.do_POST

        def do_post(self):
            if self.path != path:
                return original(self)
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
        handler.do_POST = do_post
    return prepare


@pytest.mark.parametrize("path", ["/tokenize", "/apply-template"])
def test_an_estimate_is_never_reported_as_a_size(tmp_path, path):
    sidecar, completions, _result = _run(tmp_path, prepare=_without_route(path))
    block = sidecar["runStats"]
    assert block["prompts"] == [{"kind": "transcript-check"}, {"kind": "chunk"}, {"kind": "summary-check"}]
    assert block["promptCount"] == len(completions) == 3
    assert block["contextTokens"] == N_CTX


def test_llama_cli_path_saves_the_block_without_token_fields(tmp_path, monkeypatch):
    def fake_cli(args, **_kwargs):
        prompt = open(args[args.index("--file") + 1], encoding="utf-8").read()
        return type("Done", (), {"returncode": 0, "stderr": b"", "stdout": (
            LANGUAGE_ANSWER if "Quoted prose data:" in prompt else CHUNK_REPLY).encode()})()

    monkeypatch.setitem(sr.run_llama_prompt.__globals__, "run_llama_process", fake_cli)
    sidecar, completions, _result = _run(tmp_path, server=False, build="b13171-win-cuda")
    block = sidecar["runStats"]
    assert completions == []
    assert block.pop("durationMs") >= 0
    assert block == {
        "version": 1, "runtimeBuild": 13171, "chunks": 1, "merges": 0, "splits": 0, "retries": 0, "promptCount": 3,
        "prompts": [{"kind": "transcript-check"}, {"kind": "chunk"}, {"kind": "summary-check"}],
    }


def test_the_list_is_capped_and_the_totals_still_count_everything(tmp_path):
    stats = rs.SummaryRunStats()
    run = stats.watch(lambda *_args: "ok")
    prompt = tmp_path / "chunk-1.prompt.txt"
    prompt.write_text("same prompt", encoding="utf-8")
    for _ in range(rs.MAX_LISTED_PROMPTS + 5):
        assert run({}, str(prompt), 1) == "ok"
    block = stats.to_block()
    assert len(block["prompts"]) == rs.MAX_LISTED_PROMPTS
    assert block["promptCount"] == rs.MAX_LISTED_PROMPTS + 5
    assert block["retries"] == rs.MAX_LISTED_PROMPTS + 4


@pytest.mark.parametrize("bad", [None, True, "13171", 1.5, float("nan"), -1, 0, 10 ** 30, [1], {"a": 1}])
def test_a_number_of_the_wrong_type_or_size_is_left_out(tmp_path, bad):
    stats = rs.SummaryRunStats()
    prompt = tmp_path / "chunk-1.prompt.txt"
    prompt.write_text("text", encoding="utf-8")
    stats.set_runtime(build=bad, context_tokens=bad)
    stats.remember_tokens([{"role": "user", "content": "text"}], bad)
    stats.watch(lambda *_args: "ok")({}, str(prompt), 1)
    block = stats.to_block()
    assert "runtimeBuild" not in block and "contextTokens" not in block
    assert block["prompts"] == [{"kind": "chunk"}]


@pytest.mark.parametrize("broken", ["_messages_key", "_prompt_kind", "_bounded_int", "load_summary_prompt_messages"])
def test_a_fault_in_the_numbers_never_costs_the_summary(tmp_path, monkeypatch, broken):
    def fail(*_args, **_kwargs):
        raise RuntimeError("stats fault")

    monkeypatch.setattr(rs, broken, fail)
    sidecar, _completions, result = _run(tmp_path, on_completion=lambda _req, _t, n: _overflow() if n == 2 else None)
    assert result["status"] == "completed"
    assert SECRET in sidecar["summary"]["summary"]
    assert ("runStats" in sidecar) == (broken != "_bounded_int")


@pytest.mark.parametrize("damage", [None, "text", 7, [], {"prompts": "x"}, {"prompts": [None, {"kind": 3, "tokens": "many"}]}])
def test_history_opens_a_summary_with_a_missing_or_damaged_block(tmp_path, damage):
    recordings = tmp_path / "recordings"
    manager = MeetingManager(recordings_dir=str(recordings))
    base = recordings / "meeting_20260107_104555"
    files = {suffix: base.with_name(base.name + suffix) for suffix in (".opus", ".md", ".summary.json", ".summary.md")}
    files[".opus"].write_bytes(b"audio")
    files[".md"].write_text("Transcript", encoding="utf-8")
    sidecar = {"summary": {"summary": "Overview"}, "metadata": {}}
    if damage is not None:
        sidecar["runStats"] = damage
    files[".summary.json"].write_text(json.dumps(sidecar), encoding="utf-8")
    files[".summary.md"].write_text("# Summary\n\nOverview\n", encoding="utf-8")
    manager._save_meetings([{
        "id": "20260107_104555", "title": "Meeting", "date": "2026-01-07T10:45:55", "duration": "0:05", "durationSeconds": 5.0,
        "audioPath": str(files[".opus"]), "transcriptPath": str(files[".md"]), "language": "en", "model": "small",
    }])
    saved = manager.update_meeting_ai("20260107_104555", summary={
        "status": "completed", "jsonPath": str(files[".summary.json"]), "markdownPath": str(files[".summary.md"]), "runStats": {"chunks": 1},
    })
    # Even handed over by mistake, the numbers do not reach meetings.json.
    assert "runStats" not in saved["ai"]["summary"]
    assert "Overview" in manager.get_meeting("20260107_104555")["summary"]
    assert "runStats" not in (recordings / "meetings.json").read_text(encoding="utf-8")
