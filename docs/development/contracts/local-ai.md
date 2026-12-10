# Local AI contract

**ONNX telemetry:** Every ordinary or isolated Python child forces
`ORT_DISABLE_TELEMETRY=1` and `ORT_RUNNING_UNIT_TESTS=1` after environment
overrides. Standalone transcription package imports set both before any optional
native import. ONNX's Python disable
API alone is too late for initialization telemetry; retain the process-start
opt-out when changing CPU VAD or managed ONNX runtimes.
Legacy Windows TraceLogging ignores the public 1DS opt-out. For the pinned
base ONNX 1.32.0 wheel, the internal `ORT_RUNNING_UNIT_TESTS` signal skips ETW
provider registration; an audit of upstream C++/Python sources found only
telemetry uses in production. Keep native Windows CI's active ETW collector, unsuppressed
positive control and guarded real VAD run when changing that pin: this internal
switch is a qualified implementation detail, not a stable public API. Managed
Speakrs/Parakeet runtime pins retain their separate qualification requirements.

No cloud transcription, diarization, summaries, telemetry, or background downloads. Speaker identification is Speakrs-only across Windows, macOS, and Linux, and is token-free (no Hugging Face token is required or used); Linux permits CUDA-only Speakrs with no CPU fallback.

Catalogs own model refs, URLs, names, checksums, and runtime pins. Downloads are HTTPS and explicitly host-allowlisted; archives are hash-checked and traversal-guarded. Setup/validate full-hash catalog pins, compute rehashes changed fingerprints, and neither trusts user-writable `install.json`. Parakeet compute checks model, VAD and runtime catalog hashes before its live runtime probe (and before the guided speaker pass), reusing only process-local evidence for unchanged absolute path, size, mtime and ctime. Runtime tree checks remain live on every admission. Summary sidecars are never removed after metadata commit.

Live Linux CUDA admission always re-scans managed loader directories and required library paths. It may reuse SHA-256 evidence when `path + size + mtimeMs` is unchanged in the current process. A local attacker preserving size and mtime could bypass that hash skip, but an extra `.so` still fails the directory scan. Setup, repair, and install still full-hash; driver presence is still live-probed. GPU runtime timeout invalidates mutation authority before promotion. Passive `get-ai-addon-status` returns cached CUDA status and must not wait behind compute.

One compute queue serializes transcription, diarization, guided transcription, and generation. Preload and GPU runtime work admit between jobs through the resource queue. Preserve timeout termination/settlement, quit rejection, actual-device metadata, cache-completeness parity across JS/Python, offline-only behavior for complete caches, and user-triggered-only summary setup/generation.

### Privacy is a hard constraint

No cloud transcription. No telemetry or analytics. No background uploads. No network dependency beyond explicit model/update checks and build-time downloads.

### Local AI add-ons: catalog-driven and explicit

Settings and user-facing copy refer to the local summary/Q&A add-on as **Summaries & Chat**, while internal status keys, channels, and sidecars retain `summary` / `history-qa`.

The add-on manifest holds a `summaryLibrary` of catalog model IDs and one
`defaultModelId`. The legacy ready entry becomes the default without fetching
weights. Models own their weights and cache under `ai-addons/models/summary`.
`ai-addons/runtimes/llama-cpp/<runtime-id>` is shared by installations that pin the
same runtime. A verified private runtime remains readable during adoption.
Setup stages runtime downloads and reserves the resource queue before promotion.
The setup smoke runs on the compute and resource queues before the installation
becomes Ready. Removal reserves the resource queue, records a retryable intent
in the manifest and preserves the chosen replacement across restart. Cleanup is
scoped to app-managed model files and unreferenced runtimes. Saved output survives.

Chat threads persist an optional model override. Summary requests start from the
default each time. Submission freezes the selected model and artifact, and
admission rechecks the model, runtime and policy. Library status distinguishes
storage, working-memory guidance, device readings and runtime availability.
Archive expansion uses measured pin metadata where available. Unqualified working
memory estimates are advisory. An unknown reading permits an explicit setup test
on a supported runtime.

Catalog models with pinned artifacts can use setup, Summaries, and Chat on
supported platforms (`win32/x64`, `darwin/arm64`, `linux/x64`) after local
device and runtime checks. Maintainer hardware results record which
configurations have been tested. Unified stock `llama.cpp` `b13023` runtime
artifacts (`B13023_SUMMARY_RUNTIME_ARTIFACTS` in `src/ai-addon-state.js`,
defaulting to CUDA 12 on Windows/Linux and Metal on macOS, alongside pinned
CUDA 13.5 entries in `SUMMARY_RUNTIME_CUDA13_ARTIFACTS`) back Inkling 2 Mini,
Bonsai 2 (`9B` `Q2_0`), Bonsai 2.5 (`27B` `Q2_0`), Windows, macOS, and Linux Gemma 4, and
v3.2 peer models; the audited Linux `b13023` CUDA 12.8 (`libcudart.so.12`,
`libcublas.so.12`, `libcublasLt.so.12`) and CUDA 13.5 (`libcudart.so.13`,
`libcublas.so.13`, `libcublasLt.so.13`) archives have no `libnccl.so.2`
dependency and pin runtime libraries from the official `cudart` archives.
Legacy `b9173`/`v0.3.0` (Qwen3.5) and `b12631` runtime lookup continuity
(`LEGACY_SUMMARY_RUNTIME_IDS`, `getSummaryRuntimeById`, and
`checkSummaryRuntimeCache` fallback) keeps existing installs working without
forced re-downloads while preserving the legacy NCCL validator path for
`ai-dock v0.3.0`.

