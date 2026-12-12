# High-Capability Qwen4 Model Support Implementation Plan (`H-18`)

**Goal:** Add an Inkling-sized **Qwen4** model (`Qwen4-35B-A3B`, Apache-2.0, `qwen4exp`/`qwen4_moe` — or any newly published smaller Apache-2.0 Qwen4 release if present at pin time) to the **High-Capability** tier of the Summaries & Chat model library in `v0.5.0`, running on the existing pinned `llama.cpp b13023` runtime and qualified on Apple Silicon Metal while properly gating 12 GB discrete GPUs (such as RTX 4070) via hardware fit checks.

**Approach:** Reuse the pinned `llama.cpp b13023` runtime (which includes `qwen4exp` support since `b12969+`; zero new runtime archives or bundle bytes). First verify live Hugging Face quant size/layout and `b13023` Apple Silicon Metal 32k peak RSS on Mac; prefer a single-file Inkling-sized quant (~17–24 GB) if a clean official/Unsloth pin exists, or add minimal, backwards-compatible multi-shard GGUF support (`files: [...]`) to the summary downloader/cache/cleanup layer if the best Inkling-tier quant (`unsloth/Qwen4-35B-A3B-GGUF` 2-shard `UD-IQ2_XXS` ~23.4 GB / `UD-IQ1_M` ~22.3 GB, or `ggml-org/Qwen4-35B-A3B-GGUF` with `--lazy-mode auto` engram mmap) is sharded.

