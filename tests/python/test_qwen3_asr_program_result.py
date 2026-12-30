"""CrispASR ends with code 0 also when it used the processor instead of the graphics card, or when a calculation
failed. A stand-in program prints what the pinned version prints; everything around it is real."""

from __future__ import annotations

import json
import subprocess
import sys
import wave
from pathlib import Path

import pytest

from backend.transcription import qwen3_asr_bootstrap as bootstrap
from backend.transcription.qwen3_asr_chunking import AudioChunk
from backend.transcription.qwen3_asr_transcriber import (
    Qwen3AsrGpuError,
    Qwen3AsrProcessError,
    Qwen3AsrTranscriber,
    Qwen3AsrValidationError,
)

# Lines of CrispASR v0.8.61, seen from the program or in its source.
METAL_IN_USE = "crispasr_init_gpu_backend: using preferred GPU backend: MTL0"
CUDA_IN_USE = "crispasr_init_gpu_backend: using preferred GPU backend: CUDA0"
NO_METAL = (
    "crispasr_init_gpu_backend: WARNING: --gpu-backend 'mtl' requested but no matching GPU device found, "
    "falling back to auto"
)
NO_CUDA = NO_METAL.replace("'mtl'", "'cuda'")
NO_SUCH_CARD = "crispasr_init_gpu_backend: GPU device 3 unavailable for backend 'mtl', falling back to CPU"
CUDA_LOADED = "load_backend: loaded CUDA backend from libggml-cuda.so\nggml_cuda_init: found 1 CUDA devices:"
LAYERS_ON_CPU = "qwen3_asr: layer offload: gpu=[0,2), cpu=[2,28) (CRISPASR_N_GPU_LAYERS=2)"
NOISE = "\n".join(f"ggml_metal_library_compile_all: compiled 'fa_{i}' library in 0.003 sec" for i in range(4000))

TOOL = r"""
import json, os, sys, wave
name, args = sys.argv[1], sys.argv[2:]
if name == "ffmpeg":
    if "null" not in args:
        with wave.open(args[-1], "wb") as out:
            out.setparams((1, 2, 16000, 0, "NONE", ""))
            out.writeframes(bytes(32000))
    raise SystemExit(0)
plan = json.load(open(os.environ["TOOL_PLAN"], encoding="utf-8"))
if "--version" in args:
    print("crispasr 0.8.61")
    raise SystemExit(0)
with open(os.environ["TOOL_PLAN"] + ".env", "w", encoding="utf-8") as out:
    json.dump(sorted(key for key in os.environ if key.upper().startswith("CRISPASR_")), out)
runs = plan["runs"]
chunk = int(args[args.index("-of") + 1].rsplit("_", 1)[-1]) if args[args.index("-of") + 1][-1].isdigit() else 0
run = runs[min(chunk, len(runs) - 1)]
sys.stderr.buffer.write(run["stderr"].encode().replace(b"\n", plan["newline"].encode()) + plan["newline"].encode())
segments = [{"offsets": {"from": 0, "to": 900}, "text": run["text"]}] if run["text"] else []
with open(args[args.index("-of") + 1] + ".json", "w", encoding="utf-8") as out:
    json.dump({"crispasr": {"backend": "qwen3"}, "transcription": segments}, out)
"""


@pytest.fixture
def program(tmp_path, monkeypatch):
    """Returns a function that sets what the program prints for each chunk, and one that makes the job."""
    tool, plan = tmp_path / "tool.py", tmp_path / "plan.json"
    tool.write_text(TOOL, encoding="utf-8")
    monkeypatch.setenv("TOOL_PLAN", str(plan))
    for name, content in (("crispasr", b"x"), ("ffmpeg", b"x"), ("model.gguf", b"GGUF")):
        (tmp_path / name).write_bytes(content)
    real_popen = subprocess.Popen

    class Popen(real_popen):
        def __init__(self, cmd, **kwargs):
            if Path(cmd[0]).name in ("crispasr", "ffmpeg"):
                cmd = [sys.executable, str(tool), Path(cmd[0]).name, *cmd[1:]]
            super().__init__(cmd, **kwargs)

    monkeypatch.setattr(subprocess, "Popen", Popen)

    def says(*runs, newline="\n"):
        runs = [run if isinstance(run, tuple) else (run, "hello") for run in runs]
        plan.write_text(json.dumps(
            {"newline": newline, "runs": [{"stderr": err, "text": text} for err, text in runs]}), encoding="utf-8")

    def job(device):
        return Qwen3AsrTranscriber(
            runtime_bin=str(tmp_path / "crispasr"), model_path=str(tmp_path / "model.gguf"), device=device,
            ffmpeg_path=str(tmp_path / "ffmpeg"), temp_root=tmp_path / "temp")

    return says, job