**Check this device** reads the local machine before download. It probes current
free GPU memory where the NVIDIA device can be identified (using a 10 s
`nvidia-smi` timeout without 30 s negative caching on probe error on Windows and
Linux, `PATH` fallback on both platforms, and `parseNvidiaMemory` supporting
comma-separated `CUDA_VISIBLE_DEVICES` and WDDM `[N/A]`/`[Not Supported]` free-memory readings)
and reports host RAM separately on discrete GPUs. CUDA memory estimates use model weights and context
headroom. A measured Linux CUDA allocation raises that estimate when available.
Apple Silicon reports one unified pool and uses its measured model
footprint where available. OS free RAM
is a snapshot. Discrete-GPU host RAM has no qualified per-model minimum. Fit
classification separates `fits`, `likely_fits`, `tight`, `needs_more_memory`,
`unknown`, `runtime_checking`, `runtime_needed`, and `unavailable`; discrete
GPU tier checks apply a `0.94` nominal-VRAM tolerance so nominal cards (such as
12 GiB GPUs reporting `12,282 MiB`) satisfy their nominal recommendation. Only
total hardware memory shortfalls (`total < minimumRuntimeBytes` on discrete GPUs
or exceeding `macSafeLimit` on Apple Silicon) hard-block download/setup as
`needs_more_memory`; transient low free VRAM caused by external GPU apps when
total VRAM is sufficient reports non-blocking `tight` advisory guidance instead.
An inconclusive hardware reading (`unknown`) leaves explicit setup available. Linux
refreshes its managed CUDA status on the resource queue for this check and
reports resident local-model occupancy so low free VRAM caused by AvaNevis's own
loaded model is distinguished from hardware insufficiency. `setup-summary-model`,
`validate-summary-model`, and `set-default-summary-model` accept
`unloadLoadedModel: true` to release the shared process slot on the resource
queue before probing live VRAM; without it, a conflict caused solely by a
resident local model rejects with structured `SUMMARY_MODEL_LOADED_IN_MEMORY`.
Setup compares space on the weights and runtime destination volumes. Installed
models need no additional download space. **Check setup** runs the installed
runtime with a short prompt at the selected model's configured context size.

Opening the summary chooser reads library status. Submission and compute
admission verify the selected weights and runtime, including when using the
default. Unrelated library weights and speaker models are outside that hash scope.

**Token & legacy Pyannote cleanup (hard constraint).** Active add-ons (Speakrs, Parakeet, and Summaries & Chat) are token-free and must never inspect, decrypt, log, proxy, or persist Hugging Face tokens. Child environments clear `HF_TOKEN`, `HUGGINGFACE_HUB_TOKEN`, `HUGGING_FACE_HUB_TOKEN`, and set `HF_TOKEN_PATH` to `os.devNull` via `buildClearedHuggingFaceTokenEnv()` (never `""`, which `huggingface_hub` reads as `Path(".")`). Legacy installations with `manifest.diarization.engine === 'pyannote'` normalize cleanly on load to Speakrs (`notConfigured`) without throwing, and obsolete `userData/ai-addons/dependencies/diarization/` and `userData/ai-addons/tokens/diarization-huggingface-token.bin` are cleaned up safely (path-jailed, best-effort) without touching recordings, transcripts, or historical `ai.diarization` metadata in `meetings.json`.

**Speakrs is the sole speaker-identification engine across all platforms.** Explicit Speakrs setup stages and hashes the immutable 0.8 model leaves, validates native inference on staged paths, and activates the revision with an atomic manifest write. Cancellation or failure preserves the previous active manifest and files. Speakrs removal owns its model root and legacy private `runtimes/speakrs-ort` tree. Linux uses the shared managed CUDA 12 admission and native CUDA kernels. macOS targets native CoreML on arm64. Windows Speakrs uses native CUDA (PTX JIT) and restricts its Rust process DLL search to System32 before inference; failure to establish that policy fails closed. Native qualification remains bounded to the tested GPU and driver. Transcription and Parakeet retain their separate runtime ownership.

**Async token storage.** `src/ai-addon-token-store.js` remains available for secure token storage and legacy token cleanup while no active add-on requires a token. Passive status checks file presence without initializing crypto. Explicit operations use Electron async safeStorage and atomic same-directory writes. The per-path mutation generation guards delayed saves and re-encryption from overwriting newer ciphertext. Linux Electron 46.0.0-beta.2 verifies the provider prefix against the pinned Chromium implementation. Desktop label and async availability can both report success with the fixed-key fallback, which AvaNevis rejects. Recheck the provider mapping when updating Electron.

> **Trap:** never set `HF_TOKEN_PATH` to `""` — `huggingface_hub` reads that as `Path(".")` and breaks offline Hugging Face loads. The helper sets it to `os.devNull`.

**Supply chain (hard constraint).** Summary downloads stay HTTPS and host-allowlisted via `DOWNLOAD_REDIRECT_HOSTS` in `src/ai-addon/download-helpers.js` — maintain that list when HF/Xet CDNs rotate, and **never** add `*.hf.co`-style wildcards. Runtime archives verify pinned SHA-256 and extract through the path-traversal guards in `src/ai-addon-archive-helpers.js`, off-thread (`src/ai-addon-zip-extractor-worker.js`, `src/ai-addon-tar-extractor-worker.js`). Model and runtime artifacts are pinned in `src/ai-addon-state.js` — never hard-code URLs, filenames, checksums, or runtime names in renderer or business logic. Diarization model refs are resolved from the catalog **in the main process**, never trusted from renderer input.

