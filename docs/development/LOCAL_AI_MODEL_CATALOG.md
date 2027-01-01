# Local AI Model Catalog Maintenance

This app keeps optional local AI add-on artifacts catalog-driven in `src/ai-addon/catalog/`, re-exported by `src/ai-addon-state.js`. Do not hard-code summary model or runtime filenames in renderer logic.

For v2.10.2, Python download children enforce `HF_HUB_DISABLE_XET=1` so
Hugging Face downloads use patched certifi rather than the independent native
Xet trust stack. Keep the hf-xet dependency pin for Hub dependency closure;
re-enable acceleration only after its trust handling is patched and qualified.

## Qwen3-ASR transcription

The [Qwen lock](../../build/qwen3-asr/qwen3-asr-models.lock.json) supplies file
sizes, digests and the precision recorded on success. Use Q8_0 for 0.6B
(1,006,809,760 bytes) and Q4_K for 1.7B. See the [Persian benchmark](qwen3-asr-accuracy.md).

Existing 0.6B Q4_K installations need **Repair** in Settings. Both files
belong to the same upstream revision. Setup checks the actual filename,
size and hash, then validates the staged replacement before swapping the
directory. A failed validation leaves the old files in place. No model is
downloaded automatically. Previously saved transcript metadata stays intact.

## TinyASR transcription

The [TinyASR lock](../../build/tinyasr/tinyasr-models.lock.json) holds the revision, sizes and digests of
every model, of the speech detector and of the language check. Which model a language uses is in
`src/renderer/language-model-helpers.js`.

## Rules

### Summary language policy

From `v0.5.4` the policy is `summary-language-v6`, and the
[local AI contract](contracts/local-ai.md) holds its rules: a summary is written in
the language its request names, in one of the 40 languages of
`src/summary-language-policy.js`, and no summary is refused because of its language.
A model's language label (`many`, `english`, `unstated`) is advice on the model card
and blocks nothing. The paragraphs below describe the policy up to `v0.5.3`
(`summary-language-v5`) and are kept as its record.

The installed `qwen3.5-9b-q4-k-m` model has bounded local synthetic evidence for
`en/es/fr/de/zh/ja/it/pa/hi/ko/pt`, including Chinese and Panjabi script cases.
See [the recorded checks and limits](V2_10_SUMMARY_QUALIFICATION.md).
`src/summary-language-policy.js` owns eligibility and policy revision;
add-on status exposes it without inference or downloads.
All 7 active models plus the 5 retired models (`qwen3.5-9b-q4-k-m`, `qwen3.5-4b-q4-k-m`, `gemma-4-e4b`,
`gemma-4-12b`, `bonsai-2-9b-q2-0`, `bonsai-2-27b-q2-0`, `bonsai-2.5-27b-q2-0`,
`ministral-3-14b`, `gemma-4-26b-a4b`, `qwen3.8-27b`, `qwen4-35b-a3b`, and
`inkling-2-mini`) now unlock local Summaries in all 11 supported languages
(`en/es/fr/de/zh/ja/it/pa/hi/ko/pt`) on `win32/x64`, `darwin/arm64`, and
`linux/x64` after device and runtime checks.
Native per-model and per-platform summary-language qualification beyond
`qwen3.5-9b-q4-k-m` and Apple Silicon Gemma 4 E4B/12B (see the [v3.1 checks](V3_1_QUALIFICATION.md))
remains ongoing. Existing platform runtime admission still applies.
Generation requires transcript-language confirmation tied to its hash; chunk,
merge and repair share that language, and the selected local model checks prose
language before committing sidecars.

### Artifact and setup rules

- Keep AvaNevis local-only: no cloud diarization, cloud summarization, telemetry, or background uploads.
- Summary model and runtime downloads must be explicit user-triggered setup actions.
- Speaker diarization setup must be explicit and stays under Electron `userData`. Speakrs 0.8 uses direct model files at an immutable upstream revision.
- Speakrs uses the live NVIDIA driver gate on Windows and Linux and CoreML on Apple Silicon. Linux Summaries & Chat uses a separate CUDA 13 driver gate and pinned libraries. See the [local AI contract](contracts/local-ai.md) for thresholds and legacy-install behavior.
- Setup downloads must emit redacted progress, support cancellation, keep a stopped download only as a part under its pin (see the [local AI contract](contracts/local-ai.md)), clean partial `.download` files, and preserve any previously valid install when cancellation happens during validation. Redaction must cover bearer tokens, legacy `Authorization: token ...`, `token=` / `access_token=` / `api_key=` query parameters, `X-Api-Key`, and URL credentials.
- Pin every downloadable summary model and runtime artifact by immutable URL, filename, and SHA-256 checksum.
- Summary model/runtime download URLs must use HTTPS and an allowed artifact host. The allowlist is derived from catalog **download-related** keys only (`downloadUrl`, `url`, `indexUrl`, `extraIndexUrls`) plus known GitHub/Hugging Face/PyPI redirect hosts listed explicitly in `DOWNLOAD_REDIRECT_HOSTS` (`src/ai-addon/download-helpers.js`). `licenseUrl` / `releaseUrl` / docs links must not expand the allowlist. Do **not** wildcard `*.hf.co` / `*.huggingface.co`; when HF/Xet rotates CDN subdomains, add the new host to that set. HF-hosted summary models download through the same downloader; the bundled Python `huggingface_hub` helper, which bypasses the JS allowlist, is asked only when the source cannot be reached or is blocked, and its files still require pinned SHA-256 verification. Arbitrary HTTPS hosts remain blocked.
- Hugging Face summary model artifacts should download through the bundled Python `huggingface_hub` HTTP path when available. Keep it unauthenticated for public GGUF models (`token=False` / implicit token disabled), confine both temporary and final paths to the managed cache, and keep post-download SHA-256 verification in the app.
- Prefer official model-owner GGUF artifacts. If unavailable, use established community quantizations with immutable revision URLs.
- Keep context, native prompt format and CLI flags bound to the model and its pinned runtime. Setups test explicitly selected models and inference stays local.
- Store artifacts under Electron `userData` via the AI add-on cache helpers so app updates do not remove installed add-ons.
- Speakrs is token-free and must not inspect, decrypt, or store Hugging Face tokens.
- Adding or renaming a speaker engine must keep Settings About credits, `THIRD_PARTY_NOTICES.md`, and `tests/js/legal-notices.test.js` in sync.