**Constraints:**
- **Reuse-first rule (`v0.5.0` plan §11):** Must run on the already-pinned `llama.cpp b13023` (`SUMMARY_RUNTIME_CUDA13_ARTIFACTS` on Windows/Linux, `B13023_SUMMARY_RUNTIME_ARTIFACTS` Metal on macOS) with zero new runtime downloads or installer size increase.
- **Single-model slot & privacy invariants (`docs/development/contracts/local-ai.md`):** Explicit user-triggered download only; immutable Hugging Face revision URL + pinned SHA-256 checksum(s) for every shard/file; unauthenticated HF HTTP (`token=False`, `HF_HUB_DISABLE_XET=1`); single loaded Summaries & Chat process slot preserved; no CPU/cloud fallback.
- **Honest hardware fit gating:** Set `tier: 'high-capability'` and `memoryGuidance` (`{ gpu: 24, unified: 32, minRuntimeBytes: <measured M4 Pro Metal 32k peak RSS> }`, alongside `inkling-2-mini`'s `17.63 GB` / `17.88 GiB` RSS peer) so 12 GB GPUs (e.g., RTX 4070) hard-block download as `needs_more_memory` before wasting bandwidth while 24–32+ GiB Apple Silicon Macs and 24+ GiB CUDA GPUs can install and run it cleanly.
- **Catalog & legal sync (`docs/development/contracts/ipc.md`):** Update `src/ai-addon-state.js`, `src/summary-language-policy.js`, `backend/summaries/summary_language.py`, `src/main-process/url-and-legal-helpers.js`, `src/renderer/index.html` (Settings → About credits), `THIRD_PARTY_NOTICES.md`, `docs/development/LOCAL_AI_MODEL_CATALOG.md`, and `tests/js/legal-notices.test.js` together. Keep `src/ai-addon-setup.js` and `src/main-process-helpers.js` facade export key sets unchanged.

---

## Tasks

### Task 1: Live Pin Selection & `b13023` Apple Silicon Metal 32k Pre-Flight (Mac)

**Files:** None edited until pin & CLI flags are verified on real bytes.

**Implementation:**
1. Inspect live Hugging Face repos (`ggml-org/Qwen4-35B-A3B-GGUF`, `unsloth/Qwen4-35B-A3B-GGUF`, and `Qwen/` for any newly released Apache-2.0 Qwen4 size in the ~17–24 GB Inkling tier).
2. Confirm exact license (**Apache-2.0**; reject non-Apache commercial-clause licenses like `qwen-community-1.0`), immutable commit SHA, exact filename(s), byte size(s), and LFS SHA-256 checksum(s).
3. Select the best **High-Capability / Inkling-tier** quant balancing quality and Apple Silicon 24–32 GiB unified memory fit:
   - Target download size in the Inkling neighborhood (~17–24 GB) **or** a higher-quality quant only if `b13023` Metal 32k peak RSS stays safely within the High-Capability tier (`<= ~20 GiB` peak RSS via `--lazy-mode auto` / engram `mmap` without thrashing).
   - Compare single-file vs 2-/3-shard layout; prefer official `ggml-org` or established `unsloth` Dynamic GGUF.
4. Probe the pinned `llama.cpp b13023` Metal binary (`llama-cli` and `llama-server`) directly on Apple Silicon with the downloaded weights at `32,768`-token context:
   - Verify supported flags (`--reasoning off --reasoning-effort none --reasoning-budget 0` vs bounded minimal reasoning, `--lazy-mode auto` / engram mmap if applicable, `--no-warmup`, `--single-turn`, `--simple-io`, `--no-webui`, `--parallel 1`).
   - Measure 32k peak RSS, prompt/gen throughput, structured summary JSON/Markdown output, and citation fidelity.
   - If `b13023` cannot load the selected Qwen4 GGUF cleanly without upgrading `llama.cpp`, stop and report before changing runtime pins.

**Validation:**
- Recorded immutable revision SHA, exact byte sizes, SHA-256(s), `b13023` CLI/server flag verification, and measured M4 Pro Metal 32k peak RSS.

---

### Task 2: Multi-Shard GGUF Support *(Only If Selected Quant Is Sharded)*

**Files (only touched if the chosen pin has `> 1` shard):**
- Modify `src/ai-addon-state.js`
- Modify `src/ai-addon/manifest-store.js`
- Modify `src/ai-addon/summary-setup.js`
- Modify `src/ai-addon/summary-device-fit.js`
- Modify `backend/summaries/hf_model_downloader.py`
- Add/update tests in `tests/js/ai-addon-*.test.js` and `tests/python/`

**Implementation:**
1. Extend `buildHuggingFaceModelSource` / `buildSummaryArtifact` with optional `files: [{ fileName, sha256, sizeBytes, downloadUrl }]` (keeping single-file `fileName`/`sha256`/`downloadUrl`/`sizeBytes` populated with the primary `-00001-of-0000N.gguf` shard and `estimatedSizeBytes` equal to the **sum** of all shard sizes so disk-space checks, Settings storage display, and `llama.cpp` `-m <shard-00001>` invocation work transparently).
2. Update `checkSummaryModelCache`, setup download loop, progress aggregation, cancellation partial cleanup, and model removal so **every** shard is downloaded into the model directory, SHA-256-verified before activation, counted in storage/reclaimable bytes, and deleted together on cancel or remove.
3. Keep all existing single-file models 100% unchanged and preserve `src/ai-addon-setup.js` export keys.

**Validation:**
- Unit tests with real multi-file temp fixtures covering full-hash validation, missing/corrupt shard rejection, combined byte progress, cancel cleanup, and removal cleanup.

---

### Task 3: Catalog Entry, Runner Flags, Language Policy, Credits & Tests

**Files:**
- Modify `src/ai-addon-state.js` (`SUMMARY_MODEL_SOURCES`, `AI_MODEL_CATALOG.summary.models`, High-Capability tier entry)
- Modify `src/summary-language-policy.js` and `backend/summaries/summary_language.py` (add model ID to all 11 supported summary languages)
- Modify `src/ai-addon/summary-setup.js`, `src/main/history-qa-service.js`, `backend/summaries/llama_runtime.py` (only if `inference.lazyMode` or extra validated `b13023` flags are required)
- Modify `src/main-process/url-and-legal-helpers.js` (allowlist exact HF repo path)
- Modify `src/renderer/index.html` (Settings → About credits)
- Modify `THIRD_PARTY_NOTICES.md`
- Modify `docs/development/LOCAL_AI_MODEL_CATALOG.md`
- Update `tests/js/ai-addon-state.test.js`, `tests/js/summary-device-fit.test.js`, `tests/js/legal-notices.test.js`, `tests/js/main-process-helpers.test.js`, `tests/python/test_summary_*.py`

**Implementation:**
1. Add the pinned Qwen4 model entry to `tier: 'high-capability'` alongside `gemma-4-26b-a4b`, `qwen3.8-27b`, and `inkling-2-mini`, with `runtimeCatalog: 'b13023'`, `memoryGuidance: { gpu: 24, unified: 32, minRuntimeBytes: <measured> }`, and verified `inference` parameters (`contextTokens: 32768`, `family: 'qwen'`, `promptFormat: 'chatml'`, `architecture: 'qwen4_moe'`, verified reasoning flags, and optional `lazyMode`).
2. Verify `summary-device-fit.js` classifies a 12 GB GPU (e.g., RTX 4070) as `needs_more_memory` (hard-blocking setup) and admits Apple Silicon Macs with sufficient unified memory and 24+ GiB CUDA GPUs.
3. Sync About credits, `THIRD_PARTY_NOTICES.md`, HF URL allowlist, and `LOCAL_AI_MODEL_CATALOG.md` (updating the catalog model count and closing the prior `Qwen4-35B-A3B-GGUF` deferral note).

**Validation:**
- `npm run test:all` (exit `0`) and `python3 scripts/agents/validate_setup.py` (exit `0`).

---

### Task 4: Native Apple Silicon Packaged Smoke (`H-9`)

**Validation (Mac, disposable `--user-data-dir` profile only):**
- `npm run build:mac:dir` and `npm run verify:mac:packaged`.
- In-app explicit setup download, SHA-256 verification, and `b13023` Metal 32k validation smoke reaching `ready` (reusing shared `b13023` runtime without re-downloading it).
- Generate a local Summary + run a grounded Chat turn with verified clickable citations.
- Switch active model (`Qwen4 → Gemma 4 / Inkling → Qwen4`) confirming single-model process slot unloading.
- Remove the Qwen4 model and confirm all shard/weight files are reclaimed while saved transcripts, summaries, and Chat history remain intact.
- Record measured weights size, peak RSS, prompt/gen t/s, and fit limits (including 12 GB discrete GPU `needs_more_memory` ceiling) in `docs/development/V0_5_QUALIFICATION.md` and `docs/development/LOCAL_AI_MODEL_CATALOG.md`.