- Diarization runs automatically only after transcription, when setup is complete and platform policy allows. Speakrs is accelerator-only across all platforms: Windows **CUDA** (PTX JIT), macOS Apple Silicon **CoreML-only**, and Linux **CUDA 12**. Do not add a CPU fallback.
- For new recordings with diarization ready, prefer guided transcription: Speakrs first, padded speaker windows, then transcribe those windows. If it fails, save a normal transcript and persist diarization error metadata.
- Summaries are **always user-triggered** from Home or History. Setup is always an explicit user action — no hidden or background downloads.
- Meeting AI metadata accepts only `diarization` and `summary`, keeps sidecar paths under recordings, and stores only concise sanitized strings.
- Transcription metadata records `transcriptionDevice` / `transcriptionComputeType` (`cpu`/`cuda`/`mps`). MLX may report `metal` in result JSON; `meeting_manager` normalizes that alias to `mps`. Guided transcription reports the Whisper runtime separately from `diarization.device` (Speakrs `cuda`/`coreml`).
- Add-on caches live under `userData/ai-addons/models/...` so app updates preserve installed artifacts.
- Stale summaries are detected through `sourceTranscriptHash`. Transcript attempt commit clears obsolete diarization metadata in the same atomic transaction; failed attempts retain prior speaker outputs. Newly persisted speaker sidecars carry `sourceTranscriptHash` for the committed Markdown. Summary loading uses speaker text only when that hash matches; unbound legacy or mismatched sidecars fall back to current Markdown.
- Summary generation applies a snapshot of the recording's speaker names to the loaded utterances before prompting. Completed summaries record that snapshot's `speakerNamesHash`. A later name edit offers regeneration and preserves the saved summary and its transcript provenance.
- Summary generation requires a retained, locally checked `transcriptLanguage`
  and matching `sourceTranscriptHash`; meeting language is only a UI hint.
  Successful confirmation prefills an editable dialog only for the unchanged
  hash, model and language policy revision; every regeneration requires explicit
  submission. Legacy summaries remain readable and unconfirmed.
  Main freezes language/model/artifact identity, rechecks queued installation
  readiness, and verifies language provenance and the transcript hash before
  finalization. Chunk, merge, JSON repair and grounded regeneration preserve the
  confirmed language. Local Qwen checks bounded samples of input and substantive
  output prose inside the tracked compute job; wrong/indeterminate language fails
  closed with at most the existing one-repair budget per generation stage.
  Input admission requires a matching actual language code, confidence and a
  reported predominant-language share of at least 0.6; missing/invalid shares
  reject. Valid region/script tags retain their primary language (zh-HK → zh),
  never a neighboring language. Output checks still reject substantially mixed
  prose. These are model judgments, not an independent detector. Localized
  absence-of-transcript denials are rejected before output-language checking,
  using the shared retry budget.
  Chunk estimates use UTF-8 byte count divided by four (rounded up), retaining
  ASCII behavior while reserving more space for multilingual text. JSON repair
  keeps the complete grounded prompt and quotes at most 12,000 UTF-8 bytes of
  invalid output, dropping any incomplete final code point. The context remains
  32,768 tokens and the retry budget remains one. This heuristic is not exact
  tokenizer admission or a guarantee that arbitrary prompts fit the context.
  JSON schema keys, sentinels, names and timestamps remain stable; Markdown labels
  are localized. Language evidence is separate from platform runtime admission.
- `backend/summaries/templates.py` defines the recording-tag schemas, prompt
  instructions and render sections under `TEMPLATE_VERSION = "tag-templates-v1"`.
  Prepare summary lets users choose a format, defaulting to the recording tag or
  General (Other) for untagged recordings. The sidecar and `ai.summary` store the
  chosen template and version alongside the recording tag at generation time.
  `summary_prose()` reads the selected template's prose fields for language checks
  and uses the `meeting` template for legacy summaries without template information.

**Accepted tradeoff — summary checksum skip.** `generate-summary` calls `checkAiAddonSetupStatus({ verifyChecksums: true, verifyChecksumsIfChanged: true })`. After the first full SHA-256 match in a process, later generates skip re-hashing when the `path`/`size`/`mtimeMs` fingerprint is unchanged. A local attacker preserving size and mtime could bypass it. This is deliberate for an already-locally-trusted file. **Setup and validate paths still full-hash — do not weaken those gates.**

### Summary finalization must not be interrupted

Finalization (`phase = 'metadata'`) begins **before** temp→final sidecar renames. Quit and cancel must not abort inside that region, and the immediate-quit kill loop must spare a metadata-phase `update-ai` process. After a successful `update-ai` exit, **never delete sidecars** because of a late abort.

If the outer wall clock still rejects during metadata (hung `update-ai`), clear `activeSummaryGeneration` so later generates are not sticky-locked — the sidecars are already committed. Cancelling a summary still in preflight or queued (no metadata phase) must clear `activeSummaryGeneration` immediately so the UI is not stuck behind a dead queue slot.

### Quit drain