### Summaries & Chat model library

The catalog is organized into three hardware tiers (`Compact`, `Balanced`, and
`High-Capability`) so Settings stays scannable across 7 active curated models
(plus 5 retired entries kept pinned for existing installations):

- **Compact:** Prism ML `bonsai-2-9b-q2-0`
  (`prism-ml/Ternary-Bonsai-2-9B-gguf` `Q2_0`, 2,556,640,128 bytes).
- **Balanced:** `qwen3.5-9b-q4-k-m` (5.68 GB, default), official ggml-org
  `gemma-4-12b` (`Q4_0`, 7,219,673,216 bytes), and Prism ML
  `bonsai-2.5-27b-q2-0` (`prism-ml/Ternary-Bonsai-2.5-27B-GGUF` `Q2_0`,
  7,673,194,848 bytes; replaces `bonsai-2-27b-q2-0`, which remains usable for
  existing installs until removed and migrates uninstalled Chat threads).
- **High-Capability:** official ggml-org `gemma-4-26b-a4b` (`Q4_0`,
  14,618,145,824 bytes), `qwen4-35b-a3b` (`unsloth/Qwen4-35B-A3B-GGUF` 2-shard
  `UD-IQ2_XXS`, 23,396,782,368 bytes total: `11,876,524,128` B resident MoE
  weights + `11,520,258,240` B lazy-loaded 20B PLE n-gram shard), and
  `inkling-2-mini` (`IQ4_NL`, 17,627,940,768 bytes).
- **Retired (hidden from new installs, kept pinned for existing installs with
  a "No longer recommended" label, suggested replacement text, and runtime-only
  Repair when weights are intact):** `bonsai-2-27b-q2-0` (replaced by
  `bonsai-2.5-27b-q2-0`), `ministral-3-14b` (`unsloth/Ministral-3-14B-Instruct-2512-GGUF`
  `Q4_K_M`, 8,239,067,840 bytes; replaced by `bonsai-2.5-27b-q2-0`, retired on
  repo qualification evidence), plus `qwen3.5-4b-q4-k-m` (2.74 GB; suggested
  replacement `bonsai-2-9b-q2-0`), `gemma-4-e4b` (`Q4_0`, 4,590,807,392 bytes;
  suggested replacement `qwen3.5-9b-q4-k-m`), and `qwen3.8-27b`
  (`unsloth/Qwen3.8-27B-GGUF` `UD-Q4_K_M`, 16,564,259,744 bytes; suggested
  replacement `qwen4-35b-a3b`) retired by owner catalogue-trim decision on
  `2026-12-21` (no head-to-head repo comparison claiming their replacements
  outperform them).

Bonsai 2 (`9B` — the smallest tier available upstream; Bonsai 2.5 shipped at `27B`
only) and Bonsai 2.5 (`27B`) use stock `Q2_0` on upstream `llama.cpp` `b13368`
(upgraded from `b13171`; while `PTQ1_0`, `PQ2_0`, and `-mtp` speculative variants target the custom
`PrismML-Eng/llama.cpp` fork). Both Bonsai models (`2 9B` and `2.5 27B`) and
`qwen3.8-27b` pass `--reasoning off`,
`--reasoning-effort none`, and `--reasoning-budget 0` to preserve output tokens
for structured responses; `qwen4-35b-a3b` passes `--reasoning off`,
`--reasoning-budget 0`, and `--lazy-mode auto` (omitting `--reasoning-effort none`,
which Qwen4's Jinja template rejects in favor of `off`/`low`/`high`/`xhigh`,
and lazy-reading the 20B PLE n-gram shard from disk for `12.48 GiB` Metal 32k
peak RSS on Apple M4 Pro while hard-blocking 12 GB discrete GPUs such as RTX
4070 as `needs_more_memory`); whereas `inkling-2-mini` passes
`--reasoning auto`, `--reasoning-effort minimal`, and `--reasoning-budget 256`
(with `[Start thinking]...[End thinking]` output stripping).
The catalog uses text weights with a 32,768-token context window. Memory tiers
are advisory, Linux CUDA fit uses measured allocation floors for Bonsai 2
`9B`, legacy `bonsai-2-27b-q2-0`, and `bonsai-2.5-27b-q2-0` (`9,550 MiB` at
32k on `b12631`), and Apple Silicon fit for `bonsai-2.5-27b-q2-0` uses its
measured `b12631` Metal 32k peak RSS floor (`10,332,700,672` B / `9.62 GiB` in
`src/ai-addon/catalog/model-catalog.js`, alongside its `16 GiB` advisory unified tier). The
[qualification record](V3_2_QUALIFICATION.md) lists verified pins,
measurements and platform checks.

Since v0.5.5, all catalog summary models (Qwen3.5, Gemma 4,
Bonsai 2 `9B`, Bonsai 2.5 `27B`, Ministral 3 14B, Qwen 3.8 27B, Qwen 4 35B-A3B,
and Inkling 2 Mini) default to official `ggml-org/llama.cpp` `b13368`: CUDA 13.5
on Windows x64 and Linux x64 and Metal on macOS arm64
(`CURRENT_SUMMARY_RUNTIME_ARTIFACTS`). What was and was not tested on that build is in
[DEPENDENCY_UPDATES_2026-12.md](DEPENDENCY_UPDATES_2026-12.md).
Windows 11 RTX 4070 32k runtime comparisons and their limits are recorded in the
[qualification record](V3_2_QUALIFICATION.md).
Existing installations since v0.5.1 (`b13171`, `B13171_SUMMARY_RUNTIME_ARTIFACTS`),
v0.5.0 installations (`b13023` CUDA 13.5 and Metal,
`SUMMARY_RUNTIME_CUDA13_ARTIFACTS`) and CUDA 12 shared runtime installations (`b13023` CUDA 12.4/12.8,
`b12631`, and Qwen3.5 `b9173` / ai-dock `v0.3.0`) remain registered
(`B13023_SUMMARY_RUNTIME_ARTIFACTS`, `B12631_SUMMARY_RUNTIME_ARTIFACTS`,
`LEGACY_SUMMARY_RUNTIME_IDS`, `getSummaryRuntimeById`) and accepted by
`checkSummaryRuntimeCache` (with full pinned SHA-256 verification) as
legacy-install continuity (`runtimeOutdated: true`) so existing installs keep
working until the user runs Repair to move to the current build and remove the old files.
Existing private runtimes remain readable until verified adoption. Check the hardware
results and remaining gates in the [v3.1 qualification record](V3_1_QUALIFICATION.md),
[v3.2 qualification record](V3_2_QUALIFICATION.md), and [v0.5.0 qualification record](V0_5_QUALIFICATION.md).