def _audio(tmp_path: Path, seconds: float = 2) -> str:
    path = tmp_path / "audio.wav"
    with wave.open(str(path), "wb") as out:
        out.setparams((1, 2, 16000, 0, "NONE", ""))
        out.writeframes(bytes(int(seconds * 32000)))
    return str(path)


@pytest.mark.parametrize("device, stderr", [
    ("metal", METAL_IN_USE), ("mps", METAL_IN_USE), ("cuda", CUDA_IN_USE), ("cuda", f"{CUDA_LOADED}\n{CUDA_IN_USE}"),
    ("metal", f"{NOISE}\n{METAL_IN_USE}\n{NOISE}"),
    # The processor was chosen, so nothing about a card matters.
    ("cpu", ""), ("cpu", NO_METAL),
])
@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_a_run_on_the_asked_device_passes(tmp_path, program, device, stderr, newline):
    says, job = program
    says(stderr, newline=newline)
    assert job(device).validate_runtime()["ok"] is True
    assert job(device).transcribe_file(_audio(tmp_path), save_markdown=False)["text"] == "hello"


@pytest.mark.parametrize("device, stderr", [
    ("metal", NO_METAL), ("cuda", NO_CUDA), ("metal", NO_SUCH_CARD), ("metal", f"{METAL_IN_USE}\n{NO_METAL}"),
    ("metal", f"{METAL_IN_USE}\n{LAYERS_ON_CPU}"), ("cuda", f"{CUDA_IN_USE}\n{LAYERS_ON_CPU}"),
    # No proof is no proof: these lines are printed without a working card too, or name another kind of card.
    ("cuda", CUDA_LOADED), ("cuda", METAL_IN_USE), ("metal", CUDA_IN_USE), ("metal", ""), ("cuda", ""),
])
def test_a_run_that_does_not_prove_the_card_is_a_gpu_error(tmp_path, program, device, stderr):
    says, job = program
    says(stderr, newline="\r\n")
    with pytest.raises(Qwen3AsrGpuError):
        job(device).validate_runtime()
    with pytest.raises(Qwen3AsrGpuError):
        job(device).transcribe_file(_audio(tmp_path), str(tmp_path / "out.md"))
    assert not (tmp_path / "out.md").exists()
    assert list((tmp_path / "temp").iterdir()) == []


def test_a_card_that_is_lost_in_a_later_chunk_ends_the_job(tmp_path, program, capsys):
    says, _job = program
    says(METAL_IN_USE, NO_METAL)
    code = bootstrap.main([
        "--runtime-bin", str(tmp_path / "crispasr"), "--model-path", str(tmp_path / "model.gguf"), "--device", "metal",
        "--ffmpeg-path", str(tmp_path / "ffmpeg"), "--audio-path", _audio(tmp_path, 40), "--temp-root", str(tmp_path / "temp"),
        "--output-markdown", str(tmp_path / "out.md"),
    ])
    shown = capsys.readouterr()
    assert code == 1 and shown.out == "" and not (tmp_path / "out.md").exists()
    assert "Transcribed chunk 1 of" in shown.err
    # Main finds the code at the start of a line.
    assert "\nERROR: QWEN3_ASR_GPU_UNAVAILABLE: " in shown.err