`drainAiWorkBeforeQuit` sets `quitCommitted` (which rejects new `start-recording` / `generate-summary`), notifies the renderer via `app-quit-progress`, **terminates** non-abortable transcription-class compute jobs rather than merely skipping the wait, and arms `allowImmediateQuit` inside `finally`.

**Gotcha:** the armed `before-quit` pass re-checks **recording only**. Remaining AI/GPU work deliberately falls through to force-kill — re-draining there previously looped forever. Decision helper: `resolveBeforeQuitAction` in `src/main-process/quit-lifecycle-helpers.js`.

The recording-quit path also notifies the renderer on the same `app-quit-progress` channel: `code: 'QUIT_RECORDING'` closes renderer recording admission for the async stop/dialog flow, and `code: 'QUIT_CANCELLED'` (no log message) reopens it when the user keeps the app open. Emission lives in `handleQuitDuringRecording` (`src/main/recorder-service.js`) so the behavioral quit harness executes it.

### Transcription model cache and offline runtime

Whisper caches are **separate** from Speakrs model files under `userData/ai-addons/models/diarization`. Guided transcription isolates Whisper's cache via `AVANEVIS_TRANSCRIPTION_HF_CACHE_DIR`.

**Locations.** faster-whisper (Windows / Intel Mac): `~/.cache/huggingface/hub`, as `models--Systran--faster-whisper-<size>` or legacy `models--guillaumekln--faster-whisper-<size>`. MLX (Apple Silicon): `~/Library/Caches/avanevis/mlx_models/<model-dir>/`.

**Large identity.** New choices use `large-v3` (Small remains default). The saved
`large` alias resolves to v3 at runtime without rewriting historical meeting
metadata. Both aliases share the faster-whisper v3 cache patterns and download
lock, or MLX's `mlx-community/whisper-large-v3-mlx` directory and lock. Never
accept `large`, v2, turbo, or substring folder names as a faster-whisper v3 cache.

**Completeness — keep JS and Python aligned.** faster-whisper snapshot needs non-empty `config.json`, `model.bin`, `tokenizer.json`, plus `vocabulary.txt` **or** `vocabulary.json`. MLX needs non-empty `weights.npz` and `config.json`.

Implemented in `cacheContainsCompleteTranscriptionModel` / `buildTranscriptionRuntimeEnv` (`src/main-process-helpers.js`), `getTranscriptionRuntimeEnv` (`src/main/transcription-service.js`), `has_cached_faster_whisper_model` (`backend/transcription/faster_whisper_transcriber.py`), and `_required_model_files_cached` (`backend/transcription/mlx_whisper_transcriber.py`). Changing the required files or the env var names means updating all four plus `tests/js/main-process-helpers.test.js` and `tests/python/test_transcriber_helpers.py`.

**Offline behavior.** Ordinary and guided compute always set
`AVANEVIS_TRANSCRIPTION_LOCAL_FILES_ONLY=1`, including when files disappear after
recording starts: a missing cache fails recoverably instead of downloading.
Speakrs clears HF environment variables but retains this dedicated Whisper flag;
faster-whisper applies `local_files_only` and MLX rejects incomplete files before
calling the downloader. Cache completeness still controls downloaded UI status.
Explicit model download / `--preload` keeps `modelCached: false` and does not set
the compute-only flag, so an incomplete cache can finish downloading. Summary generation uses `buildHuggingFaceOfflineEnv()` when artifacts are installed.

**Windows CUDA profile.** Explicit GPU setup installs pinned CUDA 12 DLLs into a versioned generation under `userData/ai-addons/cuda/windows`. Setup verifies the wheel and DLL hashes, probes the staged runtime, and atomically commits its active generation after validation. Failed setup or repair preserves the active generation. Repair and uninstall own only app-managed CUDA files. Existing CUDA packages in Python environments and system CUDA installations remain available to their owners. Ordinary Whisper uses CPU before explicit setup. A present but incompatible managed generation fails closed with Repair and Uninstall available in Settings. A live check verifies the active loader files before CUDA admission. The Whisper process uses System32 and the admitted managed directory for dynamic DLL search. The pinned cuDNN components (`9.10.2.21`) intentionally match the `cudnn64_9.dll` dispatcher bundled inside the Windows `ctranslate2==4.9.2` wheel (unlike Linux, where `ctranslate2` loads `libcudnn.so.9` `9.22.0.52` from the managed wheel), while `nvidia-cublas-cu12` (`12.9.2.10`) matches Linux.

### GPU compute serialization and timeouts

One main-process queue (`aiComputeActionQueue`, from `src/main/ai-compute-queue.js`) so only one GPU-heavy job runs at a time.

**On the queue:** `transcribe-audio`, `transcribe-audio-with-speakers`, `diarize-transcript`, `generate-summary` (generation subprocess only — meeting preflight runs before enqueue), and `ask-history` (inference only — FTS5 sync and `history_qa.retrieval` preflight run before enqueue so zero-hit queries allocate zero VRAM and never acquire the queue).

**Off the queue, but still serialized elsewhere:**