Inkling 2 Mini uses the official ggml-org `IQ4_NL` pin and is wired to the
shared `b13368` runtime (`b12631` and later carry
the loop-layer scale fix `690b87d8`) with 32,768-token context, bounded
minimal-reasoning settings (`--reasoning auto`, `--reasoning-effort minimal`,
`--reasoning-budget 256`), language-check reasoning-budget token
headroom (`96 + min(reasoningBudget, 512)`), and truncated single-line CLI
prompt-echo stripping (`17.88 GiB` peak RSS verified on Apple Silicon M4 Pro
Metal 32k). The memory recommendation is 24 GiB VRAM or 32 GiB unified memory.
Setup checks the device's reported memory and validates full GPU offload at 32k
before enabling Chat. Working-memory recommendations remain advisory.
[v3.2 qualification record](V3_2_QUALIFICATION.md)

### Linux and Windows summary runtime pins (H-6: CUDA 13.5 default)

New Windows and Linux Summaries & Chat installs for every catalog model use
`CURRENT_SUMMARY_RUNTIME_ARTIFACTS` (CUDA 13.5 since `H-6`, `b13368` since v0.5.5):
- Linux: `llama-cpp-b13368-linux-x64-cuda-13.5`, official `ggml-org/llama.cpp`
  `b13368` Ubuntu CUDA 13.5 x64 paired with
  `cudart-llama-b13368-bin-ubuntu-cuda-13.5-x64.tar.gz` (`libcudart.so.13`,
  `libcublas.so.13`, `libcublasLt.so.13`; no NCCL dependency, no managed CUDA 12
  tree dependency). Linux checks the live CUDA 13 GPU/driver gate
  (`src/main-process/linux-summary-cuda.js`) and verifies single-source `.so.13`
  loading via `/proc/<pid>/maps`.
- Windows: `llama-cpp-b13368-win32-x64-cuda-13.5`, official `b13368` Windows
  CUDA 13.5 x64 paired with `cudart-llama-bin-win-cuda-13.5-x64.zip` (Store MSIX
  bundles only the trimmed CUDA 13.5 `llama.cpp` binaries per Decision `S1-A`,
  rejecting CUDA 12 `ggml-cuda.dll`).

v0.5.0 installs keep the `b13023` CUDA 13.5 build
(`cudart-llama-b13023-bin-ubuntu-cuda-13.5-x64.tar.gz` on Linux) until Repair. It is reported as
outdated without `legacyCudaMajor`, so the CUDA 12 upgrade card does not list it.

