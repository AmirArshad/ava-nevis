"""Helpers for resolving a local llama.cpp summary runtime.

This module is intentionally deterministic and side-effect-light. It does not
download models or start inference; it validates the paths and arguments the
future generation runner will use.
"""

from __future__ import annotations

import http.client
import json
import math
import os
import platform as platform_module
import posixpath
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

from common.linux_maps import mapped_file_paths

from .summary_pipeline import SummaryOutputTruncatedError, find_json_object_end


LLAMA_CONTEXT_TOKENS = 32768
LLAMA_SMOKE_CONTEXT_TOKENS = 512
LLAMA_SMOKE_PREDICT_TOKENS = 1
DEFAULT_GPU_LAYERS = -1
LLAMA_CLI_SCHEMA_MIN_BUILD = 13171
LLAMA_SERVER_URL_ENV = "AVANEVIS_LLAMA_SERVER_URL"
LLAMA_API_KEY_ENV = "LLAMA_API_KEY"
MAX_LLAMA_SERVER_RESPONSE_BYTES = 16 * 1024 * 1024
MAX_LLAMA_SERVER_ERROR_BYTES = 16 * 1024
# /tokenize answers with one JSON number per token, so a probe of an oversized
# merge prompt needs the same ceiling as a generation response.
MAX_LLAMA_SERVER_META_BYTES = MAX_LLAMA_SERVER_RESPONSE_BYTES
LLAMA_SERVER_META_TIMEOUT_SECONDS = 30
SERVER_STOPPED_MESSAGE = "The local model quit before finishing the summary. Generate it again to restart it."
SUMMARY_ERROR_CONTEXT_OVERFLOW = "SUMMARY_CONTEXT_OVERFLOW"
SUMMARY_ERROR_REQUEST_REJECTED = "SUMMARY_REQUEST_REJECTED"
SUMMARY_ERROR_SERVER_ERROR = "SUMMARY_SERVER_ERROR"
# llama-server's own error type constants. The field is server-controlled text,
# so any other value is dropped rather than forwarded.
_KNOWN_SERVER_ERROR_TYPES = frozenset({
    "invalid_request_error",
    "authentication_error",
    "not_found_error",
    "server_error",
    "permission_error",
    "not_supported_error",
    "unavailable_error",
    "exceed_context_size_error",
})


def _is_valid_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def _validate_sampling_descriptor(sampling: Any) -> Optional[Dict[str, Any]]:
    if sampling is None:
        return None
    if not isinstance(sampling, dict):
        raise ValueError("Invalid inference sampling descriptor.")
    validated: Dict[str, Any] = {}
    float_bounds = {
        "topP": (0.0, 1.0),
        "minP": (0.0, 1.0),
        "repeatPenalty": (0.5, 2.0),
        "presencePenalty": (-2.0, 2.0),
        "generalTemp": (0.0, 2.0),
        "generalPresencePenalty": (-2.0, 2.0),
    }
    for key, (low, high) in float_bounds.items():
        if key in sampling and sampling[key] is not None:
            val = sampling[key]
            if not _is_valid_number(val) or not (low <= float(val) <= high):
                raise ValueError(f"Invalid sampling parameter: {key}.")
            validated[key] = float(val)
    if "topK" in sampling and sampling["topK"] is not None:
        top_k = sampling["topK"]
        if not isinstance(top_k, int) or isinstance(top_k, bool) or not (0 <= top_k <= 1000):
            raise ValueError("Invalid sampling parameter: topK.")
        validated["topK"] = top_k
    return validated