- Whisper `download-model` / preload must **not** enqueue on the compute queue. It admits **between jobs** on the composition-root `gpuResourceActionQueue`, in the gap after the active transcription releases it. No `MODEL_DOWNLOAD_COMPUTE_BUSY` fail-fast, and no 15-minute idle wait. `cancel-download-model` aborts an in-flight preload. A non-zero preload exit must re-check cache completeness before reporting success.
- AI add-on setup downloads use `aiAddonActionQueue`.
- GPU runtime install/repair/uninstall uses `gpuRuntimeActionPromise`, made mutually exclusive with active compute and Whisper preload through that same `gpuResourceActionQueue` so runtime install/removal cannot race loaded CUDA DLLs — again by between-job admission, with no `GPU_RUNTIME_COMPUTE_BUSY` fail-fast and no idle wait. Compute actions must rely on this FIFO rather than awaiting a later `gpuRuntimeActionPromise` while holding the resource slot. Parked preload/runtime actions re-check `quitCommitted` at execution time. Destructive add-on removal rejects while compute/preload/runtime work is pending, then synchronously reserves the resource queue before deleting — it must not wait unbounded behind active work, nor begin later during quit teardown.

**Wall-clock timeouts.** `runWallClockComputeAction` (`src/main-process-helpers.js`) kills the active child via `terminateProcessBestEffort` past a per-job limit, then waits for both child exit and job settle before releasing the queue, bounded by `AI_COMPUTE_TIMEOUT_MS.wallClockSettleGraceMs` so an unkillable child cannot hold it forever. The grace timer is cleared on both race outcomes so a first-settling action cannot leak a live callback, while the timeout promise still settles if the action never does. That timer-cleanup correction is a Speakrs-review exception to the plan freeze on `src/main-process/compute-timeout-helpers.js`. It must also terminate processes registered *after* timeout/quit/settlement — including a transcription child spawned after an awaited CUDA probe during settle grace.

| Job | Limit |
|---|---|
| Transcription | `getTranscriptionComputeTimeoutMs`, 30–120 min by model size |
| Diarization | 30 min (`AI_COMPUTE_TIMEOUT_MS.diarization`) |
| Guided transcription | `getGuidedTranscriptionComputeTimeoutMs(modelSize)` — model budget + 30 s margin. The flat `AI_COMPUTE_TIMEOUT_MS.guidedTranscription` is a documentation floor only |
| Summary | 90 min (`AI_COMPUTE_TIMEOUT_MS.summary`), with the metadata-phase exemption above |
| History Q&A (`ask-history`) | 10 min (`AI_COMPUTE_TIMEOUT_MS.historyQa`) after preflight hit |
| Meeting preflight (`retry-transcription`) | 60 s (`AI_COMPUTE_TIMEOUT_MS.meetingPreflight`) |
| Whisper preload after admission | 30 min (`AI_COMPUTE_TIMEOUT_MS.modelDownload`); partial HF downloads stay resumable |
| Add-on setup validation | 15 min (`AI_COMPUTE_TIMEOUT_MS.addonValidation`) |

`AI_COMPUTE_TIMEOUT_MS.modelDownloadIdleWait` and `.gpuRuntimeComputeIdleWait` (both 15 min) are retained for documentation only — the live path uses between-job `gpuResourceActionQueue` admission instead.

Windows and Linux Whisper resolve managed CUDA at queued job start via `resolveCudaStatusForTranscription`. A missing installation uses CPU. A present installation requires a fresh managed runtime check and CUDA execution. Uninstall and failed setup invalidate `cachedCudaStatus`. Main records the actual `device` and compute type from the result JSON.

**Queue-state sequencing.** `transcription-queue-state` payloads carry a monotonically increasing `seq`. Renderer init snapshots and pushes with `seq <= lastAppliedTranscriptionQueueSeq` are ignored **completely**, including terminal-transition side effects. The `transcription-progress` string payload is unchanged — leave it alone.

**Imported audio.** Main verifies the chosen transcription engine and local readiness before conversion and again before committing the playable copy. Import uses regular recording finalization to save the frozen attempt before queue admission. Startup resumes pending imported attempts through the same post-scan path. Quit cancels and drains conversion or waits for an in-progress save to settle before draining transcription. Summaries require an explicit request from History.

**Setup validation vs compute.** `createAbortableComputeAction` blocks on `waitForAiComputeQueueIdle` until `hasPendingWork()` is false (no 15 s false-failure), enqueues the validation subprocess on the compute queue, and wraps it in `runWallClockComputeAction`. Validation is user-triggered setup work, never automatic post-transcription behavior.

## Platform policy and acceptance baseline