Pre-H-6 CUDA 12 pins remain registered only for legacy-install continuity until
Repair: the legacy Linux Qwen3.5 summary lane uses
`llama-cpp-v0.3.0-linux-x64-cuda-12.8`: ai-dock's MIT llama.cpp v0.3.0 CUDA 12.8
amd64 release paired with the pinned NVIDIA CUDA runtime and NCCL wheels. The
NCCL wheel is used only by the legacy Linux Qwen3.5 summary runtime and carries
the NVIDIA Software License Agreement at `nvidia/nccl/lib/LICENSE.txt`. Legacy
CUDA 12 continuity also retains `llama-cpp-b13023-linux-x64-cuda-12.8`
(`cudart-llama-b13023-bin-ubuntu-cuda-12.8-x64.tar.gz`),
`llama-cpp-b13023-win32-x64-cuda-12.4` (`cudart-llama-bin-win-cuda-12.4-x64.zip`),
`B12631_SUMMARY_RUNTIME_ARTIFACTS`, and `b9173` (Windows/macOS Qwen3.5).
All official CUDA archives are covered by the
[NVIDIA CUDA Toolkit EULA](https://docs.nvidia.com/cuda/eula/index.html).
The release archives, wheel sizes, SHA-256 values, extracted regular-file pins,
and license links live in `src/ai-addon/catalog/` and the v2.9 / v3.1 / v3.2 /
v0.5.0 qualification records.

### Historical v0.5.0 runtime and model catalog assessment (2026-12-06)

The first three decisions below record the pre-Workstream-H assessment. Current Windows and Linux GPU locks use `onnxruntime-gpu 1.32.0` and CUDA 13. Direct packages bundle the CPU `int8` and Apple Silicon Metal runtime on their respective platforms. See the [bundled runtime contract](contracts/local-ai.md#bundled-parakeet-base-runtime-direct-builds) and the [GPU qualification record](V0_5_QUALIFICATION.md).


- **`llama.cpp` `b13023` (Accept — CUDA 12 default + CUDA 13.5 cataloged):** Published `2026-12-05T22:51:14Z` at commit `7258196bf3df9cd7d78e8a00111f5412cf8c55da` (16 commits ahead of `b13007`; release `https://github.com/ggml-org/llama.cpp/releases/tag/b13023`). Unified default artifacts (`B13023_SUMMARY_RUNTIME_ARTIFACTS`): `llama-cpp-b13023-win32-x64-cuda-12.4` (`llama-b13023-bin-win-cuda-12.4-x64.zip` `375,825,095` B / expanded `877,344,029` B + `cudart-llama-bin-win-cuda-12.4-x64.zip` `391,443,627` B / expanded `574,138,880` B), `llama-cpp-b13023-darwin-arm64-metal` (`llama-b13023-bin-macos-arm64.tar.gz` `17,087,465` B / expanded `44,147,094` B), and `llama-cpp-b13023-linux-x64-cuda-12.8` (`llama-b13023-bin-ubuntu-cuda-12.8-x64.tar.gz` `229,947,602` B / expanded `293,707,678` B + `cudart-llama-b13023-bin-ubuntu-cuda-12.8-x64.tar.gz` `594,373,365` B / expanded `868,893,264` B; no NCCL dependency). Structured CUDA 13.5 artifacts (`SUMMARY_RUNTIME_CUDA13_ARTIFACTS`): `llama-cpp-b13023-win32-x64-cuda-13.5` (`llama-b13023-bin-win-cuda-13.5-x64.zip` `234,970,348` B / expanded `293,111,581` B, trimmed core binaries+DLLs+license `279,247,645` B / `27` files for Store bundling + `cudart-llama-bin-win-cuda-13.5-x64.zip` `426,314,199` B / expanded `554,866,512` B) and `llama-cpp-b13023-linux-x64-cuda-13.5` (`llama-b13023-bin-ubuntu-cuda-13.5-x64.tar.gz` `233,870,844` B / expanded `304,874,262` B + `cudart-llama-b13023-bin-ubuntu-cuda-13.5-x64.tar.gz` `444,080,290` B / expanded `609,742,080` B; no NCCL dependency). Live CachyOS x86_64 + RTX 4070 (driver `620.85.02`, CUDA UMD `13.5`) hardware smoke passed on both `llama-b13023-bin-ubuntu-cuda-12.8-x64` and `llama-b13023-bin-ubuntu-cuda-13.5-x64` (`llama-cli --version` = `1.1.1-dev (build 13023, commit 7258196bf)`, `llama-cli --list-devices` = `CUDA0: NVIDIA GeForce RTX 4070`, `llama-server --version` OK, zero missing `ldd` deps, zero `libnccl.so.2`, all required CLI/server flags verified), and Windows x64 RTX 4070 (driver `621.47`) smokes passed on both `b13023` CUDA `12.4` and `13.5` (`llama-cli.exe` / `llama-server.exe` on `bonsai-2-9b-q2-0`), `ctranslate2==4.9.2` CUDA `float16`, and `parakeet-onnx-win-cuda-v1` ([V0_5_QUALIFICATION.md](V0_5_QUALIFICATION.md)). Legacy `b9173`/`v0.3.0` (Qwen3.5) and `b12631` (`B12631_SUMMARY_RUNTIME_ARTIFACTS` / `LEGACY_SUMMARY_RUNTIME_IDS` / `getSummaryRuntimeById` / `checkSummaryRuntimeCache`) continuity is preserved.
- **`ctranslate2==4.9.2` & direct CUDA 12 wheel pins (Hold `cu12` pins):** `ctranslate2 4.9.2` links CUDA 12 (`cublas64_12.dll` / `libcublas.so.12`) + cuDNN 9 (`cudnn64_9.dll` / `libcudnn.so.9`) with no CUDA 13 ABI/wheels; `nvidia-cublas-cu12 12.9.3.13` ships Linux wheels only (no `win_amd64` wheel), so `12.9.2.10` stays pinned across `windows-cuda.lock.json`, `linux-cuda-runtime-catalog.js`, and Parakeet locks for cross-platform parity; cuDNN refresh is deferred pending Windows + Linux hardware qualification.
- **Parakeet runtime locks (`build/parakeet/*.lock.json`) — Hold `onnxruntime-gpu 1.23.2`, pin `parakeet-mlx 0.8.0` & CPU `int8` locks:** `onnxruntime-gpu 1.27.0–1.32.0` switched from CUDA 12 to CUDA 13 (`nvidia-cuda-runtime~=13.0`, `nvidia-cudnn-cu13~=9.0`), making `1.32.0` incompatible with AvaNevis's `cudaMajor: 12` stack; `onnx-asr 0.12.0` (already latest) excludes `1.24.1`, `1.25.*`, and `1.26.0`, so `1.23.2` remains the qualified CUDA 12 pin. `parakeet-mlx 0.8.0` (`parakeet_mlx-0.8.0-py3-none-any.whl`, `42,856` B, SHA-256 `8055de83bb75097d3286ce68168356db9abe72431bd8c0b719bc5661ec5b2f0c`) is pinned in `build/parakeet/macos-metal.lock.json` for `parakeet-tdt-0.6b-v3`. `build/parakeet/windows-cpu.lock.json` and `build/parakeet/linux-cpu.lock.json` pin `onnx-asr 0.12.0` (`5e7ceca454609819ea7833f61e2302e0c8f6ece4f8a78b66c5daba53cb51de4a`) with `usesBundledOnnxRuntime: true` and zero CUDA/GPU wheels for CPU `int8` execution.
- **`ggml-org/Inkling-2-Mini-GGUF` commit `0bdc5806` (Hold existing `e8a2cecf` pin):** `Inkling-2-Mini-IQ4_NL.gguf` is byte-identical (`17,627,940,768` B, SHA-256 `cbdf3fa9...`). Commits `669396b9` and `0bdc5806` only added `Inkling-2-Mini-NVFP4.gguf` and updated `README.md`/`.gitattributes`. Switching to `NVFP4` is deferred pending cross-backend GPU kernel qualification.
- **`Qwen4-35B-A3B` (`H-18`, Promoted into `v0.5.0` via `unsloth/Qwen4-35B-A3B-GGUF` 2-shard `UD-IQ2_XXS`, closing the 2026-12-06 `ggml-org/Qwen4-35B-A3B-GGUF` deferral):** Apache-2.0, `qwen4exp` 35B MoE (3B active + 20B PLE n-gram table), pinned at immutable revision `3260a77d6f04ad2a5b227b1915b6a1d148140fad` (`23,396,782,368` B / `23.40 GB` total across `UD-IQ2_XXS/Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf` `11,876,524,128` B SHA-256 `a3279790ac5ed52479275f9d7877f473f98261620541184d51a46d4414e2cc3b` and `UD-IQ2_XXS/Qwen4-35B-A3B-UD-IQ2_XXS-00002-of-00002.gguf` `11,520,258,240` B SHA-256 `419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4`). Runs on the existing shared `llama.cpp b13023` runtime with `--reasoning off --reasoning-budget 0 --lazy-mode auto` (lazy-reading the 20B PLE n-gram shard from disk; `12.37 GiB` CLI / `12.47–12.53 GiB` server Metal 32k peak RSS, `509.4` prompt / `53.9` gen t/s on Apple M4 Pro; 12 GB discrete GPUs such as RTX 4070 hard-block as `needs_more_memory` before download, while 24–32+ GiB Apple Silicon Macs and 24+ GiB CUDA GPUs admit cleanly). See [V0_5_QUALIFICATION.md](V0_5_QUALIFICATION.md).
- **`ggml-org/Qwen3.8-Flash-Next-GGUF` (Reject / Defer):** Non-Apache `qwen-community-1.0` license (>100M MAU / $20M commercial clause), experimental `qwen4exp` 125B MoE (6B active + 51B n-gram = 176.9B params), 2-shard `IQ4_NL` is `102.05 GB` (`Q2_K` `83.13 GB`), requiring 128 GB+ unified memory.
- **`parakeet-tdt-0.6b-v3` (Promoted into `v0.5.0` — replaces v2; GPU `fp32` + CPU `int8`):** `CC-BY-4.0`, 25 European languages (`bg, hr, cs, da, nl, en, et, fi, fr, de, el, hu, it, lv, lt, mt, pl, pt, ro, sk, sl, es, sv, ru, uk`); replaces `parakeet-tdt-0.6b-v2` for new installs (existing v2 installs remain readable/cleanable via `LEGACY_PARAKEET_MODEL_ID`).
  - **Download sources:** from `v0.5.1`, the app downloads its own copies first and the repositories below second. See [Speech model hosting](MODEL_HOSTING.md).
  - **ONNX (`istupakov/parakeet-tdt-0.6b-v3-onnx`, revision `12905fe4f1766394867ef901b8ef4673a1f4fe2b`, from `v0.5.1`):**
    - Shared files: `config.json` (`221` B, `eaab520009b972fb278a2ecdadb80661031aac7d14cda8b23b6a89eefe1ddd1c`), `vocab.txt` (`93,939` B, unchanged from `8f23f0c`), `nemo128.onnx` (`138,778` B, `52a876971ab68a567d3654ae5790234601146ca2808381204e00fdc5b99a3c07`).
    - CUDA `fp32` (`2,552,539,911` B total): `decoder_joint-model.onnx` (`72,520,894` B, `71908bef686a06e9be1c75479cc9137bd577709ad1384bd197e432c1dc1da583`), `encoder-model.onnx` (`3,410,015` B, `81107a685fe531b58219307cc59d10028d9253c65eade7aafac4f5c1827c86e9`), `encoder-model.onnx.data` (`2,476,376,064` B, `81b62fa5b3f59c1efa380f7f8cf7ad58b524b77b1a7a4885b0f215212d0fc949`).
    - CPU `int8` (`666,665,192` B total): `decoder_joint-model.int8.onnx` (`30,045,854` B, `f47653b884df8e3ff8fb8153140398c2e3cbc76ef90d1265e2051041e6822c2c`), `encoder-model.int8.onnx` (`636,386,400` B, `e8d4ad9e39f32d3fa75d7b688bd125fb9e4e471f84ef633254d8407982c80642`).
    - Why it was adopted: comparison with the previous files.
  - **Previous ONNX files (`v0.5.0`, revision `8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce`):**
    - That commit left the upstream history in December 2026 and returns 404, so `v0.5.0` can no longer install Parakeet on Windows or Linux. Commit `96a516af41686ac16739edcdf3f3292d8cab5789` still served the same bytes on `2026-12-17`. `v0.5.1` asks for Repair to replace these files; recordings transcribed with them stay valid.
    - Shared files: `config.json` (`97` B, `666903c76b9798caf2c210afd4f6cd60b08a8dbf9800ec8d7a3bc0d2148ac466`), `vocab.txt` (`93,939` B, `d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d`), `nemo128.onnx` (`139,764` B, `a9fde1486ebfcc08f328d75ad4610c67835fea58c73ba57e3209a6f6cf019e9f`).
    - CUDA `fp32` (`2,549,954,789` B total): `decoder_joint-model.onnx` (`72,520,893` B, `e978ddf6688527182c10fde2eb4b83068421648985ef23f7a86be732be8706c1`), `encoder-model.onnx` (`41,770,866` B, `98a74b21b4cc0017c1e7030319a4a96f4a9506e50f0708f3a516d02a77c96bb1`), `encoder-model.onnx.data` (`2,435,420,160` B, `9a22d372c51455c34f13405da2520baefb7125bd16981397561423ed32d24f36`).
    - CPU `int8` (`670,619,803` B exact sum / `670.6 MB`): `decoder_joint-model.int8.onnx` (`18,202,004` B, `eea7483ee3d1a30375daedc8ed83e3960c91b098812127a0d99d1c8977667a70`), `encoder-model.int8.onnx` (`652,183,999` B, `6139d2fa7e1b086097b277c7149725edbab89cc7c7ae64b23c741be4055aff09`).
  - **Silero VAD (`istupakov/silero-vad-onnx`, revision `b3e3ee3cce4c11ceb63b1a0b229d916069c1ddf6`):** `silero_vad.onnx` (`2,327,524` B, `1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3`).
  - **MLX (`mlx-community/parakeet-tdt-0.6b-v3`, revision `ed2b7e8c15f9aaa0b5772e2efb986255eaef7e15`, `2,508,532,829` B total):**
    - `config.json` (`244,093` B, `f320f1292511f34ec47f513755fe20fd01dbfc09a925d42730e66059a6e1ef4c`), `model.safetensors` (`2,508,288,736` B, `05e01c7f396c298cf7d23f61da7b504adeab698f0aaeafd9c82d198625464592`).
    - Runtime since `v0.5.5`: `parakeet-mlx 0.8.2` (`parakeet_mlx-0.8.2-py3-none-any.whl`, `42,908` B, `11625f3a01dc7255619355bbb8492c1f02b3cb13206ee8d059f8f621dab8d6ef`), which no longer decodes a last window that holds only overlap; pins in `build/parakeet/macos-metal.lock.json`.
    - Runtime until `v0.5.4`: `parakeet-mlx 0.8.1` (`parakeet_mlx-0.8.1-py3-none-any.whl`, `42,857` B, `cd3cfcd4bfb3cd2ecf6918dc44dbb2ae81a624c020b3afe811544a0cf6e7e889`; `v0.5.1` `executionPrecision: "bfloat16"` `lockDigest` `603f70ed8d522f267efcd6c535dc08593c617ba1cb2df8397d633fe78a46012b`, updated from `v0.5.0` `float32` `f80912e27d21f83167a1dce222fed0612c61d48cdefe8f15829b0480c86207b7`; upgraded from `0.8.0` for commit `ab9a23744`, fixing out-of-bounds Metal STFT reads when `win_length < n_fft`).

### Mistral 5 Nano and Flash Preview: evaluated and left out (`2026-12-21`)

Mistral released both models on `2026-12-17`. They were checked on `2026-12-21`
against the Hugging Face and GitHub APIs (model cards, licence files, GGUF file
trees, llama.cpp pull requests and releases). No weights were downloaded and
nothing was run. The owner decided to leave both out for now because they are
too big. There is no catalogue or code change and no qualification claim. There
is no Mistral model called "Lite"; Flash is the only other model released that day.

- **`mistralai/NemoChonk-Nano-95B-A7B-Preview` (Mistral 5 Nano Preview) — Defer:**
  95.2B total, about 6.7B active, new `nemochonk` architecture, not gated.
  - **Size:** the smallest GGUF from a reputable publisher is unsloth
    `UD-IQ2_XXS` at 26,760,020,512 B (about 26.8 GB); ggml-org `Q2_K` is
    44,222,280,096 B (about 44.2 GB). Estimated total memory for the smaller
    file at 8K–32K context is about 27–29 GiB (an estimate, not measured), above
    the top tier (High-Capability: 24 GiB GPU / 32 GiB unified). It needs a
    32 GB GPU or 48 GB of unified memory with full GPU offload.
  - **Runtime:** support arrived in llama.cpp PRs #35028 and #35052. The first
    published release with binaries that contains both is `b13465`, newer than
    every pinned build (current `b13368`). The support was days old, with open
    issues for wrong results in the CUDA sparse flash-attention kernel on sm_86
    (#35232) and Metal failures after prompts of 64K tokens or more (#35215).
  - **Licence:** "Mistral 5 Ecosystem Open-Weight License", not Apache-2.0. It
    requires a separate commercial licence for "Model as a Service" businesses
    and for organisations with more than US$1B of revenue.
    `buildHuggingFaceModelSource()` in `src/ai-addon/catalog/catalog-helpers.js`
    hard-codes
    `license: 'apache-2.0'`, and the revenue clause would need disclosure.
  - **Reasoning cannot be disabled:** the chat template raises an error unless
    `reasoning_effort` is `low`, `high` or `max`. That conflicts with how the
    app turns thinking off for its single-turn JSON summaries.
  - **Preview status:** the model card was still being edited on `2026-12-21`,
    and further fixes to the llama.cpp support were still open (#35176).
  - The model card does not list Panjabi (`pa`), one of the app's 11 summary languages.
- **`mistralai/NemoChonk-Flash-422B-A24B-Preview` (Mistral 5 Flash Preview) — Reject:**
  422.1B total, about 24.1B active. The smallest GGUF is ggml-org `Q2_K` in
  three parts, 192,123,067,488 B (about 192 GB) in total, far beyond any consumer
  memory tier. It has the same runtime, licence, reasoning and Preview issues as Nano.

**What would have to be true to revisit Nano:**
- A shared runtime bump to `b13465` or later, with every catalogue model
  re-qualified on that build.
- A new memory tier above High-Capability, qualified on real hardware. A 48 GB
  Apple Silicon machine is the smallest that could try the 26.8 GB file.
- A licence field per model rather than the hard-coded Apache-2.0, plus
  disclosure of the revenue clause.

**Candidate pin (candidate, not qualified; re-check the revision before use):**
`unsloth/NemoChonk-Nano-95B-A7B-Preview-GGUF` at revision
`230bd63684ec5070de38c6feecec8ce2767de429`, file
`NemoChonk-Nano-95B-A7B-Preview-UD-IQ2_XXS.gguf`, 26,760,020,512 B, SHA-256
`72a642e0b534291b6af359d08813d31d674d33cd0c5312ee035c0dc081b55839`.

### Local-model runtime evaluation and tuning reference (`2026-12-12`)

This table records the v0.5.0 decisions. The v0.5.1 decisions that replace its `llama.cpp`
and `onnx-asr` rows are in [V0_5_1_RUNTIME_UPGRADES.md](V0_5_1_RUNTIME_UPGRADES.md).

| Stack | Pinned runtime | Latest upstream (`2026-12-12`) | Decision & implemented tuning | Intentionally deferred (`v0.5.1`) |
|---|---|---|---|---|
| **Summaries & Chat (`llama.cpp`)** | `b13023` (`7258196bf`) — Metal arm64, CUDA 13.5 Win/Linux | `b13171` (`2026-12-11`) | **Hold `b13023`** to preserve Windows/Linux RTX 4070 + Store MSIX qualification; unified macOS default Qwen3.5 (`9B`/`4B`) onto shared `b13023` Metal (preserving `b9173` legacy continuity). Added `llama-server` `--no-warmup --flash-attn auto --cache-ram 1024`, `cache_prompt: true`, and per-family `inference.sampling` (`minP: 0` across all 11 active + 1 retired models; Qwen/Bonsai `topK: 20, topP: 0.8`; Gemma 4 `topK: 64, topP: 0.95`; Ministral 3 `topK: 40, topP: 0.95`; Inkling 2 `topK: 0, topP: 1.0`; low-temp `0.1` + `presencePenalty: 0` for JSON summaries/grounded Chat vs family `generalTemp`/`generalPresencePenalty` for General Chat). | `b13171+` bump & quantized KV (`-ctk q8_0` / `-ctv q8_0`) deferred because upstream Metal quantized-KV FA buffer fix (`#33887`) and CUDA sparse `q8_0` FA decode (`#33682`) landed after `b13023`, and bumping requires fresh Windows/Linux RTX 4070 re-qualification. `--cache-reuse` KV-shifting stays `0` for hybrid Gated DeltaNet (`qwen35`/`qwen38`/`qwen4exp`) and SWA (`gemma4`) safety. |
| **Parakeet v3 MLX (macOS arm64)** | `parakeet-mlx 0.8.1`, `mlx 0.32.5`, `mlx-metal 0.32.5` | `parakeet-mlx 0.8.1`, `mlx 0.32.5` | **Upgraded `parakeet-mlx 0.8.0 -> 0.8.1`** (pure-Python 1-line STFT OOB NaN fix `ab9a23744` affecting `win_length=400 < n_fft=512`). Removed redundant post-`generate` `mx.eval(mel)` and added `mx.clear_cache()` after `load_model()` and every 18 s window in `backend/transcription/parakeet_mlx.py` to keep peak unified RSS flat on long recordings. | Switching `executionPrecision` from `float32` to `bfloat16` deferred pending full 25-language WER re-qualification. |
| **Parakeet v3 ONNX (Win/Linux x64)** | `onnxruntime` / `onnxruntime-gpu 1.32.0`, `onnx-asr 0.12.0`, `nvidia-cudnn-cu13 9.28.1.4` | `onnxruntime 1.32.0`, `onnx-asr 0.13.0` (`2026-12-11`) | **Hold ORT `1.32.0` & `onnx-asr 0.12.0`** (retains Windows ETW `ORT_RUNNING_UNIT_TESTS=1` qualification and avoids `onnx-asr 0.13.0` breaking VAD/provider API changes). Added tuned `SessionOptions` in `backend/transcription/parakeet_onnx.py` (`ORT_ENABLE_ALL`, `ORT_SEQUENTIAL`, `inter_op_num_threads=1`, physical-core CPU `intra_op_num_threads` capped at `8`, single-threaded non-spinning Silero VAD) and CUDA EP `provider_options` (`arena_extend_strategy: kSameAsRequested`, `cudnn_conv_algo_search: HEURISTIC`, `do_copy_in_default_stream: '1'`). | `onnx-asr 0.13.0` + Silero VAD v6.3 deferred pending Windows/Linux CPU & CUDA 13 hardware re-qualification. |
| **Speaker Diarization (`speakrs-cli`)** | `speakrs 0.8.1`, `cudakit 0.3.0` | `speakrs 0.8.1` | **Hold `speakrs 0.8.1`** (latest upstream; native CoreML on macOS arm64, driver-only CUDA PTX via `cudakit` on Windows/Linux — no `ort` dependency). Kept frozen `coreml` (upstream Apple M4 Pro benchmarks show `coreml` beats `coreml-fast` on both DER `7.1%` vs `7.4%` and throughput `529x` vs `434x`) and `cuda` (`7.0%` DER at `1912x` RTFx). | None (`speakrs` is at latest release and frozen product modes). |

## Runtime Cache Locations

- The canonical location is whatever `src/main.js` logs as `app.getPath("userData")` at startup. AI add-ons are stored below that path in `ai-addons/`.
- On Windows `npm start`, local testing has placed the app-managed AI add-ons at `%APPDATA%\avanevis\Cache\avanevis\ai-addons`. Summary weights live under `models\summary`, shared llama.cpp builds under `runtimes\llama-cpp\<runtime-id>`, and older private builds under the model's `runtime`. Speakrs models live under `models\diarization\speakrs\<revision>\<install-id>`. Older Speakrs installations can also have a private ONNX Runtime under `runtimes\speakrs-ort`. Obsolete legacy Pyannote directories (`dependencies\diarization` and `tokens\diarization-huggingface-token.bin`) are cleaned up automatically on load.
- Packaged Windows installs may resolve the same physical profile path because Windows paths are case-insensitive. Do not delete `ai-addons` when you intend to preserve installed Qwen/diarization setup for the packaged app.
- Safe cleanup candidates for duplicate downloads are transient caches such as incomplete `*.download` files and stale Hugging Face/Xet transfer staging directories. These are redownloadable and are not the installed model/runtime cache.

## Updating Speakrs model pins

The active 0.8 upstream revision is `avencera/speakrs-models@67f963b6a1d94fcd4678948237b3cc8bd69bf1d8`. Keep the seven shared files, two CUDA/CPU safetensors, and 60 CoreML leaves in `src/ai-addon/speakrs-model-files.json`. Normal CoreML requires the bundle formats supported by macOS 15+.

1. Derive the file sets from the exact upstream crate's backend requirements. Recompute each size and SHA-256 from actual downloaded bytes, preserving bundle-relative paths.
2. Pin immutable public HTTPS URLs in the catalog, publish our copy ([Speech model hosting](MODEL_HOSTING.md)) and verify allowed redirect hosts. Run `node scripts/verify-speakrs-packaging.js --verify-pack-checksums` to check all distinct files.
3. Explicit setup stages files in the owned model root. Native validation uses staged paths and the required accelerator. The atomic manifest update activates the verified installation. Old revision files remain available for a manual downgrade or repair. Remove owns the Speakrs models and private legacy runtime tree.
4. Keep Speakrs driver-only on Windows and Linux. Keep its model pack and native worker independent of the Parakeet and summary runtime caches.
5. Keep attribution and complete license texts under `legal/speakrs-model-pack/`. The models come as single files; there is no archive.
6. Run the focused setup, integrity and packaging tests plus native packaged inference before activating a platform.

## Updating Summary Model Pins

The existing Qwen summary implementation is enabled for Windows x64 CUDA
and macOS arm64 Metal. Linux uses the same summary service, sidecar contract,
profiles, and `aiComputeActionQueue`, but its catalog entry must be a distinct
CUDA-only `linux-x64` artifact/runtime admission: x86_64, NVIDIA detection,
a CUDA 13-capable driver, and a verified model/runtime closure are required for current installs to become `ready`. See H-9 for separate packaged hardware qualification. Linux must not
reuse a CPU, Vulkan, SYCL, ROCm, cloud, or ambient-library path.

1. Pick the catalog entry in `src/ai-addon/catalog/model-catalog.js` or add a new summary model entry.
2. Use an immutable Hugging Face revision URL, not a moving branch like `main`.
3. Record the exact filename, model label, quantization, expected size, and runtime architecture.
4. Collect the LFS SHA-256 checksum for the exact artifact.
5. Confirm the configured URL and any expected redirects are covered by the setup download host allowlist; setup rejects unallowed hosts even when SHA-256 metadata exists.
6. Update the summary model source metadata and the model metadata in `AI_MODEL_CATALOG`.
7. Confirm packaged Windows and macOS requirements still include compatible `huggingface-hub` and `hf-xet` pins if the artifact is hosted on Hugging Face.
8. Run `npm test` to verify catalog normalization, checksum status, setup selection, cancellation, and syntax checks.

The prior Linux summary deferral is historical: the pinned `b9173` release was
rejected because it did not publish a Linux CUDA x86_64 asset. Preserve that
rejection as evidence, and do not add Linux catalog pins until a redistributable
CUDA runtime decision has an exact source/release/commit, license, archive
layout, byte size, SHA-256, complete dynamic-library closure, and RTX 4070
inference smoke record.

## Updating llama.cpp Runtime Pins

1. Update `PINNED_LLAMA_CPP_RUNTIME` / `UNIFIED_LLAMA_CPP_RUNTIME` in `src/ai-addon/catalog/catalog-helpers.js` (and the runtime entries in `summary-runtime-artifacts.js`) with the release tag and commit.
2. Update every platform entry in `CURRENT_SUMMARY_RUNTIME_ARTIFACTS` and keep the build it replaces in the legacy lists, so existing installs work until Repair. When a pin or model changes, re-measure the KV cache list in `src/ai-addon/summary-kv-cache.js`.
3. Include all runtime archives needed for the platform, including CUDA dependency archives when required.
4. Keep runtime archive URLs under trusted release hosts covered by the setup download host allowlist; setup rejects unallowed hosts even when SHA-256 metadata exists.
5. Keep `executableName` (`llama-cli`) and `serverExecutableName` (`llama-server`) aligned with the extracted layout under `ai-addons/runtimes/llama-cpp/<runtime-id>/extract/` so Windows DLLs, Linux `.so` libraries, and macOS dylibs remain beside the executables. Shared runtimes are reused across models pinned to the same runtime ID.
6. For ZIP and `tar.gz` archives, keep extraction paths relative and safe; shared validation lives in `src/ai-addon-archive-helpers.js`. On-disk runtime archives extract off the main thread (`src/ai-addon-zip-extractor-worker.js` on Windows, `src/ai-addon-tar-extractor-worker.js` on macOS/Linux). Setup creates the extraction directory and rejects unsafe or unparseable archive entries before extraction.
7. Confirm the pinned runtime supports the non-interactive CLI flags used by setup/generation (`--no-warmup`, `--single-turn`, `--simple-io`, `--top-p`, `--top-k`, `--min-p`, `--repeat-penalty`, `--presence-penalty`, and the model's reasoning flags) and `llama-server` loopback flags (`--no-webui`, `--no-warmup`, `--parallel 1`, `--flash-attn auto`, `--cache-ram 1024`, `--reasoning off|auto`, optional `--reasoning-effort`, optional `--reasoning-budget`, optional `--lazy-mode`, `LLAMA_API_KEY` env) before changing runtime pins.
8. Run `npm test` and `npm run test:python`.

## Validation Checklist

- `npm test`
- `npm run test:python`
- `npm run prepare-build` when runtime packaging or prepared resources change
- Manual summary setup on Windows CUDA and macOS Apple Silicon when artifacts change
- Pause a summary download, close the app, start it again and select Resume: it goes on from the saved amount, and nothing is requested before the press
- Confirm failed checksum/runtime validation keeps setup out of `ready`
- Confirm canceling setup keeps only the saved part and does not remove a previously valid model/runtime
- Confirm Windows and Linux use the driver-only Speakrs CUDA path and Apple Silicon uses CoreML. Ineligible devices must stay unavailable
- Confirm no transcript text, prompts, or tokens appear in progress events or logs
- Confirm summary generation and diarization are serialized so concurrent local AI runs do not compete for GPU memory
- Confirm meeting AI metadata only stores `diarization` and `summary`, with sidecar paths under recordings and concise string fields

## Troubleshooting Pins

- Missing checksum: setup must refuse to mark the model ready.
- Missing URL: setup must refuse to download the artifact.
- Unallowed download host: setup must refuse to download the artifact.
- Checksum mismatch: delete the cached file, re-download intentionally, and verify whether the upstream artifact changed.
- Unsafe or unparseable runtime archive entry: reject the archive and verify the upstream runtime packaging before updating pins.
- Missing `llama-cli` or `llama-server`: inspect the runtime archive layout under `ai-addons/runtimes/llama-cpp/<runtime-id>/extract/` (or legacy `runtime/<platform-arch>/extract/`), cleaned extraction staging, and `executableName` before updating pins.
- Unsupported platform: keep status `unsupported`; do not add fallback cloud behavior.
- Missing accelerator: keep speaker setup out of `ready`; do not silently run CPU diarization.
- Missing Speakrs model pack during diarization: keep runtime offline/local-only and ask the user to re-run speaker identification setup.