def apply_inference_descriptor(runtime: Dict[str, Any], descriptor: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Apply bounded catalog-owned inference settings passed by main."""
    descriptor = descriptor or {}
    if not isinstance(descriptor, dict):
        raise ValueError("Invalid inference descriptor.")
    context = descriptor.get("contextTokens", LLAMA_CONTEXT_TOKENS)
    family = descriptor.get("family", "qwen")
    prompt_format = descriptor.get("promptFormat", "chatml")
    if not isinstance(context, int) or isinstance(context, bool) or not 4096 <= context <= 131072:
        raise ValueError("Invalid inference context budget.")
    if (family, prompt_format) not in (
        ("qwen", "chatml"), ("gemma", "gemma"), ("inkling", "chatml"), ("mistral", "mistral"),
    ):
        raise ValueError("Unsupported inference format.")
    normalized = dict(descriptor)
    if "sampling" in descriptor:
        validated_sampling = _validate_sampling_descriptor(descriptor.get("sampling"))
        if validated_sampling is not None:
            normalized["sampling"] = validated_sampling
    return {**runtime, "contextTokens": context, "inference": normalized}


class SummaryRuntimeError(ValueError):
    """Raised when the local summary runtime cannot be resolved safely."""


class LlamaServerHttpError(SummaryRuntimeError):
    """Typed HTTP failure from llama-server with whitelisted non-private details."""

    def __init__(self, message: str, *, code: str, details: Optional[Dict[str, Any]] = None) -> None:
        super().__init__(message)
        self.code = str(code)
        self.details: Dict[str, Any] = dict(details or {})


def _is_non_bool_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def classify_llama_server_http_error(
    exc: urllib.error.HTTPError,
    *,
    subject: str = "summary",
) -> LlamaServerHttpError:
    """Read a bounded HTTP error body from llama-server and map to a safe error.

    Never copies ``error.message`` or raw response text into the exception
    message or ``details``, because llama-server can quote the user's prompt.
    """
    try:
        status = int(exc.code)
    except (TypeError, ValueError):
        status = 0

    raw_bytes: Optional[bytes] = None
    try:
        # shortcut: the body read is size-bounded but has no deadline of its own, so a
        # server that stalls mid-body holds the job until the socket timeout of the
        # request; give this read a short timeout if a stalled error body is ever seen.
        data = exc.read(MAX_LLAMA_SERVER_ERROR_BYTES + 1)
        if isinstance(data, (bytes, bytearray)) and len(data) <= MAX_LLAMA_SERVER_ERROR_BYTES:
            raw_bytes = bytes(data)
    except (OSError, http.client.HTTPException, ValueError):
        raw_bytes = None
    finally:
        try:
            exc.close()
        except Exception:
            pass

    if not (400 <= status < 500) or not raw_bytes:
        return LlamaServerHttpError(
            f"Local {subject} server returned HTTP {status}.",
            code=SUMMARY_ERROR_SERVER_ERROR,
            details={"httpStatus": status},
        )

    try:
        parsed = json.loads(raw_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError):
        return LlamaServerHttpError(
            f"Local {subject} server returned HTTP {status}.",
            code=SUMMARY_ERROR_SERVER_ERROR,
            details={"httpStatus": status},
        )

    if not isinstance(parsed, dict):
        return LlamaServerHttpError(
            f"Local {subject} server returned HTTP {status}.",
            code=SUMMARY_ERROR_SERVER_ERROR,
            details={"httpStatus": status},
        )

    error_obj = parsed.get("error")
    error_dict = error_obj if isinstance(error_obj, dict) else {}
    raw_type = error_dict.get("type")

    if raw_type == "exceed_context_size_error":
        details: Dict[str, Any] = {}
        prompt_tokens = error_dict.get("n_prompt_tokens")
        context_tokens = error_dict.get("n_ctx")
        if _is_non_bool_int(prompt_tokens) and prompt_tokens >= 0:
            details["promptTokens"] = prompt_tokens
        if _is_non_bool_int(context_tokens) and context_tokens > 0:
            details["contextTokens"] = context_tokens
        if "promptTokens" in details and "contextTokens" in details:
            message = (
                f"Local {subject} prompt ({details['promptTokens']} tokens) "
                f"exceeds the model context ({details['contextTokens']} tokens)."
            )
        else:
            message = f"Local {subject} prompt exceeds the model context size."
        return LlamaServerHttpError(
            message,
            code=SUMMARY_ERROR_CONTEXT_OVERFLOW,
            details=details,
        )

    details = {"httpStatus": status}
    if isinstance(raw_type, str) and raw_type in _KNOWN_SERVER_ERROR_TYPES:
        details["serverErrorType"] = raw_type
    return LlamaServerHttpError(
        f"Local {subject} server rejected the request (HTTP {status}).",
        code=SUMMARY_ERROR_REQUEST_REJECTED,
        details=details,
    )


def decode_process_output(value: Any) -> str:
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode("utf-8", errors="replace")
    return str(value or "")


def normalize_platform(system: Optional[str] = None, machine: Optional[str] = None) -> Dict[str, str]:
    raw_system = (system or platform_module.system()).lower()
    raw_machine = (machine or platform_module.machine()).lower()

    if raw_system.startswith("windows"):
        os_name = "win32"
    elif raw_system == "darwin":
        os_name = "darwin"
    else:
        os_name = raw_system or "unknown"

    if raw_machine in ("amd64", "x86_64"):
        arch = "x64"
    elif raw_machine in ("arm64", "aarch64"):
        arch = "arm64"
    else:
        arch = raw_machine or "unknown"

    return {"platform": os_name, "arch": arch}


def get_platform_acceleration(platform: str, arch: str) -> str:
    if platform == "win32" and arch == "x64":
        return "cuda"
    if platform == "darwin" and arch == "arm64":
        return "metal"
    if platform == "linux" and arch == "x64":
        return "cuda"
    return "unsupported"


def default_llama_executable_name(platform: str) -> str:
    return "llama-cli.exe" if platform == "win32" else "llama-cli"


def find_llama_executable(runtime_dir: Path, executable_name: str) -> Path:
    # Prefer the extracted archive layout so platform libraries stay beside the
    # executable. This is required for Windows DLL loading and macOS dylibs.
    for root in (runtime_dir / "extract", runtime_dir):
        if not root.exists():
            continue
        direct = root / executable_name
        if direct.exists():
            return direct
        for candidate in sorted(root.rglob(executable_name)):
            if candidate.is_file():
                return candidate

    return runtime_dir / executable_name


def resolve_llama_runtime(
    *,
    runtime_dir: str,
    model_path: str,
    platform: Optional[str] = None,
    arch: Optional[str] = None,
) -> Dict[str, Any]:
    normalized = normalize_platform(platform, arch)
    acceleration = get_platform_acceleration(normalized["platform"], normalized["arch"])
    if acceleration == "unsupported":
        raise SummaryRuntimeError("Local summaries are not supported on this platform.")

    runtime_root = Path(runtime_dir)
    executable = find_llama_executable(runtime_root, default_llama_executable_name(normalized["platform"]))
    model = Path(model_path)

    if not executable.exists():
        raise SummaryRuntimeError(f"llama.cpp runtime not found: {executable}")
    if not model.exists():
        raise SummaryRuntimeError(f"Summary model file not found: {model}")

    return {
        "runtime": "llama.cpp",
        "platform": normalized["platform"],
        "arch": normalized["arch"],
        "acceleration": acceleration,
        "executable": str(executable),
        "modelPath": str(model),
        "contextTokens": LLAMA_CONTEXT_TOKENS,
        "gpuLayers": DEFAULT_GPU_LAYERS,
    }


def build_llama_cli_args(
    runtime: Dict[str, Any],
    *,
    prompt_path: str,
    temperature: float = 0.1,
    max_tokens: int = 2048,
) -> List[str]:
    if not runtime.get("executable") or not runtime.get("modelPath"):
        raise SummaryRuntimeError("Resolved llama.cpp runtime must include executable and modelPath.")
    if max_tokens <= 0:
        raise SummaryRuntimeError("max_tokens must be greater than 0.")
    if not _is_valid_number(temperature) or not (0.0 <= float(temperature) <= 2.0):
        raise SummaryRuntimeError("temperature must be a finite number between 0.0 and 2.0.")

    args = [
        str(runtime["executable"]),
        "--model",
        str(runtime["modelPath"]),
        "--file",
        str(prompt_path),
        "--ctx-size",
        str(runtime.get("contextTokens") or LLAMA_CONTEXT_TOKENS),
        "--n-gpu-layers",
        str(runtime.get("gpuLayers", DEFAULT_GPU_LAYERS)),
        "--temp",
        str(temperature),
        "--predict",
        str(max_tokens),
        "--no-display-prompt",
        "--no-warmup",
        # Force non-interactive single completion across all platforms.
        "--single-turn",
        "--simple-io",
    ]
    inference = runtime.get("inference") or {}
    # Legacy b9173 installs (before Repair upgrades them) still expect
    # --no-conversation for non-singleTurnOnly ChatML models.
    if (
        not inference.get("singleTurnOnly")
        and "llama-cpp-b9173-" in str(runtime["executable"])
    ):
        args.insert(args.index("--single-turn"), "--no-conversation")
    args.extend((
        "--reasoning",
        "auto" if inference.get("disableThinking") is False else "off",
    ))
    reasoning_effort = inference.get("reasoningEffort")
    if isinstance(reasoning_effort, str) and reasoning_effort in ("none", "minimal", "low", "medium", "high"):
        args.extend(("--reasoning-effort", reasoning_effort))
    reasoning_budget = inference.get("reasoningBudget")
    if isinstance(reasoning_budget, int) and not isinstance(reasoning_budget, bool):
        args.extend(("--reasoning-budget", str(reasoning_budget)))
    lazy_mode = inference.get("lazyMode")
    if isinstance(lazy_mode, str) and lazy_mode in ("auto", "on", "off"):
        args.extend(("--lazy-mode", lazy_mode))
    # Main sets this only when the installed build and model are known to support it.
    if inference.get("kvCacheType") == "q8_0":
        args.extend(("--cache-type-k", "q8_0", "--cache-type-v", "q8_0"))
    sampling = _validate_sampling_descriptor(inference.get("sampling"))
    if isinstance(sampling, dict):
        if _is_valid_number(sampling.get("topP")):
            args.extend(("--top-p", str(float(sampling["topP"]))))
        if isinstance(sampling.get("topK"), int) and not isinstance(sampling.get("topK"), bool):
            args.extend(("--top-k", str(sampling["topK"])))
        if _is_valid_number(sampling.get("minP")):
            args.extend(("--min-p", str(float(sampling["minP"]))))
        if _is_valid_number(sampling.get("repeatPenalty")):
            args.extend(("--repeat-penalty", str(float(sampling["repeatPenalty"]))))
        if _is_valid_number(sampling.get("presencePenalty")):
            args.extend(("--presence-penalty", str(float(sampling["presencePenalty"]))))
    if inference.get("singleTurnOnly"):
        args.extend(("--fit", "off"))
    return args

def build_llama_smoke_test_args(runtime: Dict[str, Any], *, prompt_path: str) -> List[str]:
    smoke_runtime = {
        **runtime,
        "contextTokens": runtime.get("contextTokens", LLAMA_CONTEXT_TOKENS) if runtime.get("inference") else LLAMA_SMOKE_CONTEXT_TOKENS,
    }
    args = build_llama_cli_args(smoke_runtime, prompt_path=prompt_path, max_tokens=LLAMA_SMOKE_PREDICT_TOKENS)
    return [*args, "--seed", "1", *(["--verbose"] if runtime.get("inference", {}).get("singleTurnOnly") else [])]


def sanitize_runtime_error_line(line: str, runtime: Optional[Dict[str, Any]] = None) -> str:
    cleaned = str(line or "")
    if runtime:
        for label, value in (("<model>", runtime.get("modelPath")), ("<llama-cli>", runtime.get("executable"))):
            if value:
                cleaned = cleaned.replace(str(value), label)
        executable = runtime.get("executable")
        if executable:
            cleaned = cleaned.replace(str(Path(str(executable)).parent), "<runtime>")
        model_path = runtime.get("modelPath")
        if model_path:
            cleaned = cleaned.replace(str(Path(str(model_path)).parent), "<model-dir>")
    cleaned = re.sub(r"(?<!\w)(?:[A-Za-z]:)?[/\\][^\s'\"]+", "<path>", cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()[:240]


def summarize_llama_failure(result: subprocess.CompletedProcess[str], runtime: Optional[Dict[str, Any]] = None) -> str:
    combined = f"{decode_process_output(result.stderr)}\n{decode_process_output(result.stdout)}"
    # Native loaders often follow an actionable allocation error with a generic
    # "failed to load model". Only classify explicit allocator diagnostics.
    diagnostic = decode_process_output(result.stderr).lower()
    if re.search(
        r"cuda error: out of memory|cuda_error_out_of_memory|cudamalloc[^\n]*out of memory"
        r"|cublas_status_alloc_failed|failed to allocate metal buffer"
        r"|ggml_(?:backend_)?metal[^\n]*failed to allocate|metal[^\n]*out of memory",
        diagnostic,
    ):
        return "The model ran out of GPU memory. Free GPU memory or choose a smaller model."
    if re.search(
        r"cannot allocate memory|std::bad_alloc|the paging file is too small"
        r"|failed to allocate buffer|ggml_gallocr[^\n]*failed to allocate",
        diagnostic,
    ):
        return "The runtime could not allocate memory. Close other apps or choose a smaller model."
    lines = [line.strip() for line in combined.splitlines() if line.strip()]
    for line in reversed(lines):
        lower = line.lower()
        if any(token in lower for token in ("error", "failed", "not found", "no such file", "cuda", "metal")):
            return sanitize_runtime_error_line(line, runtime)
    return sanitize_runtime_error_line(lines[-1], runtime) if lines else "llama.cpp exited without output."


_LLAMA_CLI_HELP_RE = re.compile(
    r"(?im)^available commands:[ \t]*(?:\r?\n[ \t]*/[^\r\n]*)*",
)
_LLAMA_CLI_EXITING_RE = re.compile(r"(?im)^\s*Exiting\.\.\.\s*$")
_LLAMA_CLI_PERF_RE = re.compile(
    r"(?im)^\s*\[\s*Prompt:.*?Generation:.*?\]\s*$",
)


def strip_llama_cli_chrome(raw_output: str) -> str:
    """Remove llama-cli banners/help/perf footers that are not model output."""
    output = str(raw_output or "")
    if not output:
        return ""
    output = _LLAMA_CLI_HELP_RE.sub("", output)
    output = _LLAMA_CLI_EXITING_RE.sub("", output)
    output = _LLAMA_CLI_PERF_RE.sub("", output)
    return output.strip()


def strip_llama_prompt_echo(raw_output: str, prompt_text: str) -> str:
    """Remove llama-cli's interactive prompt echo when it is clearly present.

    This is a safety net for the pinned llama-cli single-turn mode: some builds
    echo the prompt after a leading ">" marker even with --no-display-prompt.
    Avoid stripping arbitrary generated text that happens to contain the prompt.
    """
    output = strip_llama_cli_chrome(raw_output)
    prompt = str(prompt_text or "")
    if not output:
        return ""
    if not prompt:
        return output.strip()

    prompt_variants = [prompt]
    if "\n" in prompt:
        prompt_variants.append(prompt.replace("\n", "\r\n"))
    if "\r\n" in prompt:
        prompt_variants.append(prompt.replace("\r\n", "\n"))

    for prompt_variant in prompt_variants:
        prompt_index = output.find(prompt_variant)
        # Prompt echoes appear near process output start; cap the search so
        # generated text containing the prompt later is left intact.
        if prompt_index == -1 or prompt_index > 8192:
            continue
        prefix = output[:prompt_index].rstrip()
        if prefix.endswith(">"):
            return output[prompt_index + len(prompt_variant):].strip()

    # Some builds truncate long --file echoes ("... (truncated)"), so the full
    # prompt never appears in stdout. Prefer slicing after that sentinel so we
    # do not land on the schema example `{` embedded earlier in the echoed prompt.
    first_line = next((line.strip() for line in prompt.splitlines() if line.strip()), "")
    if first_line:
        marker_index = output.find(f"> {first_line}")
        if marker_index == -1 and len(first_line) > 80:
            candidate_index = output.find(f"> {first_line[:80]}")
            if 0 <= candidate_index <= 8192 and re.search(r"\.\.\.\s*\(truncated\)", output[candidate_index:], flags=re.IGNORECASE):
                marker_index = candidate_index
        if 0 <= marker_index <= 8192:
            after_marker = output[marker_index:]
            trunc_match = re.search(r"\.\.\.\s*\(truncated\)", after_marker, flags=re.IGNORECASE)
            search_region = after_marker[trunc_match.end():] if trunc_match else after_marker
            # Prefer the last top-level JSON object: generation output comes after
            # any echoed schema example that also starts with `\n{`.
            # Step over whole objects so a nested item on its own line is never the start.
            json_index = -1
            next_index = search_region.find("\n{")
            while next_index != -1:
                json_index = next_index
                object_end = find_json_object_end(search_region, next_index + 1)
                next_index = search_region.find("\n{", object_end) if object_end != -1 else -1
            if json_index != -1:
                return search_region[json_index + 1:].strip()
            if trunc_match:
                brace_index = search_region.find("{")
                if brace_index != -1:
                    return search_region[brace_index:].strip()
                return search_region.strip()

    return output.strip()

# One CUDA source (H-6). Node sets these for a Linux CUDA 13 llama.cpp build:
# every CUDA toolkit library the llama.cpp process maps must come from this
# root with this major. Driver libraries (libcuda, libnvidia-*) are excepted.
LLAMA_CUDA_ROOT_ENV = "AVANEVIS_LLAMA_CUDA_LIBRARY_ROOT"
LLAMA_CUDA_MAJOR_ENV = "AVANEVIS_LLAMA_CUDA_MAJOR"
LLAMA_MAPS_POLL_SECONDS = 0.1
LLAMA_MAPS_INITIAL_POLL_SECONDS = 0.005
_LLAMA_CUDA_TOOLKIT_LIBRARY = re.compile(
    r"^lib(?:cudart|cublas|cublasLt|cufft|cufftw|curand|cusparse|cusolver|nvrtc|nvrtc-builtins|nvJitLink|nvblas|nccl|cudnn[a-z_]*)\.so(?:\.[0-9]+)*$"
)
_LLAMA_CUDA_VERSIONED_LIBRARY = re.compile(r"^lib(?:cudart|cublas|cublasLt|nvrtc|nvJitLink|nvblas)\.so")
_LLAMA_CUDA_DRIVER_LIBRARY = re.compile(r"^libcuda\.so(?:\.[0-9]+)*$")


def inspect_llama_cuda_maps(
    allowed_root: str,
    maps_text: str,
    expected_major: str,
    *,
    realpath=posixpath.realpath,
) -> Dict[str, Any]:
    """Return the CUDA toolkit libraries a llama.cpp process mapped from outside
    ``allowed_root`` or with the wrong major, and whether the CUDA runtime and
    the NVIDIA driver were mapped. /proc maps paths are POSIX on every host."""
    root = realpath(allowed_root) if allowed_root else ""
    violations: List[str] = []
    seen = set()
    cudart_loaded = False
    driver_loaded = False
    for mapped in mapped_file_paths(maps_text):
        name = posixpath.basename(mapped)
        if _LLAMA_CUDA_DRIVER_LIBRARY.match(name):
            driver_loaded = True
            continue
        if mapped in seen or not _LLAMA_CUDA_TOOLKIT_LIBRARY.match(name):
            continue
        seen.add(mapped)
        real = realpath(mapped)
        inside = bool(root) and (real == root or real.startswith(root.rstrip("/") + "/"))
        right_major = not _LLAMA_CUDA_VERSIONED_LIBRARY.match(name) or bool(
            re.search(r"\.so\." + re.escape(str(expected_major)) + r"(?:\.|$)", name)
        )
        if name.startswith("libcudart.so") and right_major:
            cudart_loaded = True
        if not inside or not right_major:
            violations.append(mapped)
    return {"violations": violations, "cudartLoaded": cudart_loaded, "driverLoaded": driver_loaded}


def _read_process_maps(pid: int) -> Optional[str]:
    try:
        with open(f"/proc/{pid}/maps", "r", encoding="utf-8", errors="replace") as handle:
            return handle.read()
    except OSError:
        return None


def run_llama_process(args: List[str], *, timeout_seconds: int, cwd: str, env: Optional[Dict[str, str]] = None) -> subprocess.CompletedProcess:
    """Run llama.cpp. On a Linux CUDA 13 build, watch /proc/<pid>/maps and fail
    closed if a CUDA library loads from outside the pinned runtime, has the
    wrong major, or the CUDA runtime is never loaded (no CPU fallback)."""
    environ = os.environ if env is None else env
    root = str(environ.get(LLAMA_CUDA_ROOT_ENV) or "")
    major = str(environ.get(LLAMA_CUDA_MAJOR_ENV) or "")
    env_kwargs: Dict[str, Any] = {} if env is None else {"env": env}
    if not (sys.platform.startswith("linux") and root and major):
        return subprocess.run(
            args,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=False,
            timeout=timeout_seconds,
            cwd=cwd,
            **env_kwargs,
        )

    proc = subprocess.Popen(
        args,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=cwd,
        **env_kwargs,
    )
    deadline = time.monotonic() + timeout_seconds
    cudart_loaded = False
    driver_loaded = False
    while True:
        maps_text = _read_process_maps(proc.pid)
        if maps_text is not None:
            result = inspect_llama_cuda_maps(root, maps_text, major)
            cudart_loaded = cudart_loaded or result["cudartLoaded"]
            driver_loaded = driver_loaded or result["driverLoaded"]
            if result["violations"]:
                proc.kill()
                proc.communicate()
                raise SummaryRuntimeError(
                    f"llama.cpp loaded CUDA libraries from outside the pinned runtime or not CUDA {major}: "
                    + ", ".join(sorted(result["violations"])[:5])
                )
        poll_seconds = (
            min(LLAMA_MAPS_POLL_SECONDS, LLAMA_MAPS_INITIAL_POLL_SECONDS)
            if not (cudart_loaded and driver_loaded)
            else LLAMA_MAPS_POLL_SECONDS
        )
        try:
            stdout, stderr = proc.communicate(timeout=poll_seconds)
            break
        except subprocess.TimeoutExpired:
            if time.monotonic() > deadline:
                proc.kill()
                stdout, stderr = proc.communicate()
                raise subprocess.TimeoutExpired(args, timeout_seconds, output=stdout, stderr=stderr)
    if proc.returncode == 0 and not (cudart_loaded and driver_loaded):
        raise SummaryRuntimeError(
            f"llama.cpp did not load the CUDA {major} runtime and NVIDIA driver. CPU mode is not supported."
        )
    return subprocess.CompletedProcess(args, proc.returncode, stdout, stderr)


class _RejectRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def validate_loopback_server_url(server_url: str) -> Tuple[str, int]:
    """Ensure resident llama-server URL is strictly plain HTTP on 127.0.0.1."""
    raw = str(server_url or "").strip()
    parsed = urllib.parse.urlparse(raw)
    if (
        parsed.scheme != "http"
        or parsed.hostname != "127.0.0.1"
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path not in ("", "/")
        or parsed.query
        or parsed.fragment
    ):
        raise SummaryRuntimeError("Refusing non-loopback llama-server URL.")

    try:
        port = int(parsed.port or 0)
    except ValueError as exc:
        raise SummaryRuntimeError("Invalid llama-server port.") from exc
    if port < 1 or port > 65535:
        raise SummaryRuntimeError("Invalid llama-server port.")

    return f"http://127.0.0.1:{port}", port


def _validate_structured_messages(raw_messages: Any) -> Optional[List[Dict[str, str]]]:
    if not isinstance(raw_messages, list) or not raw_messages:
        return None
    validated: List[Dict[str, str]] = []
    for item in raw_messages:
        if not isinstance(item, dict):
            return None
        role = item.get("role")
        content = item.get("content")
        if role not in ("system", "user") or not isinstance(content, str):
            return None
        validated.append({"role": role, "content": content})
    return validated


def load_summary_prompt_messages(prompt_path: str) -> List[Dict[str, str]]:
    """Load structured [system, user] messages emitted by prompt builders.

    Never regex-splits arbitrary prompt text into ``role: system``; if no
    structured sibling sidecar exists, the entire prompt is sent strictly as
    ``role: user`` (H6).
    """
    path = Path(prompt_path)
    sidecar = path.with_name(f"{path.name}.messages.json")
    if sidecar.is_file() and not sidecar.is_symlink():
        try:
            parsed = json.loads(sidecar.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            parsed = None
        validated = _validate_structured_messages(parsed)
        if validated is not None:
            return validated
    prompt_text = path.read_text(encoding="utf-8")
    return [{"role": "user", "content": prompt_text}]


def _validate_response_format(value: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(value, dict):
        return None
    rf_type = value.get("type")
    if rf_type == "json_object":
        return {"type": "json_object"}
    if rf_type == "json_schema":
        js = value.get("json_schema")
        if isinstance(js, dict) and isinstance(js.get("schema"), dict):
            return value
    return None


def load_summary_prompt_schema(prompt_path: str) -> Optional[Dict[str, Any]]:
    """Load an optional structured JSON schema sidecar beside ``prompt_path``."""
    path = Path(prompt_path)
    sidecar = path.with_name(f"{path.name}.schema.json")
    if sidecar.is_file() and not sidecar.is_symlink():
        try:
            parsed = json.loads(sidecar.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            parsed = None
        return _validate_response_format(parsed)
    return None


def _llama_server_request_json(
    server_url: str,
    server_token: str,
    *,
    method: str,
    path: str,
    payload: Optional[Dict[str, Any]] = None,
    timeout_seconds: int = LLAMA_SERVER_META_TIMEOUT_SECONDS,
    max_bytes: int = MAX_LLAMA_SERVER_META_BYTES,
) -> Dict[str, Any]:
    """Perform a loopback, proxy-free, no-redirect JSON call to llama-server."""
    base_url, _port = validate_loopback_server_url(server_url)
    token = str(server_token or "").strip()
    if not token:
        raise SummaryRuntimeError("Missing llama-server bearer token.")
    headers = {"Authorization": f"Bearer {token}"}
    body: Optional[bytes] = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(payload, allow_nan=False).encode("utf-8")
    request = urllib.request.Request(f"{base_url}{path}", data=body, headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _RejectRedirects())
    try:
        with opener.open(request, timeout=timeout_seconds) as response:
            raw_bytes = response.read(max_bytes + 1)
            if len(raw_bytes) > max_bytes:
                raise SummaryRuntimeError("Local summary server response exceeded maximum allowed size.")
            raw_body = raw_bytes.decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        raise classify_llama_server_http_error(exc, subject="summary") from exc
    except urllib.error.URLError as exc:
        raise SummaryRuntimeError(f"Could not reach local summary server: {exc.reason}") from exc
    except (ConnectionError, http.client.HTTPException, TimeoutError) as exc:
        raise SummaryRuntimeError(SERVER_STOPPED_MESSAGE) from exc
    try:
        parsed = json.loads(raw_body)
    except json.JSONDecodeError as exc:
        raise SummaryRuntimeError("Local summary server returned invalid JSON.") from exc
    if not isinstance(parsed, dict):
        raise SummaryRuntimeError("Local summary server returned unexpected JSON.")
    return parsed


def fetch_llama_server_facts(
    server_url: str,
    server_token: str,
    *,
    timeout_seconds: int = LLAMA_SERVER_META_TIMEOUT_SECONDS,
) -> Tuple[Optional[int], Optional[int]]:
    """Read the active slot context size and the build number from ``GET /props``.

    Verified against llama.cpp b13171: ``default_generation_settings.n_ctx``
    reports the effective context after rounding or auto-fit, and ``build_info``
    is ``b<build>-<commit>``. Whatever the server does not report is None.
    """
    try:
        props = _llama_server_request_json(
            server_url,
            server_token,
            method="GET",
            path="/props",
            timeout_seconds=timeout_seconds,
        )
    except (SummaryRuntimeError, OSError, ValueError):
        return None, None
    defaults = props.get("default_generation_settings")
    n_ctx = defaults.get("n_ctx") if isinstance(defaults, dict) else None
    build = re.match(r"b([0-9]{1,9})(?:-|$)", str(props.get("build_info") or ""))
    return (
        n_ctx if _is_non_bool_int(n_ctx) and n_ctx > 0 else None,
        int(build.group(1)) if build else None,
    )


def count_llama_server_messages_tokens(
    runtime: Dict[str, Any],
    messages: List[Dict[str, str]],
    *,
    server_url: str,
    server_token: str,
    timeout_seconds: int = LLAMA_SERVER_META_TIMEOUT_SECONDS,
    template_state: Optional[Dict[str, Any]] = None,
) -> int:
    """Measure the exact prompt token count via ``/apply-template`` + ``/tokenize``.

    ``template_state`` lets a caller that counts many prompts stop asking for a
    template the server does not offer, or that keeps failing, instead of
    waiting for it again on every count.

    Verified against llama.cpp b13171 (Gemma 4 12B): applying the chat template
    with matching ``chat_template_kwargs`` and tokenizing with
    ``add_special=True, parse_special=True`` matches ``n_prompt_tokens`` exactly.
    Falls back to concatenating message contents with a small per-message margin
    when ``/apply-template`` is unavailable; ``template_state["exact"]`` says
    whether the last count was the exact one.
    """
    inference = runtime.get("inference") if isinstance(runtime, dict) else None
    inference = inference if isinstance(inference, dict) else {}
    apply_payload: Dict[str, Any] = {"messages": list(messages)}
    if inference.get("disableThinking") is not False:
        apply_payload["chat_template_kwargs"] = {"enable_thinking": False}

    rendered: Optional[str] = None
    fallback_overhead = 0
    if not (template_state and template_state.get("unavailable")):
        try:
            tpl_resp = _llama_server_request_json(
                server_url,
                server_token,
                method="POST",
                path="/apply-template",
                payload=apply_payload,
                timeout_seconds=timeout_seconds,
            )
            prompt_str = tpl_resp.get("prompt")
            if isinstance(prompt_str, str) and prompt_str:
                rendered = prompt_str
        except SummaryRuntimeError as exc:
            rendered = None
            if template_state is not None:
                failures = int(template_state.get("failures") or 0) + 1
                template_state["failures"] = failures
                rejected = getattr(exc, "code", None) == SUMMARY_ERROR_REQUEST_REJECTED
                if rejected or failures >= 2:
                    template_state["unavailable"] = True

    if rendered is None:
        rendered = "\n\n".join(str(msg.get("content") or "") for msg in messages)
        fallback_overhead = 16 * len(messages)
    if template_state is not None:
        template_state["exact"] = fallback_overhead == 0

    tok_resp = _llama_server_request_json(
        server_url,
        server_token,
        method="POST",
        path="/tokenize",
        payload={"content": rendered, "add_special": True, "parse_special": True},
        timeout_seconds=timeout_seconds,
    )
    tokens = tok_resp.get("tokens")
    if not isinstance(tokens, list):
        raise SummaryRuntimeError("Local summary server returned invalid token count response.")
    return len(tokens) + fallback_overhead


def run_llama_server_prompt(
    runtime: Dict[str, Any],
    *,
    prompt_path: str,
    max_tokens: int,
    server_url: str,
    server_token: str,
    temperature: float = 0.1,
    timeout_seconds: int = 900,
    messages: Optional[List[Dict[str, str]]] = None,
    response_format: Optional[Dict[str, Any]] = None,
) -> str:
    """Execute one summary prompt against the resident loopback llama-server."""
    if max_tokens <= 0:
        raise SummaryRuntimeError("max_tokens must be greater than 0.")
    if not _is_valid_number(temperature) or not (0.0 <= float(temperature) <= 2.0):
        raise SummaryRuntimeError("temperature must be a finite number between 0.0 and 2.0.")

    base_url, _port = validate_loopback_server_url(server_url)
    token = str(server_token or "").strip()
    if not token:
        raise SummaryRuntimeError("Missing llama-server bearer token.")

    resolved_messages = _validate_structured_messages(messages) if messages is not None else None
    if resolved_messages is None:
        resolved_messages = load_summary_prompt_messages(prompt_path)

    resolved_response_format = (
        _validate_response_format(response_format) if response_format is not None else load_summary_prompt_schema(prompt_path)
    ) or {"type": "json_object"}

    inference = runtime.get("inference") if isinstance(runtime, dict) else None
    inference = inference if isinstance(inference, dict) else {}
    sampling = _validate_sampling_descriptor(inference.get("sampling")) or {}

    request_payload: Dict[str, Any] = {
        "messages": resolved_messages,
        "temperature": float(temperature),
        "max_tokens": int(max_tokens),
        "stream": True,
        "cache_prompt": True,
        "response_format": resolved_response_format,
    }
    if "topP" in sampling:
        request_payload["top_p"] = sampling["topP"]
    if "topK" in sampling:
        request_payload["top_k"] = sampling["topK"]
    if "minP" in sampling:
        request_payload["min_p"] = sampling["minP"]
    if "repeatPenalty" in sampling:
        request_payload["repeat_penalty"] = sampling["repeatPenalty"]
    if "presencePenalty" in sampling:
        request_payload["presence_penalty"] = sampling["presencePenalty"]
    if inference.get("disableThinking") is not False:
        request_payload["chat_template_kwargs"] = {"enable_thinking": False}

    body = json.dumps(request_payload, allow_nan=False).encode("utf-8")
    request = urllib.request.Request(
        f"{base_url}/v1/chat/completions",
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        },
        method="POST",
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _RejectRedirects())
    try:
        with opener.open(request, timeout=timeout_seconds) as response:
            content_type = str(response.headers.get("Content-Type") or "").lower()
            if "text/event-stream" in content_type:
                chunks: List[str] = []
                total_bytes = 0
                # http.client ends readline() quietly when the server dies mid-reply, so only
                # [DONE] proves the text is complete.
                completed = False
                finish_reason: Optional[str] = None
                while True:
                    remaining = MAX_LLAMA_SERVER_RESPONSE_BYTES - total_bytes
                    raw_line = response.readline(remaining + 1)
                    if not raw_line:
                        break
                    total_bytes += len(raw_line)
                    if total_bytes > MAX_LLAMA_SERVER_RESPONSE_BYTES:
                        raise SummaryRuntimeError("Local summary server response exceeded maximum allowed size.")
                    line = raw_line.decode("utf-8", errors="replace").strip()
                    if not line or line.startswith(":") or not line.startswith("data:"):
                        continue
                    data_str = line[5:].strip()
                    if data_str == "[DONE]":
                        completed = True
                        break
                    try:
                        event = json.loads(data_str)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(event, dict):
                        continue
                    if event.get("error"):
                        raise SummaryRuntimeError("Local summary server returned an error.")
                    choices = event.get("choices") or []
                    if not choices or not isinstance(choices[0], dict):
                        continue
                    if choices[0].get("finish_reason") is not None:
                        finish_reason = str(choices[0]["finish_reason"])
                    delta = choices[0].get("delta")
                    if isinstance(delta, dict):
                        piece = str(delta.get("content") or "")
                    else:
                        msg = choices[0].get("message")
                        piece = str((msg or {}).get("content") or "") if isinstance(msg, dict) else ""
                    if piece:
                        chunks.append(piece)
                if not completed:
                    raise SummaryRuntimeError(SERVER_STOPPED_MESSAGE)
                if finish_reason == "length":
                    raise SummaryOutputTruncatedError(
                        "Local summary output reached the token limit before finishing."
                    )
                return "".join(chunks)

            raw_bytes = response.read(MAX_LLAMA_SERVER_RESPONSE_BYTES + 1)
            if len(raw_bytes) > MAX_LLAMA_SERVER_RESPONSE_BYTES:
                raise SummaryRuntimeError("Local summary server response exceeded maximum allowed size.")
            raw_body = raw_bytes.decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        raise classify_llama_server_http_error(exc, subject="summary") from exc
    except urllib.error.URLError as exc:
        raise SummaryRuntimeError(f"Could not reach local summary server: {exc.reason}") from exc
    except (ConnectionError, http.client.HTTPException) as exc:
        raise SummaryRuntimeError(SERVER_STOPPED_MESSAGE) from exc

    try:
        parsed = json.loads(raw_body)
    except json.JSONDecodeError as exc:
        raise SummaryRuntimeError("Local summary server returned invalid JSON.") from exc
    choices = parsed.get("choices") or []
    if not choices or not isinstance(choices[0], dict):
        raise SummaryRuntimeError("Local summary server returned no completion choices.")
    if str(choices[0].get("finish_reason") or "") == "length":
        raise SummaryOutputTruncatedError(
            "Local summary output reached the token limit before finishing."
        )
    message = choices[0].get("message") or {}
    return str(message.get("content") or "")


def llama_build_from_folder(runtime: Dict[str, Any]) -> Optional[int]:
    """The build number in the runtime's folder name. Store and legacy folders carry none."""
    build = re.search(r"llama-cpp-b(\d+)-", str(runtime.get("executable") or ""))
    return int(build.group(1)) if build else None


def _llama_cli_accepts_prompt_schema(runtime: Dict[str, Any]) -> bool:
    """Older llama-cli builds (seen on b12631) fail every prompt given a schema."""
    # shortcut: folders without a build id stay unconstrained;
    # pass the build from main if their llama-cli fallback needs the schema.
    build = llama_build_from_folder(runtime)
    return build is not None and build >= LLAMA_CLI_SCHEMA_MIN_BUILD


def run_llama_prompt(
    runtime: Dict[str, Any],
    *,
    prompt_path: str,
    max_tokens: int,
    temperature: float = 0.1,
    timeout_seconds: int = 900,
) -> str:
    server_url = str(runtime.get("serverUrl") or "").strip() if isinstance(runtime, dict) else ""
    if server_url:
        return run_llama_server_prompt(
            runtime,
            prompt_path=prompt_path,
            max_tokens=max_tokens,
            server_url=server_url,
            server_token=str(runtime.get("serverToken") or ""),
            temperature=temperature,
            timeout_seconds=timeout_seconds,
        )
    args = build_llama_cli_args(
        runtime,
        prompt_path=prompt_path,
        temperature=temperature,
        max_tokens=max_tokens,
    )
    response_format = load_summary_prompt_schema(prompt_path) or {}
    if response_format.get("type") == "json_schema" and _llama_cli_accepts_prompt_schema(runtime):
        # Same constraint as the server path; llama-cli wants the bare schema in a file.
        schema_path = Path(f"{prompt_path}.cli-schema.json")
        schema_path.write_text(json.dumps(response_format["json_schema"]["schema"]), encoding="utf-8")
        args.extend(("--json-schema-file", str(schema_path)))
    prompt_text = Path(prompt_path).read_text(encoding="utf-8")
    result = run_llama_process(
        args,
        timeout_seconds=timeout_seconds,
        cwd=str(Path(str(runtime["executable"])).parent),
    )
    if result.returncode != 0:
        raise SummaryRuntimeError("llama.cpp summary generation failed.")
    return strip_llama_prompt_echo(decode_process_output(result.stdout), prompt_text)


def smoke_test_llama_runtime(runtime: Dict[str, Any], *, timeout_seconds: int = 120) -> None:
    executable = runtime.get("executable")
    model_path = runtime.get("modelPath")
    if not executable:
        raise SummaryRuntimeError("Resolved llama.cpp runtime must include executable.")
    if not model_path:
        raise SummaryRuntimeError("Resolved llama.cpp runtime must include modelPath.")

    prompt_path = Path(model_path).with_name(".avanevis-llama-smoke.prompt.txt")
    prompt_path.write_text('{"summary":"ok","topics":[]}', encoding="utf-8")
    try:
        try:
            result = run_llama_process(
                build_llama_smoke_test_args(runtime, prompt_path=str(prompt_path)),
                timeout_seconds=timeout_seconds,
                cwd=str(Path(str(executable)).parent),
            )
        except subprocess.TimeoutExpired as exc:
            partial = subprocess.CompletedProcess(
                exc.cmd,
                returncode=124,
                stdout=exc.stdout or "",
                stderr=exc.stderr or "",
            )
            detail = summarize_llama_failure(partial, runtime)
            if detail == "llama.cpp exited without output.":
                detail = f"llama.cpp validation timed out after {timeout_seconds} seconds."
            raise SummaryRuntimeError(f"Local summary runtime validation failed: {detail}") from exc
    finally:
        try:
            prompt_path.unlink()
        except OSError:
            pass
    if result.returncode != 0:
        detail = summarize_llama_failure(result, runtime)
        raise SummaryRuntimeError(f"Local summary runtime validation failed: {detail}")
    if runtime.get("inference", {}).get("singleTurnOnly"):
        diagnostics = decode_process_output(result.stderr)
        offload = re.findall(r"offloaded (\d+)/(\d+) layers to GPU", diagnostics)
        if not offload or any(int(loaded) == 0 or loaded != total for loaded, total in offload):
            raise SummaryRuntimeError("Local summary runtime validation failed: the model could not load fully on the GPU.")


def build_summary_progress_event(
    *,
    meeting_id: str,
    phase: str,
    message: str,
    chunk_index: Optional[int] = None,
    chunk_total: Optional[int] = None,
    error_code: Optional[str] = None,
    error_details: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    event: Dict[str, Any] = {
        "meetingId": str(meeting_id),
        "phase": str(phase),
        "message": str(message),
    }
    if chunk_index is not None:
        event["chunkIndex"] = int(chunk_index)
    if chunk_total is not None:
        event["chunkTotal"] = int(chunk_total)
    if error_code:
        event["errorCode"] = str(error_code)
        if isinstance(error_details, dict):
            event["errorDetails"] = dict(error_details)
    return event