- Windows 10/11 x64; macOS 15+ on Apple Silicon (`arm64`) for v2.11, an approved exception to the earlier repository baseline.
- Linux Core Beta (Omarchy first) is merged to `master` (`docs/initiatives/LINUX_SUPPORT.md`). Pulse/PipeWire capture uses opaque device IDs (`pulse-source:<name>`, `pulse-monitor:<name>`, `pulse-sink:<name>`, `none`); renderer and IPC must not `parseInt` them. Packaged x86_64 AppImage + pacman + experimental `.deb` (`AvaNevis-Setup-*`, electron-builder 26.x `toolsets.appimage` `1.0.2`, no host fuse2). Core Beta transcription remains CPU `faster-whisper` until the user installs the optional managed CUDA 12 runtime. Linux managed CUDA installation uses stdlib Python `zipfile` extraction (path-traversal guarded, regular files only) instead of runtime `python -m pip install`. Linux CUDA setup is offered on x86_64 when an NVIDIA GPU is visible (`/proc/driver/nvidia` first, then `nvidia-smi`; the same detector feeds Settings, `check-gpu`, and install preflight). It is tested on CachyOS x86_64 + RTX 4070 and best-effort on other NVIDIA Linux. While a managed runtime tree exists, transcription is fail-closed CUDA; Settings keeps Uninstall reachable next to Repair so a broken or leftover tree can return to CPU. Linux children always clear ambient `LD_LIBRARY_PATH` and only repopulate it with validated managed and driver directories for an admitted runtime. Linux speaker identification is Speakrs-only (CUDA 12 only, no CPU fallback). Summaries stay greyed `unsupported` until their own gate passes, with no cloud path. Phase 3 60-minute soak was cancelled 2026-08-27 (not run). Gate B closed 2026-08-28; the release workflow includes all three Linux artifacts. **Supported** Linux targets are Omarchy 4 and CachyOS x86_64 on Hyprland/Wayland + PipeWire (same Core Beta payload). Ubuntu, vanilla Arch, Fedora Workstation, SteamOS Desktop Mode, other CachyOS desktops, and extra desktops are **experimental betas** (`docs/guides/LINUX_EXPERIMENTAL.md`) with no hardware claim. The Ubuntu desktop recording/`safeStorage` smoke remains open. Linux packaging verification must not require `dpkg-deb` (Arch-family hosts use `ar`+`tar`).
- `src/main.js` keeps a `faster-whisper` fallback for Intel Macs in dev logic, but packaged builds do not target Intel.
- New transcription work (record, import, Retry, startup resume) is Parakeet v3 only (Workstream H, H-1): CPU `int8` ONNX on Windows/Linux x64 unless the CUDA `float32` adapter is set up and `ready`, MLX Metal on macOS arm64. An explicit adapter or device always wins, so an explicit GPU request never falls back to CPU. Explicit Whisper requests fail closed with `WHISPER_RETIRED`; requests without an engine, and stored or legacy Whisper requests on Retry/resume, become Parakeet requests after language validation. Under Decision `T2`, the picker's chosen language (`'auto'` or one of `PARAKEET_SUPPORTED_LANGUAGES`) is preserved as a label on the recording (`transcriptionRequest.language`, and `meeting.language` until Parakeet reports a `detectedLanguage`), while Parakeet v3 always detects spoken language itself and never steers recognition on the chosen label. Languages outside `PARAKEET_SUPPORTED_LANGUAGES` fail closed with `PARAKEET_UNSUPPORTED_LANGUAGE` and startup resume skips them. Historical Whisper metadata in `meetings.json` is never migrated or rewritten, and Whisper code stays (unreachable for new work) until H-3. Since H-2 the renderer offers one Settings > Transcription section (no Whisper engine or model pickers) and one language list, Auto-detect plus the 25 Parakeet v3 languages, shared by recording defaults, the import dialog and Settings and kept in step with main's list by a test. A saved default outside that list becomes Auto-detect once on startup (the settings `whisper` object is kept; recordings are untouched). History, Activity and the subtitle export dialog show recordings whose saved language Parakeet v3 can't transcribe as unavailable with the reason and no Retry/Re-transcribe; their existing transcripts stay readable, searchable and exportable. The Whisper notes below describe that retained code.
- **Python ABI fail-closed gate:** Managed userData Python add-ons (managed CUDA and Parakeet runtimes) must reject foreign CPython ABI extensions (such as legacy `cp311` `.so`/`.pyd` artifacts on a `cp313` runtime) fail-closed before admission and surface Repair/Reinstall guidance instead of importing incompatible native extensions.

### Local History Q&A lazy session & safety unloads