@pytest.mark.parametrize("line", [
    "crispasr[qwen3]: encoder failed", "crispasr[qwen3]: tokenize failed", "crispasr[qwen3]: embed failed",
    "crispasr[qwen3]: kv_init failed", "crispasr[qwen3]: prefill failed", "crispasr[qwen3]: prefill failed (run 1/1)",
    "crispasr[qwen3]: could not resolve <|audio_pad|> id", "qwen3_asr: failed to allocate kv buffer",
])
@pytest.mark.parametrize("device, in_use", [("cpu", ""), ("metal", METAL_IN_USE)])
def test_a_failure_inside_the_program_is_not_silence(tmp_path, program, line, device, in_use):
    says, job = program
    says((f"{in_use}\n{line}", ""), newline="\r\n")
    with pytest.raises(Qwen3AsrProcessError, match="chunk 1"):
        job(device).transcribe_file(_audio(tmp_path), str(tmp_path / "out.md"))
    assert not (tmp_path / "out.md").exists()
    with pytest.raises(Qwen3AsrValidationError):
        job(device).validate_runtime()


@pytest.mark.parametrize("line", [
    "qwen3_asr: failed to alloc llm_kv graph", "qwen3_asr: llm_kv graph compute failed",
    "qwen3_asr: failed to alloc embed graph", "qwen3_asr: embed graph compute failed",
])
def test_a_text_that_stopped_in_the_middle_is_not_a_result(tmp_path, program, line):
    says, job = program
    says((line, "The first half of a"))
    with pytest.raises(Qwen3AsrProcessError):
        job("cpu").transcribe_file(_audio(tmp_path), save_markdown=False)


@pytest.mark.parametrize("stderr", [
    "", "crispasr: warning: no speech detected in 'chunk_0000.wav'",
    # The program then uses its built-in audio part on the same device.
    "crisp_audio: failed to allocate audio encoder",
    "crispasr[qwen3]: empty transcript after 'language English'; retrying with it forced",
])
def test_silence_stays_an_empty_transcript(tmp_path, program, stderr):
    says, job = program
    says((stderr, ""))
    assert job("cpu").transcribe_file(_audio(tmp_path), str(tmp_path / "out.md"))["segments"] == []
    assert "No speech transcribed." in (tmp_path / "out.md").read_text(encoding="utf-8")


@pytest.mark.parametrize("frames, runs", [(0, False), (1, False), (159, False), (160, True)])
def test_a_window_under_ten_milliseconds_is_not_given_to_the_program(tmp_path, program, frames, runs):
    says, job = program
    says("crispasr[qwen3]: encoder failed")
    path = tmp_path / "chunk.wav"
    with wave.open(str(path), "wb") as wav:
        wav.setparams((1, 2, 16000, 0, "NONE", ""))
        wav.writeframes(b"\0\0" * frames)
    transcriber = job("cpu")
    transcriber.load_model()
    chunk = AudioChunk(0, str(path), 0.0, frames / 16000, frames / 16000)
    run = lambda: transcriber._run_chunk(chunk, output_prefix=tmp_path / "out", language="en", context_terms="")
    if runs:
        with pytest.raises(Qwen3AsrProcessError):
            run()
    else:
        assert run() == ([], None)


def test_settings_that_move_the_model_off_the_card_do_not_reach_the_program(tmp_path, program, monkeypatch):
    says, job = program
    says(METAL_IN_USE)
    for key in ("CRISPASR_N_GPU_LAYERS", "CRISPASR_KV_ON_CPU", "CRISPASR_ARG_DEVICE", "CRISPASR_KEEP_ME"):
        monkeypatch.setenv(key, "1")
    seen = Path(f"{tmp_path / 'plan.json'}.env")
    job("metal").validate_runtime()
    assert json.loads(seen.read_text(encoding="utf-8")) == ["CRISPASR_KEEP_ME"]
    seen.unlink()
    job("metal").transcribe_file(_audio(tmp_path), save_markdown=False)
    assert json.loads(seen.read_text(encoding="utf-8")) == ["CRISPASR_KEEP_ME"]