- **Readiness & Linux fail-closed gate:** History Q&A uses the selected installed model and its pinned `llama.cpp` runtime. On Linux x86_64, both eligibility checks and compute-start admission require the managed CUDA 12 runtime with zero CPU or cloud fallback. Never auto-download add-on files when opening Chat or asking a question.
- **Zero-VRAM idle, 3-tier grounded routing & General Chat mode:** Neither app startup nor switching to the `Chat` tab starts `llama-server`. For grounded scopes (`scope.type` `'all'` or `'selected_meetings'`), every `ask-history` call first syncs the FTS5 index and runs `backend/history_qa/retrieval.py` *before* acquiring `aiComputeActionQueue`: small scopes whose timestamped transcripts fit within the model's dynamic token budget route to `direct_full` (chronological full-transcript evidence without brittle keyword filtering), while larger scopes use conversation-aware two-stage retrieval (`targeted`/`overview`) with follow-up entity carry-over, rolling turn compaction, and duration/char-capped granular timestamp blocks; zero-hit grounded queries fail closed immediately with `no_matching_excerpts` and do not load a model (a previously warm server remains resident until its normal unload). For explicit General Chat mode (`scope.type === 'none'`, `chatMode: 'general'`), `ask-history` bypasses FTS5 sync/retrieval and streams plain Markdown directly over the same local loopback server with zero citations (stripping any accidental `[E\d+]` tokens in `citation_verifier.py`). Mode switches enforce a clean conversation-history boundary (`sliceMessagesSinceModeSwitch`) so grounded excerpts and general turns never bleed across modes, and corrupt saved scopes continue to fail closed to `{ type: 'selected_meetings', meetingIds: [] }`.
- **Loopback `llama-server` + `llama-cli` fallback:** When verified regular-file `llama-server` sits beside `llama-cli` inside `runtimeDir/extract` (and matches pinned Linux size/SHA-256), `history-qa-service.js` starts it lazily on `127.0.0.1` with an ephemeral port reserved on loopback and released before server launch, `--no-webui --parallel 1 --reasoning off` (or `--reasoning auto` when `disableThinking: false`) plus per-model `--reasoning-effort` and `--reasoning-budget` flags when configured, and a per-launch 256-bit random `LLAMA_API_KEY` env var (never passed in CLI argv, logged, or exposed to the renderer). `backend/history_qa/qa_runner.py` enforces strict `http://127.0.0.1:<port>` loopback validation, bypasses proxies via `urllib.request.ProxyHandler({})`, receives its payload via `--stdin-json`, requests `response_format: {"type": "json_object"}` in grounded mode (or direct Markdown in general mode) with bounded SSE `draftMarkdown` streaming over `history-qa-progress`, and passes `citation_verifier.py` fail-closed block-level Markdown verification (with 1 bounded JSON/citation repair pass, returning `verification_failed` if unverified after repair or preserving the model's concise explanation on `insufficient_evidence`) where citation metadata comes solely from the immutable retrieved evidence map and untimed summary citations render as `Title · Summary`. When `llama-server` is absent or unverified, Q&A falls back cleanly to single-turn `llama-cli`.
- **Single model process:** A resident Chat server can serve another turn only when its model, artifact and runtime identity match. The shared slot covers the server, CLI Chat, summaries and setup smoke. Main releases the slot before loading another model, testing setup, mutating live add-on files or running a competing GPU job. POSIX release requires the process group to disappear. On Windows the launcher contains the model tree in a named kill-on-close Job Object and a separate probe confirms exit. Failure to confirm release blocks a subsequent load. Manual Free memory, idle unload and quit drain use the same release check.

### Parakeet allocation failure reporting

Classify the full captured child diagnostic before applying display truncation;
ORT may report `Failed to allocate memory` after lengthy startup warnings rather
than the literal `out of memory`. Persist bounded actionable memory/retry guidance
for `PARAKEET_OUT_OF_MEMORY` without replacing previous output, retrying another
engine or changing admission. Other explicit runtime codes retain their existing
handling. This reporting behavior does not establish packaged UI acceptance.

### Parakeet cancel and failure guidance

A user cancel of an active Parakeet attempt follows the Whisper job: it persists
`Cancelled by user` (never the wall-clock quit text), marks the queue job failed
with phase `cancelled`, clears the cancel flag so an ordinary Retry can re-admit
in the same session, and leaves no candidate transcript or captions. History
renders the persisted codes `PARAKEET_ARTIFACT_INVALID`, `PARAKEET_RUNTIME_INVALID`,
`PARAKEET_GPU_UNAVAILABLE`, `PARAKEET_SELECTION_UNAVAILABLE`,
`PARAKEET_NOT_INSTALLED`, `PARAKEET_UNSUPPORTED_LANGUAGE` and `WHISPER_RETIRED`
as plain Parakeet-only guidance (Repair, driver check, CPU option in Settings,
or Retry with Parakeet v3), and never implies an automatic CPU or Whisper fallback.

### Bundled Parakeet base runtime (direct builds)

`build/prepare-resources.js` stages the build host's base adapter
(`catalog.getBaseAdapterId`: `parakeet-onnx-win-cpu-v1`,
`parakeet-onnx-linux-cpu-v1`, `parakeet-mlx-metal-v1`) from its lock into
`build/resources/runtimes/parakeet-base/<adapterId>/<lockDigest>` via
`build/parakeet-base-runtime.js`: hash-pinned wheel downloads, traversal-guarded
extraction, then the lock's exact tree, size and SHA-256 check. Direct NSIS,
Linux and macOS packages ship it at `resourcesPath/runtimes/parakeet-base`; the
MSIX config replaces `win.extraResources`, so Store builds keep only
`runtimes/parakeet`. At run time `resolveBundledRuntime` prefers the Store
runtime, then a present base tree for a base adapter, otherwise the userData
runtime. Bundled base trees get the Store-style structural check (signing may
rewrite Mach-O files), are never written to, and missing or invalid bundled trees
fail closed with `PARAKEET_RUNTIME_INVALID` without a download. Setup then
downloads only model and VAD weights (macOS: model only) after explicit consent,
prunes any older userData runtime for that adapter, and writes device evidence to
userData. GPU adapters are never bundled; the managed GPU runtime stays an
explicit optional setup.

### Store distribution mode (zero runtime code downloads)

When `resolveDistributionMode` (`src/main/distribution-mode.js`) resolves `distributionMode === 'store'` (`isStoreBuild: true`, `allowsRuntimeCodeDownload: false`), AvaNevis obeys store no-downloaded-executable-code policies without removing core features:

- **First-run model download:** Neither direct nor Store builds auto-download transcription models on startup (since `H-2`, the first-run Whisper setup modal is removed). Users can launch and record immediately; Parakeet model setup happens only after explicit consent in **Settings → Transcription**.
- **CUDA runtime downloads & Windows Store system CUDA detection:** `install-gpu`, `ensure-compatible-gpu-runtime`, and `uninstall-gpu` reject fail-closed with `STORE_RUNTIME_DOWNLOAD_DISABLED` without downloading or extracting CUDA wheels; passive `check-gpu`, `check-cuda`, and explicit on-demand `recheck-system-cuda` probes remain available. On Windows Store builds, `src/main-process/system-cuda-detector.js` detects off the main thread once on startup (and refreshes on `recheck-system-cuda`, sharing any in-flight scan) the NVIDIA driver (`%SystemRoot%\System32\nvidia-smi.exe` or `%ProgramFiles%\NVIDIA Corporation\NVSMI\nvidia-smi.exe`, `shell: false`), CUDA 12.x/13.x Toolkits (`CUDA_PATH_V12_*`, `CUDA_PATH_V13_*`, `CUDA_PATH`, Registry via `reg.exe`, and `%ProgramFiles%\NVIDIA GPU Computing Toolkit\CUDA\v*` with verified regular non-symlink `cublas64_<major>.dll`), and cuDNN 9 (`CUDNN_PATH`, `%ProgramFiles%\NVIDIA\CUDNN\v9*`, and Toolkit `bin` with verified regular non-symlink `cudnn64_9.dll`), rejecting relative, UNC, traversal, missing, and symlinked directories or DLLs. Per-backend readiness keeps recording and CPU Whisper always ready, admits Speaker ID (Speakrs) with a compatible NVIDIA driver alone, admits Summaries & Chat (`llama.cpp`) with a compatible driver plus the CUDA 12 or CUDA 13 Toolkit matching the bundled `ggml-cuda.dll` import table (unknown linkage fails closed for this backend, and `buildSummaryRuntimeEnv` prepends only verified Toolkit `bin` dirs to the restricted `PATH`), and requires a compatible driver plus CUDA 12 Toolkit and cuDNN 9 for Whisper GPU and Parakeet GPU (failing closed on CUDA 13-only or missing cuDNN 9 while letting Whisper fall back cleanly to CPU). `backend/transcription/windows_cuda.py` (`configure_system_cuda`) and `nvidia_dll_loader.py` / `parakeet_bootstrap.py` load verified Windows Store system DLL directories via `SetDefaultDllDirectories(0x1800)` + `os.add_dll_directory` strictly on validated absolute non-symlink directories (`AVANEVIS_WINDOWS_SYSTEM_CUDA_DIRS`), leaving direct-mode managed CUDA (`AVANEVIS_WINDOWS_CUDA_DIR`) unchanged.
- **Summaries & Chat (`llama.cpp`):** Runtime archive downloads and archive extraction are disabled (`installSummaryRuntime` rejects with `STORE_RUNTIME_DOWNLOAD_DISABLED`). `checkSummaryRuntimeCache` and `setupSummaryModel` resolve and verify the bundled trimmed runtime under `resourcesPath/runtimes/llama-cpp` (non-symlink regular executables contained inside the bundled root, supporting both `<dir>/llama-cli[.exe]` and `<dir>/extract/llama-cli[.exe]`), failing closed with `STORE_BUNDLED_RUNTIME_MISSING` if absent or invalid. Pure `.gguf` model weights continue to download into `userData` on explicit user setup, and `removeSummaryModel` removes only `userData` weights without touching bundled resources or counting bundled files in `reclaimableBytes`/`sharedRuntimeBytes`.
- **Parakeet:** PyPI wheel downloads and `parakeet_bootstrap.py` wheel extraction are disabled (`downloadPlan(..., { allowsRuntimeCodeDownload: false })` excludes wheels; `materializeParakeetRuntime` rejects with `STORE_RUNTIME_DOWNLOAD_DISABLED`). Status, setup, compute admission, and validation verify the bundled non-NVIDIA runtime under `resourcesPath/runtimes/parakeet` (non-symlink, contained regular files, Python ABI checked), download only pure model (`float32` or `int8` separated via `modelRelativeDir`) and Silero VAD weights into `userData`, persist `device.json` and `NUMBA_CACHE_DIR` under `userData` so `resourcesPath` stays read-only, and remove only `userData` weights and device evidence on uninstall.
- **Parakeet v3 (`parakeet-tdt-0.6b-v3`):** Supports 25 European languages (`PARAKEET_SUPPORTED_LANGUAGES`) with `language: 'auto'` auto-detection (rejecting Whisper-only languages like `zh`, `ja`, `pa`, `hi`, `ko` fail-closed), while preserving historical `parakeet-tdt-0.6b-v2` recordings readable in `meetings.json` and cleaning up legacy v2 model directories (`LEGACY_PARAKEET_MODEL_REVISIONS`, path-jailed under `userData/ai-addons/models/transcription/parakeet/`) after v3 activates or on Parakeet removal. Windows and Linux x64 support explicit CUDA `float32` and CPU `int8` (`parakeet-onnx-win-cpu-v1` / `parakeet-onnx-linux-cpu-v1`) adapters; CPU `int8` passes `--bundled-site-packages` and `--probe-cpu` to `parakeet_bootstrap.py` while keeping CUDA and Metal 100% isolated (never falling back to CPU for a GPU request). Detected transcript languages outside the 11-language Summary catalog (or unidentified `'auto'`) surface a non-destructive prompt in Prepare Summary so the user explicitly chooses a supported Summary output language.
- **Store CUDA admission:** The scan worker checks the bundled `ggml-cuda.dll` without loading native code. Present PE import and delay-import tables must be file-backed and end in a complete zero descriptor. Ambiguous or malformed linkage blocks Summaries & Chat. A rejected scan invalidates cached admission for the Windows Store backends. Launch paths await valid readiness and revalidate the required DLLs. Parakeet children receive the Store flag even when the approved system DLL list is empty, so the restricted loader policy still applies.
- **Direct builds (`distributionMode === 'direct'`):** Retain managed CUDA and `llama.cpp` setup flows. Parakeet's base adapter uses the bundled base runtime described in "Bundled Parakeet base runtime"; GPU adapters keep the pinned wheel download.
