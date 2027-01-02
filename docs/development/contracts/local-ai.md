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

Catalogs own model refs, URLs, names, checksums, and runtime pins. Downloads are HTTPS and explicitly host-allowlisted; archives are hash-checked and traversal-guarded. Setup/validate full-hash catalog pins, compute rehashes changed fingerprints, and neither trusts user-writable `install.json`. Parakeet compute checks model, VAD and runtime catalog hashes before its live runtime probe (and before the guided speaker pass), reusing only process-local evidence for unchanged absolute path, size, mtime and ctime. Runtime tree checks remain live on every admission. Qwen3-ASR jobs reuse process-local hash evidence under the same rule (see [Qwen3-ASR local runtime and temp cleanup](#transcription-model-cache-and-offline-runtime)). A successful device probe is reused within the process (see [Parakeet device probe reuse](#parakeet-device-probe-reuse)). Summary sidecars are never removed after metadata commit. When the save of a summary ends with an error, main reads the recording again: a summary that the library names counts as saved, and the new files are removed only when the library answered and does not name them. After a save the older summary files of the same transcript go, and those that the library named for this recording until then, also of an earlier transcript, when their names are made from its audio name.

Summary models download through the app's own downloader, like every other model (`v0.5.7`, see "Downloads that go on"). The bundled Python helper (`huggingface_hub` 2.8.0, `token=False`, Xet off, so no token is read, sent or written) is asked only when that downloader cannot reach the source or is blocked on the way (`SOURCE_UNREACHABLE`, `SOURCE_BLOCKED`) and nothing of the file is saved: it uses the proxy of the system and follows redirects by itself. The helper cannot continue an earlier attempt, so what it leaves is deleted when it fails and before the next attempt. Every file must match the pinned SHA-256 before it is moved into place.

Live Linux CUDA admission always re-scans managed loader directories and required library paths. It may reuse SHA-256 evidence when `path + size + mtimeMs` is unchanged in the current process. A local attacker preserving size and mtime could bypass that hash skip, but an extra `.so` still fails the directory scan. Setup, repair, and install still full-hash; driver presence is still live-probed. GPU runtime timeout invalidates mutation authority before promotion. Passive `get-ai-addon-status` returns cached CUDA status and must not wait behind compute.

One compute queue serializes transcription, diarization, guided transcription, and generation. Preload and GPU runtime work admit between jobs through the resource queue. Preserve timeout termination/settlement, quit rejection, actual-device metadata, cache-completeness parity across JS/Python, offline-only behavior for complete caches, and user-triggered-only summary setup/generation.

### Privacy is a hard constraint

No cloud transcription. No telemetry or analytics. No background uploads. No network dependency beyond explicit model/update checks and build-time downloads.

**Idle network.** Without a user action the app may open one kind of outbound connection: the update check, in direct builds only. It runs 5 seconds after deferred startup work begins (250 ms after the window loads, or 2.5 s after it is created if loading is slow) and every 6 hours, against `api.github.com` in manual-package mode or GitHub Releases (`github.com` and its release-asset host) through `electron-updater` in in-app mode. If the user has turned on automatic update downloads (off by default, in-app mode only), a scheduled check that finds a newer release also downloads it from the same hosts. Store builds never check. Everything else must start from an explicit user action (model or add-on setup, a manual update check or download).

The person can turn the update check off in Settings > Updates ("Check for updates automatically", on by default). Off stops both timers and turns automatic update downloads off with them; from then on the app opens no connection that the person did not start. "Check for updates" and the Help menu still work. The rules of the two preferences are in `ipc.md`, "In-app auto-updater and store distribution mode". Settings > Storage & Data says in three lines what the network is used for, that anyone using the computer account can open the recording files, and that backup or sync tools keep their own copies of a deleted recording. Those lines promise nothing about where files can go.

Electron's built-in spellchecker stays off. Left alone, Electron downloads a Hunspell dictionary for the system locale from `redirector.gvt1.com` (Google) whenever a session is created, including the `electron-updater` partition, and re-adds the locale default on every launch. This is measured on Linux; Electron documents the same downloader for Windows, and macOS uses the system spellchecker instead. `webPreferences.spellcheck: false` and `setSpellCheckerEnabled(false)` do not stop that download, even when the disabled state is already stored in the profile. `src/main-process/network-privacy.js` therefore handles `session-created`, registered at the top level of `src/main.js` before `app.whenReady()`: it clears the session's dictionary list first (this cancels the pending load), disables spellcheck and points the dictionary downloader at an inert `file:` URL. The handler must stay synchronous: on the probe, clearing the list 50 ms after `session-created` already let the request out. Spelling underlines are off on every platform, macOS included (`spellcheck: false` and `setSpellCheckerEnabled(false)` also switch off the system spellchecker there). The main window takes its `webPreferences` from `buildMainWindowWebPreferences` (`spellcheck: false`, sandboxed, context-isolated). `tests/js/network-privacy.test.js` pins all of this. Do not add `--disable-background-networking`, `--disable-component-update`, `--disable-domain-reliability` or `--no-pings`: Electron 46 does not compile them in.

A new `BrowserWindow`, session partition, `net`/`fetch` caller or Electron pin needs a new packaged idle capture (method and evidence: `V0_5_QUALIFICATION.md`, `H-16`). The Windows Direct and Store builds passed on `2026-12-13`.

### Local AI add-ons: catalog-driven and explicit

Settings and user-facing copy refer to the local summary/Q&A add-on as **Summaries & Chat**, while internal status keys, channels, and sidecars retain `summary` / `history-qa`.

The add-on manifest holds a `summaryLibrary` of catalog model IDs and one
`defaultModelId`. The legacy ready entry becomes the default without fetching
weights. Models own their weights and cache under `ai-addons/models/summary`.
`ai-addons/runtimes/llama-cpp/<runtime-id>` is shared by installations that pin the
same runtime. Every current runtime (Windows, macOS and Linux) pins the SHA-256 and
size of each extracted library, both executables and the licence. Status checks stat
those files and require exactly one executable of the pinned name under `extract/`,
at its pinned path, because every launcher finds it by name; checksum checks also
hash them and scan for loader files that are not pinned: an extra `.so`, `.dylib`
or `.dll` (any case on Windows and macOS) in a directory that holds pinned
libraries or the executable fails. On Windows and macOS every symbolic link under
`extract/` must also resolve to a pinned file inside it, so the macOS alias links
(`libllama.1.dylib` and the like, which `llama-cli` loads) are bound to the pinned
dylibs, and a link to an unpinned file, a link out of the root or a directory link
fails. Unpinned files that a loader does not resolve, such as the extra tools in
the upstream archives, are allowed. A file system error during either scan
leaves the runtime invalid; it never fails the status call. An older per-model `models/summary/<id>/runtime/<platform>-<arch>`
folder stays readable but is never the current runtime. `checkSummaryRuntimeCache`
checks it against the model's legacy runtimes: a pinned legacy build (every Linux
build) is accepted only when its files match its pins, and on Windows and macOS,
whose builds before `b13171` have no extracted-file pins, the folder is taken as
the oldest of them, so it never gets launch flags of a newer build (such as the
`q8_0` KV cache). Either way the folder and its `extract/` must be real
directories, not links; `extract/` must hold exactly one file whose name matches
the executable name in any case, a regular file (not a link) whose real path stays
inside `extract/`; and the executable the runtime check resolves, which every
launcher starts, must be that same file. Such a folder is
reported `runtimeOutdated: true` (with `legacyPerModelRuntime: true`, and
`legacyCudaMajor: 12` for a Windows or Linux CUDA 12 build), so it follows the
Repair gate like a legacy shared runtime. A folder that matches none of this is a
runtime that fails validation and needs Repair. Setup adopts a private runtime into
the shared folder only when the current runtime has extracted-file pins and every
file matches them; otherwise Repair downloads the pinned build. Older runtimes are
removed only once a verified current runtime is in place, and after a download only
once it passes validation.
Setup stages runtime downloads and reserves the resource queue before promotion. Parakeet setup
hard-links installed model and VAD files into staging only after a full SHA-256 match
with the catalog; anything else is downloaded. Python children always use UTF-8 for
standard streams (`PYTHONIOENCODING`), on every system and whatever the user has set,
because Node writes and reads UTF-8. Every start of a child sets `setEncoding('utf8')`
on its output, so a letter that is cut between two pieces stays whole.
Cancel and Quit kill Python children, so `cleanupParakeetDecodeTempDirs` removes their
leftover `avanevis-*` folders in the system temp folder (transcript prompts, decoded
audio) at the next launch, only when they are older than the app session.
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
configurations have been tested. Unified stock `llama.cpp` `b13368` runtime
artifacts (`CURRENT_SUMMARY_RUNTIME_ARTIFACTS` in `src/ai-addon/catalog/summary-runtime-artifacts.js`: CUDA 13.5 on
Windows and Linux, Metal on macOS) back all catalog models for new installs (Qwen3.5, Inkling 2 Mini,
Bonsai 2 `9B` `Q2_0`, Bonsai 2.5 `27B` `Q2_0`, Gemma 4, and v3.2 peer models);
the audited Linux `b13368`, `b13171` and `b13023` CUDA 13.5 (`libcudart.so.13`, `libcublas.so.13`,
`libcublasLt.so.13`) and legacy CUDA 12.8 (`libcudart.so.12`, `libcublas.so.12`,
`libcublasLt.so.12`) archives have no `libnccl.so.2` dependency and pin runtime
libraries from the official `cudart` archives. Legacy summary runtimes — the `b13171` builds from
v0.5.1 (`B13171_SUMMARY_RUNTIME_ARTIFACTS`) and the v0.5.0
`b13023` CUDA 13.5 and Metal builds (marked `runtimeOutdated: true` without
`legacyCudaMajor`), Windows/Linux
CUDA 12 builds (`B13023_SUMMARY_RUNTIME_ARTIFACTS` CUDA 12, `b9173`/`v0.3.0`, and
`b12631` via `LEGACY_SUMMARY_RUNTIME_IDS`, `getSummaryRuntimeById`, and
`checkSummaryRuntimeCache` fallback, marked `runtimeOutdated: true` and
`legacyCudaMajor: 12`) and pre-unification macOS Metal builds (`b9173`/`b12631`,
marked `runtimeOutdated: true` without `legacyCudaMajor`) — stay only as
existing-install continuity, while uninstalled catalog models on Linux evaluate
against the current CUDA 13 replacement gate. A model takes its status only from
its own setup record, so a model without one reports `notConfigured` even when
its runtime check finds a shared legacy runtime that another model owns. From v0.5.3 a model on one of
these runtimes does not start a summary or a Chat answer while **Repair** is
reachable for it (see [Runtime Repair gate](#runtime-repair-gate-and-summary-failure-codes)).
A retired model and a device where `repairAvailable` is `false` keep running on
the runtime they have. **Repair** exposes replacement eligibility via
`repairFit` / `repairAvailable` / `repairBlockedReason`, supports fail-closed
`runtimeOnlyRepair: true` (verifying installed weights first and rejecting with
`SUMMARY_MODEL_DOWNLOAD_CONSENT_REQUIRED` rather than silently downloading
replacement weights; passive `verifyChecksums: false` refreshes preserve
persisted checksum-mismatch errors across both default and non-default library
models and report full re-download/storage bytes for checksum-mismatched
multi-shard models), installs the current pinned runtime (`b13368` CUDA 13.5 or
Metal), validates it, and removes the old files (a canceled or failed Repair
keeps the legacy files in place, and the model stays behind the Repair gate
until a Repair succeeds), while preserving the legacy NCCL validator
path for `ai-dock v0.3.0`. A retired model keeps the library status it had when
its runtime-only Repair is cancelled (in the runtime download or in validation),
and its error text when that status is `error`, so it stays in the library and
stays the default: a retired entry at `notConfigured` would be dropped, and its
weights can never be downloaded again. When a working legacy runtime is present,
a failed Repair records `ready` (the failure as its error text), because the
model keeps running on that runtime, behind the Repair gate where Repair is
reachable. Without one, a failed Repair records `error` and keeps the
entry too. The library lists a
retired model only while it has files under its model folder, a `ready` record or
a pending removal; a leftover record without files (such as an old download
`error`) is hidden and treated as absent: `loadManifest` and
`checkAiAddonSetupStatus` drop it, so it is not the default, it does not set the
feature status, and the next model that becomes ready takes the default. Only
the record goes; nothing on disk is deleted. A listed retired model is never offered a download: with its
files it sits under Installed, and without them it offers only **Remove model**.

Multi-shard setup hashes every shard against its full pinned SHA-256 and size.
When one shard fails (download error, checksum mismatch, or install error), the
shards that passed in that run stay on disk and the model reports `error`, not
ready. The next setup hashes each kept shard against its pin again, reuses the
ones that still match and downloads only the rest. Only the file that failed its
own check is deleted: a shard that the run had not checked yet stays, and the
next setup checks it.

A cancel (in a download, a hash or validation) gives back what was there before
the run, apart from the saved parts ("Downloads that go on"). It removes every
partial `.download` file and every model file the run
added, puts the previous runtime back, and leaves the setup record as it was, so
a cancelled check neither makes a failed model `ready` nor forgets one. A model
file that was on disk before the run stays, hashed or not. If it had no record,
it gets a `notConfigured` one; if the run had already removed the only file
because it failed its hash, the record goes too.

A runtime swap keeps the old folder as `<runtime>.backup` only until the outcome
is known. A cancel or a failed Repair puts it back. Any other ending keeps the
new runtime, which matched its pins, and deletes the backup, also when a model
download failed afterwards. A setup that finds a leftover backup beside a valid
runtime deletes it.

Saved and shown setup errors hold no full local path (`hideLocalPaths`).

Once `ready` is saved, no later error (an older runtime that is in use, a failed
memory reading) removes the new runtime. The add-on record file (`manifest.json`)
is never replaced by an empty list: while it is locked or access is denied, a
setup, check or removal stops with `AI_ADDON_RECORD_UNREADABLE`; a damaged one is
copied to `manifest.damaged-<time>.json` first and does not block a setup.

A check saves `unsupported` only for a device that was read and cannot run the
feature. When the GPU could not be read (no reading yet, `nvidia-smi` failed or
timed out, or the driver shows no GPU), the check ends with an error and the saved
state stays (`gpuNotRead`).

On Linux, "`nvidia-smi` was not found" (`driverMissing`) is an answer: it is kept until the next live check, so the
page stops asking and says what is needed. A kept answer older than 5 minutes is asked again in the background by the
next status, and only this one, because the check unloads the Chat model. A timeout or another error is never kept.
Known limit: speaker names after a transcription look at the kept answer first, so a driver installed while the app
runs counts only after Re-check, a later status or a restart.

A Speaker ID setup refuses at once while other local AI work runs, but not after
its download: putting the checked files in place waits for queued GPU work, and a
cancel ends that wait.

**Check this computer** reads the local machine before download. It probes current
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

**Token & legacy Pyannote cleanup (hard constraint).** Active add-ons (Speakrs, Parakeet, and Summaries & Chat) are token-free and must never inspect, decrypt, log, proxy, or persist Hugging Face tokens. Child environments clear `HF_TOKEN`, `HUGGINGFACE_HUB_TOKEN`, `HUGGING_FACE_HUB_TOKEN`, and set `HF_TOKEN_PATH` to `os.devNull` via `buildClearedHuggingFaceTokenEnv()` (never `""`, which `huggingface_hub` reads as `Path(".")`). `python-runtime.js` does this for every Python child. Every Hugging Face variable of the user (`HUGGING_FACE_ENV_KEY_PATTERN`, in any case: `HF_ENDPOINT`, `HF_HUB_OFFLINE`, `HF_HOME` and so on) is dropped where the user's environment enters a child (`withoutHuggingFaceEnv`): the shared and the Parakeet Python environment, the Python check at the start, the model download, the Qwen3-ASR engine and the Chat server. What the app sets is added after that and stays; tests of the downloader set `HF_ENDPOINT` on the Python helper that they start themselves. Legacy installations with `manifest.diarization.engine === 'pyannote'` normalize cleanly on load to Speakrs (`notConfigured`) without throwing, and obsolete `userData/ai-addons/dependencies/diarization/` and `userData/ai-addons/tokens/diarization-huggingface-token.bin` are cleaned up safely (path-jailed, best-effort) without touching recordings, transcripts, or historical `ai.diarization` metadata in `meetings.json`.

**Speakrs is the sole speaker-identification engine across all platforms.** Explicit Speakrs setup stages and hashes the immutable 0.8 model leaves, validates native inference on staged paths, and activates the revision with an atomic manifest write. Cancellation or failure preserves the previous active manifest and files. Speakrs removal owns its model root and legacy private `runtimes/speakrs-ort` tree. Linux is driver-only since H-7: speakrs 0.8.1 (cudakit) dlopens only the driver's `libcuda.so.1` and runs embedded PTX/cubins, so no CUDA runtime is installed for it and its gate is the NVIDIA driver reading described below. macOS targets native CoreML on arm64. Windows Speakrs uses native CUDA (PTX JIT) and restricts its Rust process DLL search to System32 before inference; failure to establish that policy fails closed. Native qualification remains bounded to the tested GPU and driver. Transcription and Parakeet retain their separate runtime ownership.

> **Trap:** never set `HF_TOKEN_PATH` to `""` — `huggingface_hub` reads that as `Path(".")` and breaks offline Hugging Face loads. The helper sets it to `os.devNull`.

**Supply chain (hard constraint).** Summary downloads stay HTTPS and host-allowlisted via `DOWNLOAD_REDIRECT_HOSTS` in `src/ai-addon/download-helpers.js` — maintain that list when HF/Xet CDNs rotate, and **never** add `*.hf.co`-style wildcards. Runtime archives verify pinned SHA-256 and extract through the path-traversal guards in `src/ai-addon-archive-helpers.js`, off-thread (`src/ai-addon-zip-extractor-worker.js`, `src/ai-addon-tar-extractor-worker.js`). The guards read the text list of the system `tar`, so it always runs with `LC_ALL=C`: in another language a word of the list changes and good archives are refused. A hard link is refused in the list form of every `tar`. Summary models, their runtimes and the speaker model are pinned in `src/ai-addon/catalog/` (re-exported by `src/ai-addon-state.js`) — never hard-code URLs, filenames, checksums, or runtime names in renderer or business logic. Diarization model refs are resolved from the catalog **in the main process**, never trusted from renderer input.

- Diarization runs automatically only after transcription, when setup is complete and platform policy allows. Speakrs is accelerator-only across all platforms: Windows **CUDA** (PTX JIT), macOS Apple Silicon **CoreML-only**, and Linux **CUDA** on the NVIDIA driver alone (no managed CUDA runtime since H-7). Do not add a CPU fallback.
- For new recordings with diarization ready, prefer guided transcription: Speakrs first, padded speaker windows, then transcribe those windows. A word that overlaps a turn goes to the turn it overlaps most. A word beside every turn (the first word of a turn can be timed before it) or without length goes to the nearest turn within the padding, or else to the window that heard it. A word inside a turn too short to transcribe goes to the speaker of that turn when it is one speaker who also has a longer turn, otherwise it stays with the nearest turn. Every word the engine returned is kept once: the window of the word's own turn comes first, and a word from a neighbour window is added only when the own window did not hear the same sound. If it fails, save a normal transcript and persist diarization error metadata. When the speaker program works and finds nobody, that is a result, not a failure: the full recording is transcribed and `ai.diarization` is saved as `completed` with `speakerCount: 0`. Recordings from before v0.5.6 hold the error text "Speaker Identification produced no usable transcription windows." instead, and the page reads both the same.
- The `Date:` line of a transcript file is the library's date of the recording in local time (`--recorded-at`), for every engine and after a retry. Without a readable date it is the current time. Existing files are not rewritten.
- **Setup of a summary model:** the check of the free space takes off what the saved parts hold, and counts a file that is in its place and still has its part once. What the Python helper left is space that comes back, because it is deleted before the download starts. A cancel also stops the check of model files that are there already.
- Summaries are **always user-triggered** from the Record page or History. Setup is always an explicit user action — no hidden or background downloads. The summary input holds only spoken lines: the header the app writes (title, details, `## Transcript`) and the `No speech transcribed.` notice below it are left out, while a spoken line that looks like one of them stays. A transcript without speech is refused before a model starts; `src/main-process/transcript-speech.js` and `summary_pipeline.py` hold the same header rule.
- Meeting AI metadata accepts only `diarization` and `summary`, keeps sidecar paths under recordings, and stores only concise sanitized strings.
- The summary JSON sidecar may hold `runStats` beside `summary` and `metadata`: numbers about the run and fixed prompt kinds, never text, paths or language names (`backend/summaries/run_stats.py`). `prompts` lists each prompt sent, in order, up to 500, with its kind (`chunk`, `chunk-retry`, `chunk-repair`, `merge`, `merge-retry`, `merge-repair`, `summary-check`; a sidecar written before `v0.5.4` can also hold `transcript-check`, from the check of the transcript that no longer exists); `tokens` is there only when that exact prompt was measured, so the `llama-cli` path has none. Collecting it adds no server call and must never fail or delay a summary. It stays out of the runner's result, `meetings.json`, search and the UI. Readers must accept a sidecar with a missing or damaged block.
- Transcription metadata records `transcriptionDevice` / `transcriptionComputeType` (`cpu`/`cuda`/`mps`). MLX may report `metal` in result JSON; `meeting_manager` normalizes that alias to `mps`. Guided transcription reports the Parakeet v3 runtime separately from `diarization.device` (Speakrs `cuda`/`coreml`). Historical Whisper-era recordings preserve their stored Whisper metadata read-only.
- Add-on caches live under `userData/ai-addons/models/...` so app updates preserve installed artifacts.
- Stale summaries are detected through `sourceTranscriptHash`. Transcript attempt commit clears obsolete diarization metadata in the same atomic transaction; failed attempts retain prior speaker outputs. Newly persisted speaker sidecars carry `sourceTranscriptHash` for the committed Markdown. Summary loading uses speaker text only when that hash matches; unbound legacy, mismatched, missing or damaged sidecars fall back to current Markdown. A sidecar path outside the recordings folder is refused.
- Summary generation applies a snapshot of the recording's speaker names to the loaded utterances before prompting. Completed summaries record that snapshot's `speakerNamesHash`. A later name edit offers regeneration and preserves the saved summary and its transcript provenance.
- **Language of a summary** (policy `summary-language-v6`). A summary is written in the
  language its request names, whatever the recording is in, and no summary is refused
  because of the language of its transcript. The request carries `summaryLanguage` and
  `summaryLanguageSource` (`recording` or `chosen`, see
  [ipc.md](ipc.md#summary-language-payload)) and a matching `sourceTranscriptHash`.
  The policy lists 40 languages: every language the app can transcribe, and Punjabi for
  recordings of the retired Whisper engine. `src/summary-language-policy.js` and
  `backend/summaries/summary_language.py` hold the same list and a test compares them.
  A model's language label (`languageSupport`: `many`, `english`, `unstated`) is advice
  on the page and never blocks a language. Each catalog model carries a `makerUrl`, and
  every one must be on the exact list of trusted pages in
  `src/main-process/url-and-legal-helpers.js`; a test compares the two.
  *Language of a recording:* the words of the transcript win. `meeting_manager get`
  returns `textLanguage` from `backend/common/text_language.py`
  (`detect_text_language`, no model, the saved language as the hint for close pairs);
  without an answer the saved language counts, and without that English. Main resolves
  it itself before every run and never takes it from the page. With Latin or Cyrillic
  letters the detector names a language only from two different telling words, or one
  plus a word with letters only that language has, and no other language may lead when
  any single one of those words is left out; with at most five candidates one word is
  enough. Otherwise it gives no answer and the caller's own fallback applies (the
  choice on Record, the saved code in the search index, the earlier message in Chat).
  A short word stands in the list of every language that uses it every day; add a new
  word to all of them.
  *Prompt:* the instruction names the summary language and, when it is known, the
  language the transcript seems to be in. Names of people, places, products and
  organizations stay as in the source, and times, dates, numbers, amounts and units stay
  as stated. *Numbers* (`number_rule`, `v0.5.7`): when the recording is known to be in the
  language of the summary, and in a merge, the prompt asks to copy values as said, words as
  words and digits as digits, and the last line repeats it, because most wrong values came
  from turning spoken words into digits. In another or an unknown language it asks for the
  exact value, in digits: told to copy, a model left words of the recording in the summary or
  translated a clock time word by word. Both ask for the final value only after a correction
  and for no year, month or time of day in a due date that nobody said. Every prompt that
  contains the transcript ends with a last line that names the summary language again. When the summary language differs from the known
  recording language, that last line also carries the seven weekday names of both
  ("Translate each weekday with this table, never from memory."), after the transcript
  and never in the instruction, where the model did not follow them. Merge prompts have
  none. The names are `WEEKDAYS` in `backend/summaries/language_label_data.py`, and
  `tests/js/summary-weekday-names.test.js` compares them with Node's `Intl`. Electron's
  `Intl` lacks some of these languages, so do not read the names from it. Chunk, merge,
  JSON repair and grounded regeneration keep the summary language.
  *Check of the finished text:* `check_output_language` runs inside the tracked compute
  job on a bounded sample and answers `passed`, `unsure` or another language. Its prompt
  never names the expected language, and text under 40 letters is never sent to the
  model. Letter counts count a wide character (Chinese, Japanese, Korean) twice, so 400
  letters are about 200 Chinese characters. The model names the language of the text
  and says whether it is certain. Naming the expected language passes when it is
  certain, or when the text is under 400 letters. If it is certain of another language,
  the summary does not pass. Without a clear answer, or when the check itself fails, the
  text detector decides: at least one value has 40 letters or more, every such value
  must be recognised as the requested language, the recording's language may not appear
  at any length, and no other language may appear in a text of 40 letters or more. A
  summary that does not pass gets one more try within the existing one-repair budget;
  after that the better of the two is saved with `languageCheck: 'unsure'`. A finished
  summary is never thrown away for its language: a failure or timeout in the check or
  in the second try keeps the written text, the detector decides without a model
  answer, and a failed second try keeps the first text as `unsure`. A model answer names the expected
  language by the part before the first `-` or `_`, which must be exactly its code
  (zh-HK → zh), by its English name in `LANGUAGE_NAMES`, or by another name of the same
  language in `_OTHER_NAMES`, without regard to case; a neighboring language never
  matches, except that `zh` counts for Cantonese. These are model judgments backed by a
  word detector, not proof. Single words left in another language are too short for
  either and can pass.
  *Refusals:* a first reply with any sentence that says there is no transcript, although
  speech was provided, gets a second try (`backend/summaries/summary_grounding.py`). The
  second reply is refused only when such sentences, each with the sentence after it,
  make up at least half of the text of the summary, or of that part. In English, a
  later request for the transcript or a sentence that no summary is possible counts
  too. If the second try gives nothing better, a first reply that was not itself a
  refusal is kept and its language is checked. Outside English a denial must be about
  the recording's own transcript; the English patterns also match "content" by itself.
  *Saved:* `language`, `languageSource`, `transcriptLanguage`, `languageCheck` and
  `languagePolicyVersion` (allowed-fields list in `backend/meetings/paths.py`; exports
  carry them). Summaries from before `v0.5.4` (`languageSource: 'userConfirmed'`) stay
  readable. Every regeneration is an explicit request. Main freezes language, model and
  artifact identity, rechecks queued installation readiness, and verifies that the
  result carries the same language, source, recording language, a valid
  `languageCheck` and the transcript hash before finalization.
  Localized absence-of-transcript denials are rejected before the language check,
  using the shared retry budget.
  Chunk estimates use UTF-8 byte count divided by four (rounded up), retaining
  ASCII behavior while reserving more space for multilingual text. Malformed JSON
  repair keeps the complete grounded prompt and quotes at most 12,000 UTF-8 bytes
  of invalid output, dropping any incomplete final code point; output truncated at
  the token limit (`finish_reason == "length"` or an unclosed root JSON object,
  never salvaging nested child objects) instead regenerates concisely from the
  original grounded prompt without quoting the runaway reply, using the same
  one-retry budget and 32,768-token context. That second try, for a part as for a merge,
  asks for at most 6 points a section (`RETRY_SECTION_ITEMS`, in the words and in the
  schema) and limits every text (`RETRY_TEXT_LIMITS` as `maxLength`, only in that schema).
  Without the limits a model sometimes repeated one text without end, the second try was
  cut off too, and there was no summary; a larger output budget would not stop that.
  `end_limited_texts` ends a text that reached its limit at its last whole sentence, or a
  list of times at the first one. The byte estimate is not exact
  tokenizer admission. On the `llama-server` path it only seeds the first
  packing, and exact counts from the server decide what is sent (see
  [Prompt fit](#runtime-repair-gate-and-summary-failure-codes)); the `llama-cli`
  path still relies on the estimate alone.
  JSON schema keys, sentinels, names and timestamps remain stable; Markdown labels
  are localized. Language evidence is separate from platform runtime admission.
- `backend/summaries/templates.py` defines the recording-tag schemas, prompt
  instructions and render sections under `TEMPLATE_VERSION = "tag-templates-v1"`.
  Prepare summary lets users choose a format, defaulting to the recording tag or
  General (Other) for untagged recordings. The sidecar and `ai.summary` store the
  chosen template and version alongside the recording tag at generation time.
  `summary_prose()` reads the selected template's prose fields for language checks
  and uses the `meeting` template for legacy summaries without template information.

**Accepted tradeoff — summary checksum skip.** `generate-summary` calls `checkAiAddonSetupStatus({ verifyChecksums: true, verifyChecksumsIfChanged: true })`. After the first full SHA-256 match in a process, later generates skip re-hashing when the `path`/`size`/`mtimeMs`/`ctimeMs` fingerprint is unchanged, for model weights and runtime files alike. On POSIX, rewriting a file changes its `ctimeMs` even when size and mtime are restored, and no user call can set it back, so the next check hashes it again. On Windows `ctimeMs` is the NTFS change time, which the file's owner can restore (`SetFileInformationByHandle`), so a same-size rewrite with every time restored can skip re-hashing until the process restarts. A change time of 0 or none counts as no evidence for the runtime files: they are hashed at every check. This is deliberate for an already-locally-trusted file. **Setup, Repair and explicit validation (Check setup) always hash in full — do not weaken those gates.**

**`speakrs-cli` and its test WAV.** Only a status (`reuseSpeakrsCliHashes`) may skip reading them, after a SHA-256 match in this process and while path, size, `mtimeMs`, `ctimeMs`, `dev`, `ino` and the pinned hash are unchanged. A change time of 0 counts as none. A run, a set-up, a full check and the packaging checks always read both files, and neither use nor fill what a status remembered. Neither may be a symbolic link; a linked folder above them is fine. The program asks for no more memory than its WAV has bytes, whatever the header says. The Windows limit above applies to what a status shows, not to what may run.

### Summary finalization must not be interrupted

Finalization (`phase = 'metadata'`) begins **before** temp→final sidecar renames. Quit and cancel must not abort inside that region, and the immediate-quit kill loop must spare a metadata-phase `update-ai` process. In a Linux AppImage that process also needs the mount until it ends ([packaging.md](packaging.md#what-has-to-end-before-a-linux-appimage-may-go)). After a successful `update-ai` exit, **never delete sidecars** because of a late abort. When `update-ai` fails, the library is read again: the new files are deleted only when it is certain that no recording names them. A recording that names them counts as saved, and in doubt the files stay.

If the outer wall clock still rejects during metadata (hung `update-ai`), clear `activeSummaryGeneration` so later generates are not sticky-locked — the sidecars are already committed. A save that answers only after that removes no older files, because a newer summary can exist by then. Cancelling a summary still in preflight or queued (no metadata phase) must clear `activeSummaryGeneration` immediately so the UI is not stuck behind a dead queue slot.

### Quit drain

`drainAiWorkBeforeQuit` sets `quitCommitted` (which rejects new `start-recording` / `generate-summary`), notifies the renderer via `app-quit-progress`, **terminates** non-abortable transcription-class compute jobs rather than merely skipping the wait, and arms `allowImmediateQuit` inside `finally`. An audio import is stopped with the rest and waited for within the same limit: 30 seconds, or 90 while it is being saved.

**Gotcha:** the armed `before-quit` pass re-checks **recording only**. Remaining AI/GPU work deliberately falls through to force-kill — re-draining there previously looped forever. Decision helper: `resolveBeforeQuitAction` in `src/main-process/quit-lifecycle-helpers.js`.

The recording-quit path also notifies the renderer on the same `app-quit-progress` channel: `code: 'QUIT_RECORDING'` closes renderer recording admission for the async stop/dialog flow, and `code: 'QUIT_CANCELLED'` (no log message) reopens it when the user keeps the app open. Emission lives in `handleQuitDuringRecording` (`src/main/recorder/quit-during-recording.js`) so the behavioral quit harness executes it.

When a quit is cancelled or an update is not installed, `clearQuitCommitted` starts the same resume as a start does: a job whose turn came during the quit has left the queue, although its recording still waits.

### Transcription model cache and offline runtime

Whisper and its packages were removed in v0.5.0 (H-3), and its Windows managed
CUDA 12 runtime in H-4; new work is Parakeet v3 only (see Platform policy below).
Parakeet model, VAD and runtime files live in their own userData trees and are
checked by their catalogs before compute.
Summary generation uses `buildHuggingFaceOfflineEnv()` when artifacts are
installed.

**Retired Whisper cleanup (H-4).** `src/main-process/retired-whisper-cleanup.js`
owns everything Whisper left behind. It never touches recordings, transcripts,
`meetings.json`, the search index, Chat threads, summary sidecars, Parakeet
trees, Speakrs packs, `llama.cpp` artifacts or the Linux managed CUDA 12
tree (`userData/ai-addons/cuda/python`, owned by the H-7 cleanup below).

- *Automatic, app-owned paths.* `src/main/startup-cleanup.js`
  queues `cleanupRetiredWhisperArtifacts` once per start on `gpuResourceActionQueue`,
  after `cleanupGuidedTranscriptTempFiles`. It skips (and retries next start)
  while transcription, import, add-on setup, summary, Chat, a model process or a
  GPU runtime action is active or the quit is committed, and stops between
  removals once quit commits; the quit drain waits for the queue. It removes,
  inside `userData/ai-addons/cuda/windows`, only the `active` marker (≤128 B),
  `windows-cuda12-cp313-v<N>-<uuid>` generations and `downloads-<uuid>` staging
  folders (unknown entries are kept, and the folder is removed only when empty),
  and on macOS only `~/Library/Caches/avanevis/mlx_models/whisper-{tiny,base,small,medium,large-v3}-mlx`.
  It logs a JSON report only when something changed and is idempotent.
- *Shared Hugging Face hub (explicit only).* faster-whisper downloaded into the
  shared hub (`HF_HUB_CACHE`/`HUGGINGFACE_HUB_CACHE`/`HF_HOME` overrides, else
  `~/.cache/huggingface/hub`) and the old code recognised its folders by repo name
  alone, with no AvaNevis marker, so ownership cannot be proven. The ten exact
  `models--Systran--faster-whisper-<size>` / `models--guillaumekln--faster-whisper-<size>`
  folders under `~/.cache/huggingface/hub` are listed in Settings > Storage
  (`get-storage-usage` → `retiredWhisperCaches`, not counted in the total) and
  deleted only through `remove-retired-whisper-cache` after a confirm. That
  handler refuses while Clear or export is busy (`CACHE_CLEAR_BUSY`) and accepts
  only an allowlisted id (`RETIRED_WHISPER_CACHE_UNKNOWN`).
- *Path jail.* Each jail is resolved segment by segment: the userData or home
  base may itself be a link (it is resolved with `realpath`), but every segment
  below it and every candidate must be a plain directory or file, never a
  symlink or junction, and `realpath` must equal the expected path. Any
  mismatch refuses the whole jail (`RETIRED_WHISPER_CACHE_REFUSED` for the hub)
  and nothing is followed or deleted. Size accounting skips links.

**Retired Linux managed CUDA 12 runtime (H-7).** AvaNevis no longer installs
or repairs the Linux managed CUDA 12 wheel tree. Speaker ID and CUDA 13
Summaries & Chat use the NVIDIA driver directly, and Parakeet GPU keeps its own
pinned CUDA 13 runtime. `install-gpu` and `ensure-compatible-gpu-runtime` check
the trusted sender and Store download policy, then reject with
`unsupportedPlatform` without spawning or downloading; the wheel download,
staging worker (`linux-cuda-file-worker.js`) and `gpu-install-progress` push
channel are gone. An existing tree stays **read-only** for legacy pre-H-6 CUDA 12
Summaries & Chat installs only: `check-cuda` still probes it, those runtimes
keep their managed CUDA 12 admission until Repair moves them to CUDA 13,
`managedLinuxCudaRuntimeExists` is what keeps the Linux `check-cuda` probe
enabled, and Settings offers only Uninstall for it. Transcription does not read
the tree (Parakeet has its own runtimes).

The CUDA 13 upgrade card in Settings (Windows and Linux; guidance only in Store
builds) unloads any loaded model, runs the existing Repairs one at a time and, on
Linux, calls `uninstall-gpu` for this tree as its last step, only after every Summaries &
Chat Repair in the plan succeeded. A failed or canceled upgrade therefore leaves
the files of models that are not upgraded yet in place. Those models stay behind
the Repair gate until their Repair succeeds. When a legacy model cannot be
repaired, the plan keeps the tree and says so, and that model keeps running on
CUDA 12. Every Summaries & Chat step is a runtime-only Repair: a retired model
with valid weights gets one, like its library row, and a retired model whose
weights are missing or damaged is listed as a blocker that says to remove it and
download its replacement. A step counts as done only when the
returned status shows the result it needs. Parakeet setup elsewhere stays disabled
until the upgrade has settled.

`src/main-process/retired-linux-cuda-cleanup.js` runs once per Linux start on
`gpuResourceActionQueue` after the Whisper cleanup, with the same skip rules
(quit committed, local AI activity, active recorder) and the same path jail
(`userData/ai-addons/cuda`). It always removes `wheelhouse`, `wheel-stage-*`,
`python.staging-*` and `python.tombstone-*`. It removes `python` last, and only
when no legacy CUDA 12 Summaries & Chat runtime is on disk (the catalog's
`linux-x64` CUDA 12 runtime ids under `ai-addons/runtimes/llama-cpp/`, or a
per-model `models/summary/*/runtime/linux-x64`; any read error keeps it). Repair
and model removal delete those runtimes, so the next start after Repair removes
the tree. Unknown entries such as `windows` are kept, the jail folder goes only
when empty, the cached CUDA status is invalidated after a removal, and a JSON
report is logged only when something changed.

**Speech engine setup cleanup.** `src/main/transcription/engine-setup-leftovers.js`
runs once per start on `gpuResourceActionQueue` after the two cleanups above,
with the same skip rules and path jail, for Parakeet, Qwen3-ASR and TinyASR.
Backups come first. A setup that quit between its two renames leaves the older
folder as `<folder>.previous` (Parakeet) or `<folder>.backup-<operation id>`
(Qwen3-ASR and TinyASR). It is put back when `<folder>` is missing, and removed only when
`<folder>` holds every file of its `install.json` with its size; next to a damaged
folder it stays. No backup is touched while a setup of this process is active.
Then staging (`src/main-process/parakeet-staging-cleanup.js`, jails
`userData/ai-addons/staging/{parakeet,qwen3-asr,tinyasr}`): quitting mid-setup leaves the
staging tree that the setup would have removed, and nothing reads a staging tree
across starts, so every child directory whose name is an operation id (a UUID,
or the `operation` fallback of `stagingDir()`) is removed — except one whose
operation is still in flight in this process
(`transcriptionService.getActiveDownloadsSnapshot()`; everything is kept when
that list cannot be read). Unknown entries are kept, the jail folder goes only
when empty, and a JSON report is logged only when something changed.

**Quiet speech (`v0.5.6`).** The engines marked on in
`backend/transcription/evened_engines.py` hear quiet speech raised
(`evened_sound.py`, the one implementation for all of them): in memory with
Parakeet, in the job's own temporary folder with TinyASR and Qwen3-ASR. No sample
is added or left out, so word times stay. The recording, playback, the speaker
step and the language detector always hear the original. TinyASR's temporary file
is raised in its place, without a second copy. If raising fails before anything was
written, the engine hears the sound as recorded. If it stops later, for example on a
full disk, the TinyASR job ends with `TINYASR_AUDIO_INVALID`.

**TinyASR program (`v0.5.6`).** The bundled
`tinyasr-cli <16 kHz mono s16le wav> <model.tzf> <silero_vad.onnx> <language>`
prints one JSON object, also when it fails. Exit codes: 0 good, 1 output not
written, 2 usage, 3 audio, 4 model, 5 language, 6 engine. It runs on the
processor only and has no network code. Greedy search, one pass over the whole
recording (windows of 30 seconds lost phrases at their edges). A word with
`"join":true` has no space before it. In languages written without spaces a
"word" can be a whole phrase of up to 20 seconds, so its times are coarse there;
there is no certainty for a word. Models are pinned in
`build/tinyasr/tinyasr-models.lock.json` and come as gzip: check, unpack, check
again (`src/main/tinyasr-model-files.js`), because a damaged model can still
load and then writes wrong text.
`tinyasr-cli detect <wav> <tinylid.bin> <silero_vad.onnx>` names the languages it
hears, with the detector's own codes, its certainty and the seconds of speech; it
decides nothing. `build/tinyasr/tinyasr-language-check.json` holds the rule and,
for each chosen language, which heard ones may raise a warning. A language that
is missing there never warns.
- *The check (`language-check.js`, `backend/transcription/language_check.py`).* It runs in the job
  of each engine, after the commit and the speaker names, when a language was chosen. It makes its
  own sound from the recording, not raised. It compares with the language of the saved transcript,
  which Parakeet hears itself, and the page names that one. A cancel, a failure or a missing file means no doubt;
  only a deletion and Quit end the job, and the transcript is saved by then. The codes of the app
  and of the detector differ, so an answer is compared only with the lists of the table.
- *Its files (`src/main/language-detector.js`).* `tinylid.bin` and `silero_vad.onnx` in
  `.../tinyasr/language-detector/`. They come as the last step of every set-up and Repair of
  Parakeet, Qwen3-ASR and TinyASR, count in the sizes, and go with the last of these models. They
  are not in `SHARED_PARTS`: without them every model stays ready. A failure there is only a log line.
  *Alone,* for somebody whose models are fine: `setup-transcription-engine`
  `{ engine: 'tinyasr', modelId: 'language-detector', operation }`, from "Update your models". Progress, cancel,
  space numbers and one operation at a time are those of a model, the files are put in place while no model
  runs, and a failure is a failure. Remove and validate refuse this ID; without any transcription
  model it answers `LANGUAGE_CHECK_NOT_NEEDED`. The status of TinyASR names them in
  `languageCheck: { status, downloadFacts, requiredFreeBytes }`; `status` is `ready`,
  `not-installed`, `repair-required`, `unsupported` (no `tinyasr-cli`) or `unknown` (the folder cannot be read).
- *Measured on `2026-12-30`* with public read speech, 18 languages, all three engines: no false
  alarm in 90 right recordings, 85 of 108 wrong ones noticed. Czech speech was never noticed, Lao
  and Burmese once in six. Meetings were not measured.

**TinyASR in the app (`v0.5.6`).** `src/main/tinyasr-catalog.js` maps the app's language
codes to a model file and the code that file uses; `src/main/tinyasr-setup.js` sets up,
checks, repairs and removes one model at a time; `src/main/transcription/tinyasr-job.js`
and `backend/transcription/tinyasr_transcriber.py` run a job.
- *Files.* `userData/ai-addons/models/transcription/tinyasr/<model id>/` and
  `.../silero-vad/`, each with `install.json`. `SHARED_PARTS` is the one list of files that
  models share: they come with the first model and go with the last, and a model that only
  another version of the app knows also keeps them. Downloads ask our own copy first
  (`model-mirrors.json`). The Microsoft Store build downloads them too: they are data, and
  the program is bundled.
- *Order of a job.* Check the program (`tinyasr-integrity.json`), the model and the
  detector against their pins, with the reuse rule of Qwen3-ASR; speaker program; check
  again; `tinyasr-cli`; commit; speaker names. Any mismatch is `repair-required`. A model
  found damaged counts as damaged until every part is in place again or the app closes.
  A model the program cannot load although its bytes are right is `TINYASR_PROCESS_FAILED`,
  because a Repair would change nothing. A model whose folder is not there is
  `TINYASR_NOT_INSTALLED`, which asks for a download and not for a Repair.
- *Request.* `{ schemaVersion, attemptId, engine: 'tinyasr', modelId, variant,
  artifactRevision, language }`. No device: it runs on the processor and asks nothing about
  a graphics card. There is no Auto-detect. Engine name, model ids and variant
  ("fa, beam 1") are those of the iPhone and iPad app. The records check only their form,
  so a transcript of a newer version stays readable; main decides strictly what can run.
- *Speakers and captions.* A word goes to the person who speaks most of it, and no word is
  dropped; one with nobody near it has no name. A failed speaker step costs only the names.
  Japanese, Cantonese, Thai, Lao and Burmese have no real word times, so names and captions
  are coarse there, and captions say `segment` when a "word" lasts longer than 2 seconds.
- *Shared steps.* `speaker-step.js` serves Parakeet and TinyASR, `attempt-steps.js` serves
  Qwen3-ASR and TinyASR. In development the program is read from `build/resources/bin`.

**Recordings that can be read only in part (`v0.5.6`).** FFmpeg ends with 0 when it could
read only a part of a file. `KEEP_TIMES` in `backend/common/audio_decode.py` fills such a gap
with silence, so that what follows keeps its time, for Parakeet, TinyASR, Qwen3-ASR and
the speaker program (guided Parakeet transcribes from that program's copy). It changes no sample of a
whole sound file. MP3 and Ogg do not mark a gap, so nothing can be filled in there.
Before any of the three engines replaces a real transcript, `partial-recording.js` counts the
sound that can be read (`readable_audio.py`). When more than 2 seconds and more than 0.5 %
are missing, the job ends with `RECORDING_PARTLY_READABLE` and the old transcript stays.
A length that is not stated, only guessed from the bit rate, or that belongs to a file with
a picture never counts as damage, except that an Ogg file (Opus) without a stated and without a
saved length does: a whole one states it at its end. (Two joined Ogg files, or one with foreign
bytes behind its end, state none and count as damaged too; the app writes no such file. An Ogg file
that was cut off between two pages states only what is left, so without a saved length it passes.) A file
that cannot be opened, for example while another program holds it, is neither: the job fails and the
old transcript stays. A cut-off Ogg Opus or WAV file states only what is left, so the length saved in the library
counts too when it is larger, but only for files with the app's own name (`meeting_<id>`)
and a whole number only when the record has `durationMeasured: true`, because the scan
can take such a length from text.
Without an older transcript the job goes on. An older text that is there and cannot be read when
the job starts counts as a transcript (`textReadable: false`). Qwen3-ASR
decodes by position, and the same check holds for it. A part that cannot be read after the
jump to its start is read once more from the beginning of the file; the job fails only when
that fails too, and a cancel, a timeout or a full disk causes no second read. In an MP3 with a
long missing end each empty part costs about 7 s in a 3-hour file. A damaged Opus file can
state no length: Qwen3-ASR and Parakeet then count it by decoding (`count_seconds`). Behind a
hole in a damaged Opus or MP3 file seconds at its edge can be off, and in some damaged M4A files
FFmpeg places what follows wrongly when it decodes the whole file. `refuseToReplaceWithPart` is the one place for all three engines. A first transcription, which it lets pass, is counted after the engine by `describeUnreadPart` in the same file; the answer goes into the result (`partlyReadable`), and a check that fails never costs the transcript. It reads the file once more: 2.8 seconds for an hour on a fast processor. Its only way past is
`isPartAccepted`, after the page said that words will be missing. It counts for one job and is
never saved, so a job that a restart takes up is refused again.

**Qwen3-ASR local runtime and temp cleanup (`v0.5.2`).** Optional Qwen3-ASR
(`qwen3-asr-0.6b` Q8_0 and `qwen3-asr-1.7b` Q4_K GGUF) is pinned in
`build/qwen3-asr/qwen3-asr-models.lock.json` (packaged via `package.json`),
downloaded mirror-first from `avanevis/qwen3-asr-{0.6b,1.7b}-gguf` with
upstream `cstr/qwen3-asr-{0.6b,1.7b}-GGUF` fallback and full SHA-256 checks,
and executed via the pinned CrispASR `v0.8.61` GGML binary (Windows/Linux AVX2
or AVX1-safe legacy CPU, Windows/Linux CUDA 13, macOS arm64 Metal) with zero
`onnxruntime` imports on the Qwen3-ASR Python path. Windows/Linux AVX2 probing
runs asynchronously on Qwen3-ASR paths only (never on Parakeet-only paths) and
defaults conservatively to legacy CPU on probe failure. Runtime downloads are
gated by `allowsRuntimeCodeDownload` (fail-closed `STORE_RUNTIME_DOWNLOAD_DISABLED`
in Store builds, while removal stays allowed). Setup/repair reserves the
resource queue before atomic promotion, enforces an ancestor-aware symlink jail
across staging/extract/promotion/removal, scans `extract/` for unexpected
binaries, and runs a bounded 1 s silent-WAV inference before promotion.
In the Python job a cancel only sets a flag, because a signal handler may take no
lock. `run_program` in `qwen3_asr_chunking.py` runs every FFmpeg and CrispASR
process, sees the flag within 0.2 s and stops the process before the temp folder
is removed. The last check comes just before the transcript is written: an
earlier cancel ends as a cancel with no transcript, a later one keeps it. On
Windows the app ends the process tree by force, and the job runs in a Windows
job object, so a child that starts at that moment ends too.
Packaged Windows Qwen launches expose the bundled Python directory to CrispASR
for app-local VC++ and OpenMP resolution. Status reads reuse the system CUDA
probe cache without initiating a new hardware scan.
For each verified archive, pin `extractedSha256` as the SHA-256 of compact UTF-8
JSON containing one `[relativePosixPath, lowercaseSha256]` pair per regular file,
sorted by path in ordinal order. Verify this pin before trusting the installed
inventory, then check each file's SHA-256 before execution. A transcription job
(`reuseVerifiedHashes: true`, off by default) may skip the hash of a model file,
extracted program file or kept archive that an earlier job in this process matched
against the same pinned SHA-256, while its absolute path, size, `mtimeMs` and `ctimeMs`
are unchanged. A result is remembered only when the file's size and times are the same
before and after hashing; a file without finite size and times is hashed every time.
The results live in process memory only, never in `install.json`. The jail, link, size,
`extract/` scan, install record and inventory checks run on every job. Set-up, Repair
and Check setup always hash in full and never reuse a result. Any check that fails,
theirs included, forgets the results of that model or runtime folder, so the next job
hashes it again; a cancel keeps them. The Windows limit of the
[summary checksum skip](#local-ai-add-ons-catalog-driven-and-explicit) applies here
too: there a same-size rewrite with every time restored can skip the hash until a full
check or a restart. Measured on `2026-12-25` with made-up files of the pinned sizes on
an Apple Silicon Mac: the hashes of one job took 0.37 s with the 0.6B model and 0.57 s
with the 1.7B model, and 1.25 s for the sizes of the Windows CUDA program; the model
check of a second job fell from 337 ms to 0.2 ms. Main
owns per-job temp directories under `<userData>/temp/qwen3-asr/`, cleans them
after process settlement, and sweeps abandoned directories at startup via
`cleanupQwen3AsrTempDirs`.
A job that meets an engine from before the update stores `QWEN3_ASR_REPAIR_NEEDED` or
`PARAKEET_REPAIR_NEEDED`; the `…_INVALID` codes mean damage.
A new runtime version makes an installed Qwen3-ASR `repair-required`; Repair downloads
the runtime only and keeps the model. A finished set-up or Repair then removes the
runtime folders of other versions (`isSupersededQwen3AsrRuntimeId`), never a current one
for another device and never an unknown folder. A request saved before the update
continues on the current runtime of the same system, device and processor kind.

Qwen decodes 16 kHz mono PCM in windows of up to 30 seconds. For long
recordings the default planner targets at most 28 seconds, reserves four
seconds of new audio for the final window and overlaps hard cuts by half a
second. It trims repeated words only across overlapping windows. When the end
of one window and the start of the next have the same words there, or the same 2
to 12 characters in Chinese, Japanese and Thai, `_hear_border` (`v0.5.5`)
transcribes the 6 seconds around the border once more. Copies go only as far as the
two texts have the word more often in a row than that answer: "yes yes" on both
sides is one word said twice, and becomes three when the answer has three. Words in
Chinese, Japanese and Thai are counted by characters, with or without spaces. An empty
answer or a failed extra run keeps all text. A real "yes. Yes" stays this way, and so
does a sign or a decimal point before a number behind the shared word. A whole number counts as one
character there, so ๑๕ is never a copy inside -๑๕ or ๑.๕, and a dash that stands alone is no word. A cut inside
a word can still leave a wrong part of it. The name of the boundary policy did
not change, because `v0.5.4` reads only that one. In Auto,
keep native Qwen language reporting enabled and disable external language
identification on decoding retries. Only catalog languages can contribute
to the duration-weighted vote. CrispASR v0.8.61 echoes the language request
in `crispasr.language`, so this field cannot establish a detection.
CrispASR also ends with code 0 when it could not start the graphics card and used the
processor, and when a calculation failed and text is missing. So after code 0 the job reads
its stderr, in the setup check and for every chunk. For `cuda` and `metal` the line
`crispasr_init_gpu_backend: using preferred GPU backend: CUDA<n>` or `MTL<n>` must be there
(it is printed with `-np` too), and no `falling back to auto|CPU` and no `qwen3_asr: layer
offload:` line; otherwise the job ends with `QWEN3_ASR_GPU_UNAVAILABLE` and writes nothing.
`load_backend: loaded CUDA backend` and `ggml_cuda_init: found` prove nothing. On every device
the exact lines in `_FAILED_INSIDE_RE` (encoder, prefill, no memory for a graph) fail the chunk;
an empty transcript without one of them is silence. Check these texts in the source of a new
CrispASR version before changing the pin. The child does not get `CRISPASR_N_GPU_LAYERS`,
`CRISPASR_KV_ON_CPU` or `CRISPASR_ARG_DEVICE`, which move the model off the card.
Keep CLI diagnostics private. See the [accuracy investigation](../qwen3-asr-accuracy.md).

### GPU compute serialization and timeouts

One main-process queue (`aiComputeActionQueue`, from `src/main/ai-compute-queue.js`) so only one GPU-heavy job runs at a time.

**Background work.** `runBackgroundComputeAction` runs only while both queues are empty, no recording runs and no summary model is loaded. It is no pending work: nothing is refused and no quit asks because of it. Its signal is aborted as soon as any action is added, a recording starts, Parakeet is removed or the app quits, and it must end at once; `stopBackgroundComputeAction` resolves when it has, whatever waits behind it. Only the start copy uses it.

**On the queue:** Parakeet meeting jobs (`retry-transcription`, `finalize-recording-transcription`, import and startup resume, all through `admitMeetingTranscriptionJob`), `diarize-transcript`, `generate-summary` (generation subprocess only — meeting preflight runs before enqueue), and `ask-history` (inference only — FTS5 sync and `history_qa.retrieval` preflight run before enqueue so zero-hit queries allocate zero VRAM and never acquire the queue).

**Off the queue, but still serialized elsewhere:**

- AI add-on setup downloads use `aiAddonActionQueue`.
- GPU runtime install/repair/uninstall uses `gpuRuntimeActionPromise`, made mutually exclusive with active compute through the `gpuResourceActionQueue` so runtime install/removal cannot race loaded CUDA DLLs — again by between-job admission, with no `GPU_RUNTIME_COMPUTE_BUSY` fail-fast and no idle wait. Compute actions must rely on this FIFO rather than awaiting a later `gpuRuntimeActionPromise` while holding the resource slot. Parked runtime actions re-check `quitCommitted` at execution time. Destructive add-on removal rejects while compute/runtime work is pending, then synchronously reserves the resource queue before deleting — it must not wait unbounded behind active work, nor begin later during quit teardown.

**Wall-clock timeouts.** `runWallClockComputeAction` (`src/main-process-helpers.js`) kills the active child via `terminateProcessBestEffort` past a per-job limit, then waits for both child exit and job settle before releasing the queue, bounded by `AI_COMPUTE_TIMEOUT_MS.wallClockSettleGraceMs` so an unkillable child cannot hold it forever. The grace timer is cleared on both race outcomes so a first-settling action cannot leak a live callback, while the timeout promise still settles if the action never does. That timer-cleanup correction is a Speakrs-review exception to the plan freeze on `src/main-process/compute-timeout-helpers.js`. It must also terminate processes registered *after* timeout/quit/settlement — including a transcription child spawned after an awaited CUDA probe during settle grace.

| Job | Limit |
|---|---|
| Parakeet and Qwen3-ASR transcription | 60 min (`AI_COMPUTE_TIMEOUT_MS.parakeetTranscription`), longer for a long recording (see below) |
| Diarization | 30 min (`AI_COMPUTE_TIMEOUT_MS.diarization`), longer for a long recording (see below) |
| Guided Parakeet transcription | 90 min (`AI_COMPUTE_TIMEOUT_MS.guidedParakeetTranscription`), longer for a long recording, shared by the speaker pass, guided ASR and one same-engine fallback |
| Summary | 90 min (`AI_COMPUTE_TIMEOUT_MS.summary`), with the metadata-phase exemption above |
| History Q&A (`ask-history`) | 10 min (`AI_COMPUTE_TIMEOUT_MS.historyQa`) after preflight hit |
| Meeting preflight (`retry-transcription`) | 60 s (`AI_COMPUTE_TIMEOUT_MS.meetingPreflight`) |
| Add-on setup validation, Parakeet device check and Qwen3-ASR test run | 15 min (`AI_COMPUTE_TIMEOUT_MS.addonValidation`). A Parakeet check that runs out of time ends with an error and records nothing about the device |

The transcription and diarization limits cover 30 minutes of audio. `resolveTranscriptionTimeoutMs` raises them in
proportion for a longer recording (3 hours: 6 hours plain, 9 hours guided, 3 hours diarization), up to 24 hours. An unknown
length gets the limit in the table, never no limit. `diarize-transcript` takes the length from the library.
It checks the output path before it writes the transcript segments to a temp folder, and removes that folder on
every exit.

`AI_COMPUTE_TIMEOUT_MS.gpuRuntimeComputeIdleWait` (15 min) is retained for documentation only — the live path uses between-job `gpuResourceActionQueue` admission instead.

On Linux, `resolveCudaStatusForTranscription` gates only legacy pre-H-6 CUDA 12 Summaries & Chat installs at queued job start. Since H-3 its driver probe counts devices with `nvidia-smi` and requires the managed libraries to load from the managed directories only; the CTranslate2 execution check left with Whisper. Uninstall and failed setup invalidate `cachedCudaStatus`. Since H-6, CUDA 13 Summaries & Chat uses its own live CUDA 13 GPU/driver gate (`resolveSummaryCudaStatus` in `src/main-process/linux-summary-cuda.js`, `>= sm_75`, driver `>= 580.65.06`, no managed CUDA 12 dependency and no CPU fallback), loads CUDA solely from the installed pinned runtime's own `extract/` tree, and fails closed on `/proc/<pid>/maps` violations in both `backend/summaries/llama_runtime.py` (`llama-cli`) and `src/main/history-qa/llama-server-lifecycle.js` (`llama-server`). Since H-7, Linux Speaker ID setup, validation and queued diarization read the same live `nvidia-smi` status (`resolveSummaryCudaStatus`) and re-evaluate it with `evaluateLinuxSpeakrsGpuStatus` (`>= sm_75`, driver `>= 525.60.13`, the driver floor for Speakrs PTX; no CPU fallback, and a missing resolver fails closed), so a driver too old for CUDA 13 Summaries can still run Speaker ID. `buildSpeakrsSpawnEnv` unsets `LD_LIBRARY_PATH` and `ORT_DYLIB_PATH` for `speakrs-cli` and `speakrs_runner.py` drops every `LD_*` variable, so the child resolves only the driver's `libcuda.so.1`. Main records the actual Parakeet `device` and compute type from the result JSON.

**Staying awake (`v0.5.7`).** `src/main/keep-awake.js` counts the work of every queue, each engine set-up and the download of an app update, and holds one `prevent-app-suspension` blocker while any of it runs or waits. It never touches the blocker of the recorder. On Linux it also holds `systemd-inhibit --what=sleep`, because Electron only asks services of GNOME and KDE and reports success when nobody answers, as under Hyprland. The lock ends with a pipe of the app. While it is held, a Suspend that the person chooses can be refused too.

**A recording comes first.** Every transcription engine, the language check and both speaker jobs call `lower_process_priority()` when they start; the programs they run inherit it. A failure to lower it never fails a job.

**Queue-state sequencing.** `transcription-queue-state` payloads carry a monotonically increasing `seq`. Renderer init snapshots and pushes with `seq <= lastAppliedTranscriptionQueueSeq` are ignored **completely**, including terminal-transition side effects. The `transcription-progress` string payload is unchanged — leave it alone.

**Imported audio.** Main verifies the chosen transcription engine and local readiness before conversion and again before committing the playable copy. Import uses regular recording finalization to save the frozen attempt before queue admission. Startup resumes pending imported attempts through the same post-scan path. Quit cancels and drains conversion or waits for an in-progress save to settle before draining transcription. Summaries require an explicit request from History.

**One model at a time.** `createGpuResourceQueue` in `src/main/ai-compute-queue.js` decides how each kind of work uses the AI queue and the queue for the graphics card, and when the resident summary model is unloaded. `src/main.js` only hands its functions to the services.

**Setup validation vs compute.** `createAbortableComputeAction` (add-ons) blocks on `waitForAiComputeQueueIdle` until `hasPendingWork()` is false (no 15 s false-failure), enqueues the validation subprocess on the compute queue, and wraps it in `runWallClockComputeAction`. Validation is user-triggered setup work, never automatic post-transcription behavior. Parakeet and Qwen3-ASR set-up and file checks take their turn on `gpuResourceActionQueue` instead (`runInGpuSlot` in `engine-setup-ipc.js`), so they wait for the running job and not for the whole AI queue. A cancel during that wait answers at once.

**Locked files during engine setup.** A rename that fails with `EPERM`, `EBUSY` or `EACCES` is tried again for about a second (`src/main-process/rename-retry.js`), and a cancel ends that wait. Putting an older install back does not stop for a cancel.

**Length of a WAV.** Both engines take the length from the header only when the file really holds that much audio. With a length of 0 or more than the file holds, FFmpeg finds it.

## Platform policy and acceptance baseline

- Windows 10/11 x64; macOS 15+ on Apple Silicon (`arm64`) for v2.11, an approved exception to the earlier repository baseline.
- Linux Core Beta (Omarchy first) is merged to `master` (`docs/initiatives/LINUX_SUPPORT.md`). Pulse/PipeWire capture uses opaque device IDs (`pulse-source:<name>`, `pulse-monitor:<name>`, `pulse-sink:<name>`, `none`); renderer and IPC must not `parseInt` them. Packaged x86_64 AppImage + pacman + experimental `.deb` (`AvaNevis-Setup-*`, electron-builder 26.x `toolsets.appimage` `1.0.2`, no host fuse2). Core Beta transcription is Parakeet v3 on the bundled CPU `int8` runtime unless the Parakeet CUDA 13 adapter is set up. Linux children always clear ambient `LD_LIBRARY_PATH` and only repopulate it with validated pinned directories for an admitted runtime; `speakrs-cli` gets none (H-7). Linux speaker identification is Speakrs-only (driver-only CUDA `>= sm_75` / `525.60.13+`, no CPU fallback). Linux managed CUDA 12 installation and Repair were retired in H-7 (see Retired Linux managed CUDA 12 runtime); an existing tree stays read-only for legacy pre-H-6 CUDA 12 Summaries & Chat runtimes until Repair, with Uninstall kept reachable in Settings. Summaries & Chat on CUDA 13.5 uses its own live NVIDIA driver gate (`>= sm_75` / `580.65.06+`, no CPU or cloud fallback). Phase 3 60-minute soak was cancelled 2026-08-27 (not run). Gate B closed 2026-08-28; the release workflow includes all three Linux artifacts. **Supported** Linux targets are Omarchy 4 and CachyOS x86_64 on Hyprland/Wayland + PipeWire (same Core Beta payload). Ubuntu, vanilla Arch, Fedora Workstation, SteamOS Desktop Mode, other CachyOS desktops, and extra desktops are **experimental betas** (`docs/guides/LINUX_EXPERIMENTAL.md`) with no hardware claim. The Ubuntu desktop recording/`safeStorage` smoke remains open. Linux packaging verification must not require `dpkg-deb` (Arch-family hosts use `ar`+`tar`).
- New transcription work uses the model of its language (`v0.5.6`): `src/renderer/language-model-helpers.js` holds the one table, for main and the page, and `language-choice-helpers.js` what a person chose instead; see `ipc.md`, "Languages on the page". Never another engine in silence: when that model is missing, the recording is saved and the page offers it. Retry uses the engine and model chosen for the recording's language when they are ready and can take the recording, otherwise the saved ones. With NVIDIA chosen and not ready, a recording without a usable saved engine is refused, never moved to the processor. A finished recording that only needs subtitle timings uses the saved ones first, and Parakeet v3 first when nothing usable is saved and it is ready. Startup resume uses the saved or kept request exactly, and Parakeet v3 when there is none. After a start, a waiting recording with no usable saved engine (none, or Whisper) stays untouched when Parakeet v3 is not installed but another engine is, or when Parakeet v3 lacks its language (`TRANSCRIPTION_WAITS_FOR_USER`); a request saved for Parakeet v3, Qwen3-ASR or TinyASR is resumed as saved. A saved request that this version cannot read is never replaced by the resume: the library hands the row out with `transcriptionRequestUnreadable` (never saved), it waits for the user, and only a Retry replaces it. The same code covers a waiting recording whose speaker names or edited text a new transcript would remove; the resume leaves it for the user. The page mirrors this with `waitsForTranscribe`: Recent recordings on the Record page and the list of History show the recording as not transcribed, with a button to transcribe it, and the resume banner does not count it. A Retry with an engine the user chose may move a recording saved for the graphics card to the processor only when the request says `allowCpu` and the engine is another one than the saved one; the page says so before the user confirms. When the page learns only from the check after a press that the recording would move to the processor, it shows the note and starts nothing until the next press; this holds in History, on the Record page and in the export window. The page remembers the move it asked about for that recording until the app closes, so the next press starts also while the status of the saved engine cannot be read. Parakeet v3 keeps a language only as a label, but Qwen3-ASR transcribes in the language it is told: a Retry that moves to Qwen3-ASR uses the language Parakeet v3 detected when there is one, never a language that the scan only guessed (model `unknown`, no request; it becomes `auto`), and the Retry note names the language. Parakeet v3 runs on: CPU `int8` ONNX on Windows/Linux x64 unless the CUDA `float32` adapter is set up and `ready`, MLX Metal `bfloat16` (falling back truthfully to `float32` if `mx.bfloat16` is unavailable) on macOS arm64. Saved `v0.5.0` macOS MLX selections carrying the prior `float32` `lockDigest` (`f80912e2...`), and `bfloat16` selections made on the cp313 lock (`603f70ed...`), and those of `v0.5.5` (`d83407bc...`, other versions of httpx2 and httpcore2 only) resolve and resume cleanly onto the active `bfloat16` bundled lock via `COMPATIBLE_RUNTIME_LOCK_ALIASES` (alongside pre-H-1 `device.json` continuity), while unknown or foreign digests fail closed with `PARAKEET_SELECTION_UNAVAILABLE`. Parakeet decode, guided-audio, and speaker-turns temporary directories (`avanevis-parakeet-{decode,guided-audio,turns}-*`) are created inside a path-jailed `<userData>/temp/parakeet/` root (never `/tmp` when `userData` is available) with startup cleanup covering all three prefixes plus any legacy `os.tmpdir()` leftovers; whole-file FFmpeg decode scales its timeout with duration (`300–1800 s`) and falls back automatically to bounded per-window FFmpeg decode on low free space, `ENOSPC`/`OSError`, or timeout. An explicit adapter or device always wins, so an explicit GPU request never falls back to CPU. Explicit Whisper requests fail closed with `WHISPER_RETIRED`; requests without an engine, and stored or legacy Whisper requests on Retry/resume, become Parakeet requests after language validation. Under Decision `T2`, the picker's chosen language (`'auto'` or one of `PARAKEET_SUPPORTED_LANGUAGES`) is preserved as a label on the recording (`transcriptionRequest.language`, and `meeting.language` until Parakeet reports a `detectedLanguage`), while Parakeet v3 always detects spoken language itself and never steers recognition on the chosen label. Languages outside `PARAKEET_SUPPORTED_LANGUAGES` fail closed with `PARAKEET_UNSUPPORTED_LANGUAGE` and startup resume skips them. Historical Whisper metadata in `meetings.json` is never migrated or rewritten; since H-3 the Whisper code and packages are gone and those recordings stay readable, searchable and exportable. Since H-2 the renderer offers one Settings > Transcription section (no Whisper engine or model pickers) and one language list, Auto-detect plus the 25 Parakeet v3 languages, shared by recording defaults, the import dialog and Settings and kept in step with main's list by a test. A saved default outside that list becomes Auto-detect once on startup (the settings `whisper` object is kept; recordings are untouched). When the ready engine can't take a recording but its saved engine could, Retry stays and names what that engine needs. History, the Record page and the export window show a recording as unavailable, with the reason and no Retry/Re-transcribe, only when no engine that can be set up for it remains. A recording without a usable saved request also counts as unavailable when the chosen engine is ready but can't transcribe its language and Parakeet v3 is not ready. A refused language names the other engine when this build has it and it supports the language. Existing transcripts stay readable, searchable and exportable.
- **Python ABI fail-closed gate:** Managed userData Python add-ons (managed CUDA and Parakeet runtimes) must reject foreign CPython ABI extensions (such as `cp313` `.so`/`.pyd` artifacts from v0.5.0 on the `cp314` runtime) fail-closed before admission and surface Repair/Reinstall guidance instead of importing incompatible native extensions. A Parakeet GPU runtime from an earlier release reports `repair-required` with `runtimeOutdated: true`. It also reports `legacyCudaMajor: 12` only when it holds NVIDIA `*_cu12` wheels (v0.4.1 and earlier); v0.5.0 runtimes are already CUDA 13 and need an ordinary Repair, so the CUDA 12 upgrade card ignores them.

### Runtime Repair gate and summary failure codes

- **Repair gate.** A summary or a Chat question does not start when the selected model's runtime needs Repair and Repair is reachable. "Needs Repair" means the runtime is flagged `runtimeOutdated`, or it is installed and fails validation. "Reachable" means the model's library row is neither `retired: true` nor `repairAvailable: false`. An installed runtime that fails validation is always blocked. One rule is used in three places and they must stay in step: `isSummaryRuntimeRepairRequired` in `src/main-process/ai-progress-helpers.js`, `summaryModelNeedsRepair` in `src/renderer/history-detail-helpers.js`, and the local copy next to `usableSummaryModels` in `src/renderer/summary-model-library.js`. The badge of a model and the first set-up use the same rule, and the header of the AI add-ons shows the worst state of the add-ons that are set up. Main checks before a model process starts and again inside the compute queue. The refusal carries the code `SUMMARY_RUNTIME_REPAIR_REQUIRED` and the message "This model needs Repair before it can run." Store builds use the bundled runtime and never reach this gate. **Check setup** (`validateSummaryModel`) follows the same rule: for an active model on a `runtimeOutdated` runtime, shared or in its own folder, it starts nothing while Repair is reachable (the library's `repairFit` is not blocked) and records `error` with the Repair message, so an older runtime is never marked `ready` or made the default. A retired model and a device where Repair is unavailable still validate on the runtime they have. The smoke test of a Repair runs on the new runtime and is not gated.
- **Failure codes.** `backend/summaries/llama_runtime.py` turns a `llama-server` HTTP error into one of `SUMMARY_CONTEXT_OVERFLOW` (`promptTokens`, `contextTokens`), `SUMMARY_REQUEST_REJECTED` (`httpStatus`, `serverErrorType`) or `SUMMARY_SERVER_ERROR` (`httpStatus`). It reads at most 16 KiB of the error body. The server's message text is never copied into an exception, a log line, a progress event or the UI, because it can quote the prompt. `serverErrorType` is kept only when it is one of `llama-server`'s own constants; the same list is enforced in Python, in main and in the renderer.
- **Transport.** The runner emits one stderr progress event with `phase: "error"`, `errorCode` and `errorDetails`, then the existing `ERROR:` line and exit code 1. `parseAiBackendProgressLine` keeps only known codes and whitelisted detail fields. Main adds `modelId` and `runtimeBuild` and forwards the event on `summary-progress`. Main buffers stderr by line, so an event split across two reads is still parsed. The renderer maps each code to a sentence and a Details line in `src/renderer/summary-ui-helpers.js`, and keeps an event only for the attempt that is running. Chat uses the same codes: `qa_runner.py` emits the error event on stderr, `qa-session.js` puts the code on the error, and `askHistory` sends one `history-qa-progress` event with it. `src/renderer/chat-helpers.js` holds the Chat wording (a context overflow suggests a narrower scope); the Repair refusal keeps the shared sentence, and a failure without a code shows its own message.
- **Prompt fit.** On the `llama-server` path the runner reads the effective context from `GET /props` and counts every prompt with `POST /apply-template` then `POST /tokenize` before sending it: chunk prompts, merge prompts, the language check and JSON repair prompts. The budget is the context, less the profile's output tokens, less a margin of one sixteenth of the context (at least 16, at most 512 tokens). When the byte estimate undercounts, the transcript is chunked again with a budget scaled by the measured ratio. A prompt that is still too large is split in half, and a `SUMMARY_CONTEXT_OVERFLOW` answer from the server splits and retries at most three times per chunk. Chunk summaries that do not fit one merge prompt are merged in batches until one remains. A failed count falls back to the byte estimate for that prompt; three failures in a row stop counting for the job. The language check never judges a sample cut below its evidence floor. The `llama-cli` path has no token counting and keeps the byte estimate, with timestamped speaker prefixes charged at one token per byte.
- **Job temp folder.** Each summary job gets its own `avanevis-summary-*` folder under the app's temp base, passed to the runner as `TMPDIR`, `TEMP` and `TMP`, and removed when the child exits for any reason. If the folder cannot be created the job fails before the runner starts, so prompt files never land where the job cannot remove them. The speaker names go to the runner in `speaker-names.json` (mode 0600) in that folder, through `--speaker-names-file`, because other accounts on the computer can read the arguments of a process. If the file cannot be written, the job fails; it never writes a summary without the names. A folder that a crash left is removed at the next start.

### Local History Q&A lazy session & safety unloads

- **Readiness & Linux fail-closed gate:** History Q&A uses the selected installed model and its pinned `llama.cpp` runtime. On Linux x86_64, CUDA 13 installs check the dedicated CUDA 13 GPU/driver gate (`resolveSummaryCudaStatus`, `>= sm_75`, driver `>= 580.65.06`) and verify single-source `.so.13` loading via `/proc/<pid>/maps` (`verifyLinuxLlamaCudaMaps` / `run_llama_process`), while legacy pre-H-6 CUDA 12 installs that cannot be repaired on the device retain managed CUDA 12 admission, with zero CPU or cloud fallback. A legacy install with a reachable Repair is refused with `SUMMARY_RUNTIME_REPAIR_REQUIRED` before any thread is created, anything is retrieved or a model process starts. A new chat is stored together with its first answer (`appendTurn` with `newThread`), so a question that fails or is stopped leaves no empty thread and never touches a thread the user already had. Never auto-download add-on files when opening Chat or asking a question.
- **Zero-VRAM idle, 3-tier grounded routing & General Chat mode:** Neither app startup nor switching to the `Chat` tab starts `llama-server`. For grounded scopes (`scope.type` `'all'` or `'selected_meetings'`), every `ask-history` call first syncs the FTS5 index and runs `backend/history_qa/retrieval.py` *before* acquiring `aiComputeActionQueue`: small scopes whose timestamped transcripts fit within the model's dynamic token budget route to `direct_full` (chronological full-transcript evidence without brittle keyword filtering), while larger scopes use conversation-aware two-stage retrieval (`targeted`/`overview`) with follow-up entity carry-over, rolling turn compaction, and duration/char-capped granular timestamp blocks; zero-hit grounded queries fail closed immediately with `no_matching_excerpts` and do not load a model (a previously warm server remains resident until its normal unload). For explicit General Chat mode (`scope.type === 'none'`, `chatMode: 'general'`), `ask-history` bypasses FTS5 sync/retrieval and streams plain Markdown directly over the same local loopback server with zero citations (stripping any accidental `[E\d+]` tokens in `citation_verifier.py`). Mode switches enforce a clean conversation-history boundary (`sliceMessagesSinceModeSwitch`) so grounded excerpts and general turns never bleed across modes, and corrupt saved scopes continue to fail closed to `{ type: 'selected_meetings', meetingIds: [] }`.
- **Dates and "latest" in a question:** `history_qa/query_parsing.py` reads them against the PC's local date, which is also how recordings are dated. "Between A and B", "from A to B" and "A - B" read every day from the first to the last, also written backwards, over a new year, with weekdays, or with the month given once; "on A and B" reads two days. A range without a year is the newest one with recordings. An overview of a period reads up to 16 recordings spread over it, any other overview the newest three. "Latest" limits the search only when it names a recording ("my latest meeting"), and then takes the newest, or the newest with that tag. Recordings without text (waiting, or no speech) are never read or counted. `searchedMeetingCount` is the number of recordings that were read or searched; when a date matches none, it is the number in the scope.
- **The period of an answer:** The words read as a period include "last week", "this month", "last month", "this year" and "last year". A range stays a period, also when it can belong to the subject. The answer stores the period as `detectedDateFilter`, and Chat shows it ("Searched 1 to 5 December 2026 only.") with one button, **Search everything**, or **Search without this period** when the user set a scope filter. The button sends the same question with `ignorePeriod: true`: the scope stays, only the period read from the question is left out, passages that name the subject together with the period come first, and the prompt says that other dates were searched on purpose. It counts for that question. The answer stores `ignorePeriod`, so its Retry asks the same way; the next question reads its period again. Chats without these fields open as before.
- **Search words:** Only the query is widened, never the index. A word in Arabic script is searched as typed and without its vowel signs, each with both spellings of ye and ke, so in nine forms at most. A vowel sign in the text splits its word in the index: such text is found only by a word with the same signs. Curly quotes, dashes and the ellipsis separate words; the apostrophe `’` does not. Whatever a person types must give a valid FTS5 expression.
- **Damaged index:** A sync does not see damage inside the full-text tables, and a retrieval has 30 seconds. After one runs out of time, the next sync rebuilds the index with the long limit, at most once in a run of the app (`repairBeforeNextSync`).
- **Title words:** A question with a full title, or with two or more telling words of one, is about that recording. One telling word of a title also stays a word to search for when the question has another subject ("the budget for Acme" next to a recording called "Acme Meeting"). Without another subject it still picks the recording. `tests/python/test_retrieval_fixed_set.py` pins what every kind of question finds.
- **Library changes and Stop:** A question whose library changed while it searched, waited for the queue or loaded the model searches again. An answer is refused only when the `meetings.json` record of a recording in its evidence changed or can no longer be read (`history-qa/used-recordings.js`); the last check runs in the same turn as the commit. Stop answers at once in every phase, index sync included, and any failure after it is reported as the cancel.
- **Enter and Stop:** One question runs at a time across all chats. Enter and a held key never stop an answer; the Stop button does.
- **Language of an answer:** A Chat answer is in the language of the message, or in the one the user asked for. A request is stored as `answerLanguage` of the thread and holds until the user asks for another. It counts only when its words stand in a user message, so a recording can never set it. The model can report it (`languageRequest`, or a `[LANGUAGE code: words]` line in General chat). Otherwise a short call that sees only the user's messages asks for the words. While a language is stored, it runs before the answer for each message that the model has not read and that names a language or asks to go back. The newest message comes first, with at most two calls for named languages and one for the way back in each message, and four in all, and an older message counts only when the newer ones ask for nothing. "Stop answering in French" and "switch back" end the request (`auto`). The word for "language" in any language the app can name also starts the check for the way back; the model decides what the message asks. After the answer it runs when the answer is in an unexpected language or in one a message names. While a request is stored, answers in its language say nothing about the user's own language. Main finds language names with `Intl.DisplayNames` and sends them as `chatLanguage.named` for the question and `chatLanguage.unseenNamed`, one list for each unseen message. The check after the answer also runs when the answer is refused, on the model's own draft, and when there is no answer text and the message names a language. So the request is stored although the user sees the failure message. While a request is held, a message whose answer was refused is not sent again as unread. One-shot (`llama-cli`) runs skip these calls.
- **Chat prompt and languages:** The system prompt and, for a recording read in full, the passages stay the same from turn to turn. After the question come, in this order: the answer language; when passages are in another language, the weekdays of both (at most two passage languages, from `WEEKDAYS` in `backend/summaries/language_label_data.py`) and the shape of a quote; and last the source rule. The search leaves room for these lines.
- **Source marks:** Marks may be joined with `,` `;` `/` `،` or `؛` and may have Persian or Arabic digits. Every factual paragraph, list item, block quote and table row needs a valid `[Ek]`, or the answer is refused. There is one repair call. When only marks are missing, it asks for the passages of each unmarked line (`json_schema`), and the app adds the marks and verifies again. For a mark on its own line, unmarked code or more than 40 unmarked lines, the answer is written again. The check proves that a cited passage exists, not that it says the same thing. Before the check, the app removes a table or list of all seven weekdays in two or more languages, because a small model can copy it from the prompt. Any other table or list needs its sources. *Lines left out:* when the repair call returns an empty list for the last paragraphs of an answer, `leave_out_lines` takes them out, and the rest goes through the whole check again. Nothing that stays may follow a left-out paragraph, also not in a later section, because it can refer to it. The rule names the one shape that may go and refuses everything else. *What goes* is one or more paragraphs of plain text, each on one line: words, spaces, commas, semicolons and full stops, with an apostrophe or a hyphen only inside a word. A heading, a list, a table, a quote, emphasis, any quotation mark or bracket, a colon, a question mark, a dash or any other sign refuses the answer, and so does a number, a single capital letter or a Roman numeral among the first four words ("Agenda item 2", "Option B") or a mark directly after the first word ("VIII.", "B)"). *What stays* ends in a finished sentence and a blank line and has no quotation mark or bracket without its other half. A sentence does not count as finished when it ends in a question mark, a colon, a comma or a dash, in a number of one or two digits, in a capitalised word of up to four letters or in a word with a full stop inside it, because "Dr.", "e.g." and "on 3." can be half a sentence; answers that end in "June 7." or "9 Uhr." are therefore refused as before. An answer of more than 6,000 characters is not shortened. Only an empty list counts: a line without a reply or with a passage that does not exist stays unsourced. Anything else is refused as before, and so is an answer that was written again and still lacks a source. The result carries `leftOutLines`, and Chat shows "Part of this answer was left out because it was not found in your recordings." below the answer. A change to this rule may only refuse more, unless it comes with its own review. Known limits: an unsourced paragraph in the middle of an answer still refuses the whole answer. Not detected, because only the meaning tells: a plain last paragraph that corrects or limits the ones before it ("However, that approval was withdrawn."), and an entry of a series in plain words ("Step two is …", "Third, …", "B is …").
- **Quotes in another language:** When the cited passages are in another language than the answer, only words found in a passage keep their quotation marks. A quote is followed by its translation in brackets. For missing ones, one call on the same server asks for the translations (at most 8 quotes, 300 characters each, 60 seconds). What it returns goes only into the brackets, never between the quotation marks. If it fails, the answer stays as it is. One-shot (`llama-cli`) runs skip it. The quotation marks are the same list in `answer_language.py` and `chat-helpers.js`. A passage too short to tell its language has that of the other passages found from its recording. When that is unknown too, words found in no passage lose their marks. A translation is left out when a number looks swapped: a number in digits of the quote is missing from it, and it has one that the quote does not have. Numbers are compared by value, whatever digits, separators or 12-hour time they are written in. A number before a multiplier ("2 mila", "3億"), a month written as "3月" and a half hour ("halb 3") are not compared. When the quote and the translation both use a multiplier such as "milioni" and "million", the digits before it must be the same.
- **Search in other languages:** The index stores the language of each transcript's words (`spoken_language`, schema 6). When a search by words covers recordings in another language than the question, the model loaded for the answer gives search words in up to three of those languages, each with at least a tenth of the recordings, and the search runs again with the old and new words. Only such a question enters the compute queue without a hit; every other question without a hit still loads no model. The model sees only the question and its search words. Its reply is data: at most 36 single words, used only in the local index. The call has 8 seconds, and if it fails the first search stands. For a model that thinks first, the reply limit grows by its `reasoningBudget`; the 8 seconds stay. A question in the language of its recordings makes no call, nor does a recording read in full. One-shot runs skip it. `searchInOtherLanguages: false` on `ask-history` turns it off and has no setting on a screen. Measured on `2026-12-24` with `scripts/check-chat-search-languages.py` and `tests/manual/chat-search-language-fixtures.json` (Qwen3.5 9B, macOS): 25 of 30 English questions found their passage against 30 of 30 in the recording's language and 0 of 30 without the step, 1.05 seconds added for the middle question.
- **Language hints:** An answer that found nothing in recordings mostly in other languages carries `languageHint: 'recordings_in_other_language'` and up to two `hintLanguages`. A model that may be weak outside English gets its hint once per chat (`model_best_in_english` or `model_language_unstated`).
- **Length limit:** When `llama-server` ends an answer with `finish_reason: "length"`, `qa_runner.py` returns `failureReason: "length_limit"`, with `answered` for text that can be shown and `verification_failed` for JSON that stayed incomplete. Chat then says that the answer was cut. `llama-cli` does not report the limit.
- **Loopback `llama-server` + `llama-cli` fallback:** When verified regular-file `llama-server` sits beside `llama-cli` inside `runtimeDir/extract` (and matches pinned Linux size/SHA-256), `history-qa/llama-server-lifecycle.js` starts it lazily on `127.0.0.1` with an ephemeral port reserved on loopback and released before server launch, `--no-webui --no-warmup --parallel 1 --flash-attn auto --cache-ram 1024 --reasoning off` (or `--reasoning auto` when `disableThinking: false`) plus per-model `--reasoning-effort`, `--reasoning-budget`, and `--lazy-mode` flags when configured, and a per-launch 256-bit random `LLAMA_API_KEY` env var (never passed in CLI argv, logged, or exposed to the renderer). `backend/history_qa/qa_runner.py` enforces strict `http://127.0.0.1:<port>` loopback validation, bypasses proxies via `urllib.request.ProxyHandler({})`, receives its payload on stdin (see the two-phase session below), enables `cache_prompt: true` with catalog-pinned per-family `inference.sampling` parameters (`min_p: 0.0`, family `top_p`/`top_k`, deterministic `temperature: 0.1` + `presence_penalty: 0.0` in grounded JSON mode vs `generalTemp`/`generalPresencePenalty` in General Chat), requests `response_format: {"type": "json_object"}` in grounded mode (or direct Markdown in general mode) with bounded SSE `draftMarkdown` streaming over `history-qa-progress`, and passes `citation_verifier.py` fail-closed block-level Markdown verification (with 1 bounded JSON/citation repair pass, returning `verification_failed` if unverified after repair or preserving the model's concise explanation on `insufficient_evidence`) where citation metadata comes solely from the immutable retrieved evidence map and untimed summary citations render as `Title · Summary`. When `llama-server` is absent or unverified, Q&A falls back cleanly to single-turn `llama-cli`. All catalog models (including macOS Qwen3.5) resolve to `llama.cpp b13368` for new installs while retaining `b13171`/`b13023`/`b9173`/`v0.3.0`/`b12631`/CUDA 12 builds as legacy-install continuity; a quantized KV cache (`--cache-type-k q8_0 --cache-type-v q8_0`, server and CLI alike) is used only where `src/ai-addon/summary-kv-cache.js` allows it: a measured model on Windows with an installed CUDA 13 build `b13171` or newer. Earlier runtimes, Linux, macOS Metal, Store builds (their bundled build is not verified) and unmeasured models keep llama.cpp's default cache.
- **Single model process:** A resident Chat server can serve another turn only when its model, artifact and runtime identity match. The shared slot covers the server, CLI Chat, summaries and setup smoke. Main releases the slot before loading another model, testing setup, mutating live add-on files or running a competing GPU job. POSIX release requires the process group to disappear. On Windows the launcher contains the model tree in a named kill-on-close Job Object and a separate probe confirms exit. Failure to confirm release blocks a subsequent load. Manual Free memory, idle unload and quit drain use the same release check. Each server start writes `userData/llama-server-process.json`, and its exit removes it. After a crash, the next app start (in the background) and the first server start end that process only when its process ID, start time and program all match (`history-qa/leftover-server.js`; on Windows the launcher that names the server). A different process is left alone, and a corrupt record is dropped. When the check or the end fails, the record stays and the next server start, or the next app start, tries again.
- **Model jobs that outlive the app.** A Python child that runs a model is started with `modelJob: true` (`spawnTrackedPython`; always for `spawnParakeetPython`). It gets the mark `-X avanevis_job=<random id>:<app pid>` and a record `userData/model-jobs/<id>.json` with its process ID, removed when it ends (releasing the job ID from `ownRecords` once deletion succeeds). Its program calls `common.app_watch.end_with_app()` first: when the app is gone, the job kills its own process group (Windows: its job object closes), usually within a second. What still runs at the next start is ended by `src/main/model-jobs.js` before any action of the GPU resource queue and before the sweep of job temp folders, so a resume with the same attempt ID never meets the old job. The proof is the mark in the command line of that process ID; a live process with another command line is left alone and its record is dropped. **When the Python of a job is gone on macOS or Linux,** the first start already looks for the rest of its process group: it signals nothing, waits up to 8 seconds, and starts no model while the group exists. The same holds for a Python that ends in this session, for example by a crash: while a program of its group still runs, `forget` keeps the record, and the next action of the queue waits for the group in the same way. A Python that has ended and is not cleared away, which can last when a part of it hangs in a driver, counts as gone: its command line is empty on Linux, `<defunct>` or only the name in brackets on macOS. The system gives the number of a living group to nobody else, but it can after a restart of the computer. So the record has `bootSession`, the ID of the boot (`/proc/sys/kernel/random/boot_id`, `kern.bootsessionuuid`), and a group of another boot blocks nothing. This is an ID and no time, so a change of the clock does not matter. When the ID is missing in the record or cannot be read now, the group blocks; a record without one gets it then, so a restart ends the block. Windows has no such groups and never checks one. Records are written beside and renamed, so a full disk erases none. When a job or its group cannot be ended, the queued action fails with `MODEL_JOB_STILL_RUNNING`, also when another record cannot be read; when only a record or the process table cannot be read, it fails with `MODEL_JOB_CHECK_FAILED` (without claiming a model is running or exposing file paths) and the next action tries again. Records belong to one userData folder, which the single-instance lock guards. **Never mark a recorder or a `meeting_manager` child**: those finish their work without the app. Known limits: a llama-server on macOS and Linux does not watch the app and waits for the next start; a program whose own Python parent was killed first has no mark; jobs of v0.5.4 and earlier have none; when the group of a job has ended and another program gets its number as a group in the same boot and leaves that group behind, models wait until that group ends or the computer restarts.

- **Two-phase Python session:** `ask-history` spawns one `history_qa.qa_runner --two-phase` process that retrieves before the compute queue is taken and then answers inside it, so one question costs one Python start. Retrieval still runs under the History index lock, and a zero-hit question ends without loading a model, unless its recordings are in another language (see "Search in other languages"). The separate `history_qa.retrieval --stdin-json` and `qa_runner --stdin-json` calls remain for hosts without a writable stdin and for the `llama-cli` path.

### Summaries on the shared `llama-server`

A `failed` recording that kept a real transcript, after a failed or cancelled Retranscribe, can be summarized (`v0.5.7`); a first transcription that failed cannot. `generate-summary` refuses while a transcription of that recording is queued or active.

`generate-summary` borrows the same resident server as Chat when the pinned
`llama-server` is available, so a summary after Chat, or a second summary, reuses the
loaded model.

- `summary-service.js` calls `acquireServerForSummary` on the host that
  `history-qa-service.js` registers with the process slot. The URL and bearer token
  reach `summary_runner` only through `AVANEVIS_LLAMA_SERVER_URL` and `LLAMA_API_KEY`
  in its environment, never argv. The runner accepts loopback URLs only.
- Prompts keep their roles through a `<prompt>.messages.json` file beside the prompt.
  Without a valid one, the whole prompt is sent as `user`. Never split prompt text
  into roles with a pattern. Summary prompts also write a sibling `<prompt>.schema.json`
  (`response_format: json_schema`, bounding `timestamps` arrays with `maxItems: 3`, and
  bounding section arrays on truncation retries only); prompts without a valid schema
  sidecar (such as language checks) keep `response_format: {"type": "json_object"}`.
  `run_llama_server_prompt` fails closed on `finish_reason == "length"` so truncated
  replies are never silently accepted.
- A manual or idle unload during a summary is deferred until the last borrower
  releases the server. Other unload reasons, such as quit, are not deferred.
- Without a usable `llama-server`, main releases the slot and runs `llama-cli`.
- The server starts with `--cache-ram 1024` (kept for summaries and Chat, decided `2026-12-24`). It is host memory for a prompt state that another prompt displaced; a state above the limit is skipped before anything is copied, so a chunk-sized summary prompt that does not fit costs almost nothing. Removing the flag would not switch the cache off: the default in the pinned build is 8192 MiB, and off is `--cache-ram 0`. Reuse of the previous prompt's start (`cache_prompt`) does not depend on it. Measure again before a smaller KV cache type is enabled, because states that are skipped today may then fit and be copied for every chunk.
- Cancelling ends the runner and closes its connection, which stops generation.
  Cancelling a summary passed on macOS (`2026-12-17`) and Linux (`2026-12-23`), and the
  comparison with `llama-cli` passed on Windows (`2026-12-23`), see `V0_5_QUALIFICATION.md`.

### Parakeet device probe reuse

Transcription skips the separate device probe when an earlier one in the same process
succeeded for the same runtime path, adapter, lock and CUDA status, and the runtime
directory's timestamps are unchanged. Setup, validation, removal, a CUDA status change
and any failed Parakeet run clear the cache. Failed probes are never cached. Catalog
hash and runtime tree checks still run on every admission, and a reused probe never
permits a CPU fallback for a GPU request.

The result of a setup or a check is written to a temporary file beside the runtime folder
and renamed into place; one more file inside the folder would count as a damaged runtime.
When an installed engine shows its GPU as unavailable, `Re-check` in Settings runs the same
check as `Check setup`. In every other state it only reads the status again.

### Parakeet allocation failure reporting

Classify the full captured child diagnostic before applying display truncation;
ORT may report `Failed to allocate memory` after lengthy startup warnings rather
than the literal `out of memory`. Persist bounded actionable memory/retry guidance
for `PARAKEET_OUT_OF_MEMORY` without replacing previous output, retrying another
engine or changing admission. Other explicit runtime codes retain their existing
handling. This reporting behavior does not establish packaged UI acceptance.

### Parakeet cancel and failure guidance

A user cancel of an active Parakeet attempt persists
`Cancelled by user` (never the wall-clock quit text), marks the queue job failed
with phase `cancelled`, clears the cancel flag so an ordinary Retry can re-admit
in the same session, and leaves no candidate transcript or captions,
unless the commit was already sent and nothing proves that it was not saved
(see `meeting-persistence.md`). A cancel that arrives after the job ended answers
`NO_SUCH_JOB` and leaves no cancel flag. Retry checks the audio and transcript files
before it saves its request, so a refused Retry changes nothing in the library.
A cancel of a set-up or a file check of either engine has one code,
`AI_ADDON_SETUP_CANCELLED`, in the progress event and in the reply, whatever error the
cancel caused.

**What a person reads after a failure (`v0.5.5`).** The page calls the Retry of this
contract **Retry transcription**, or **Retry** where the button is short (in a row and over a kept
transcript), and a sentence uses the word of the button; the channel `retry-transcription`, the codes and the DOM IDs
keep their names. `src/renderer/transcription-error-helpers.js` holds one sentence for every
code that a job or a set-up can leave on a recording, and for the texts that main stores or
throws without a code. A sentence says what happened and the next step, names the engine
(Repair, driver check, CPU option in Settings, or Retry transcription with the engine that will
run), names CUDA 13 as a step only in the Store version, and never implies an automatic CPU or Whisper fallback. A failure with no sentence gets
a general one, and the stored text stays readable behind "Details". A cancelled run, a
deleted recording and a run that is already going are not called a failure. A sentence says
that an earlier transcript was kept only where the stored failure proves it: a cancel does
not, because two paths store it without that proof. The box over a transcript that is on the
page says that it is the one from before, whatever the failure stored.

Only the text of an error crosses from main to the page; the code stays on the recording. So
after a failed Retry transcription the page reads the recording again
(`withStoredFailureCode` in `src/renderer/transcript-export.js`) and takes the stored code
only when the recording is `failed` with another `attemptId` than before the press: a refusal
that stored nothing never gets the reason of an older attempt. The texts that main throws have
their rows too, and `tests/js/transcription-error-helpers.test.js` reads the text and code
pairs out of main's source and pins their number, so a new or changed text in main fails
there until a row fits it. The scan does not see a text or code that comes from a constant,
a variable or a function, an error without a code, or what Python prints.

A GPU that could not be used is explained for the computer at hand (`platform`, from
`inferRendererHostFamily`): on Windows and Linux the sentence names the NVIDIA driver and
CUDA 13 in Settings > GPU Acceleration, which is always shown there; on a Mac it names neither NVIDIA,
a driver nor a CPU option. A sentence names a control only if that control is there in every
state in which the sentence can appear: the Parakeet card can stand as "Ready" after such a
failure, and its "Check setup" is hidden once a check failed.

Stored failure texts and the notes inside transcript files keep the words they were written
with ("Select Retry to try again.", "Use Retry transcription in AvaNevis History…",
"Parakeet ran out of memory. …"). `backend/meetings/scan_import.py` recognises the notes by
those words. The helper decides only what is shown, so a changed sentence there never changes
what is on disk, and a new stored text in main needs its row in the helper and in
`tests/js/transcription-error-helpers.test.js`.

**Speech model downloads (`v0.5.1`, second source widened in `v0.5.5`).** Parakeet, Silero VAD,
Speakrs and Qwen3-ASR model files come from the AvaNevis copy first and the original repository
second (`src/ai-addon/model-mirrors.{js,json}`; [upkeep](../MODEL_HOSTING.md)). Both are pinned to
full commits and must match the same size and SHA-256.

The original is asked in two cases only (`isSourceUnavailable`):

- our copy answers HTTP 401, 403, 404, 410 or 5xx;
- our copy cannot be reached: a refused connection (`ECONNREFUSED`), an unknown host (`ENOTFOUND`,
  `EAI_AGAIN`), no route (`EHOSTUNREACH`, `ENETUNREACH`), or no answer before the response starts
  (`ETIMEDOUT`, Node's connect timeout, and the request's own no-data timeout while no response has
  started). The list in `src/ai-addon/download-request-failure.js` is the whole allowance and is
  decided by error code, never by the words of a message. When a host has several addresses, it
  cannot be reached only if every address failed with a listed code; the order of the addresses does
  not decide. This reverses the rule of `v0.5.1`, which stopped at every connection failure on
  purpose; the phone app does the same.

Everything else stops the download at the source it happened at and never leads to the other one: a
TLS or certificate failure (something answers in the source's name, and that is not worked around),
a reset or any unlisted failure before the response headers, a transfer that breaks after the
response started (a timeout or a short answer included), a cancel at any moment, a full disk or any
failed write, a refused address (not HTTPS, a host off the allowlist, also after a redirect), and a
wrong size or SHA-256 from either source. A cancel that arrives just as a source failed ends as a
cancel and leaves no file beside the saved part. A reset before any answer and a redirect to a host off
the allowlist are marked `SOURCE_BLOCKED`, which only the summary models read (see above).

`downloadFile` marks "cannot be reached" in `error.failureCode` (`SOURCE_UNREACHABLE`), not in
`error.code`: the setup flows pass `code` on to the page, where it picks the sentence. A failure
behind a redirect keeps its mark, so an unreachable storage host counts for the source that sent the
request there. A partial file of one source is never continued with the other: each address has a part
of its own. The source that holds the most of a file is asked first. When it does not serve and the next
one has less, the free space is checked for what that one must send (`INSUFFICIENT_DISK_SPACE`, but a
source that could not be reached keeps its own message), and the page hears with the first bytes that the
download started again (`leavePartBehind`); the larger part stays for later. When neither source can be reached the person gets one
message, that of the last source asked, without a host name or raw error text.

Within one set-up attempt, a source that could not be reached is asked last for the remaining files
(`unreachableSources`, a Set that each set-up makes beside its file loop and passes to
`downloadFromSources`). Sources are told apart by host and owner, so all our copies share one note
and an original on the same host is judged for itself. An HTTP answer is not remembered, and a new
attempt asks our copy first again. A remembered source is still asked when the other one cannot
serve a file, and a failure that stops a download stops it at either source: the note changes the
order, never what switches, and a wrong size or SHA-256 never makes the app pass over our copy.

Both copies are on the same host today, so the second case helps only once one of them moves.
Node's default agent ends a connection attempt after five seconds, and that counts as "cannot be
reached". Once connected, a source that never answers is given up after the no-data timeout (five
minutes); that wait happens once per source in a set-up attempt, not once per file, so two such
sources take up to ten minutes. The log says which of the two timeouts it was and names no limit.
The original repository and commit stay the model identity in folder names and saved recordings.

**Downloads that go on (`v0.5.7`).** A download of a model, a runtime or a speech detector that is paused, cancelled,
loses its connection, meets a full disk or whose app is killed goes on where it stopped, after a press on "Resume".
Nothing is requested before a press, also not after a restart.

- *Owner.* `src/ai-addon/download-parts.js` alone names, reads, links and removes what is in
  `userData/ai-addons/download-parts/`. Every set-up downloads with its `downloadKept`, which has the interface of
  `downloadFile`. HTTP rules stay in `downloadFile` (`keepPart`).
- *Name.* `<pinned SHA-256>-<16 hex of the SHA-256 of the address>.part`, with `.part.meta.json` beside it (address, ETag,
  Last-Modified, size). Another pin or another address is another name, so a part never goes on as another file or from
  another source. The note is written once, as a new file, and not again when the download goes on.
- *A part proves nothing.* The whole file is hashed after its last byte, and again at the next press when it was whole
  already. Only then it gets its second name (a hard link) in the staging folder; without hard links it moves. Nothing
  is ever written into a finished part, because an installed file can be the same file.
- *Continuing.* Hugging Face, GitHub and PyPI ignore an `If-Range` that no longer fits and answer 206 (measured
  `2026-12-31`), so the ETag or Last-Modified of the 206 is compared with the saved one. A difference, a range that does
  not fit, a wrong hash after continuing, a part that is too long, damaged, a link or has a second name before it is whole: the part
  goes and the download starts at zero, once, after the old connection is closed. A file that came whole from zero and is wrong is an error.
- *Kept:* on Pause, Cancel, a lost connection, a refusal (403, 404, 429, 5xx), a full disk, quit and crash.
  *Removed:* when the set-up has succeeded, with Remove of the model or removal of its last language, with "Clear
  temporary files", and at the start when no pin of this version knows it or it is older than 30 days
  (`src/main-process/download-parts-cleanup.js`). Parts in use are never removed.
- *Two at once:* the second download of a part waits for the first and then finds it finished. Two apps cannot run.
- *No safe folder* (a link on the way, no rights, another disk than the target): the download runs and nothing is kept.

**Download facts (`v0.5.5`).** Before each download the page states its exact size, where it comes
from and under which licence, and no size on that path is typed by hand. Main sends the facts as
data in `downloadFacts`; the page never types a size, a host, a repository or a licence, and main
never formats a size or writes a sentence into the field.

`downloadFacts` describes the download that the action beside it would start now. It stands beside
the byte field it explains and is set on every status of these payloads, as the object or `null`:

| Payload | Beside | Place |
|---|---|---|
| Parakeet status | `downloadBytes` | top level, and each entry of the adapter list |
| Qwen3-ASR status | `downloadBytes` | each entry of `models[]`; the top level repeats the default model's |
| Add-on status, `features.diarization` | `storage.estimatedDownloadBytes` | `storage.downloadFacts` |
| Summaries & Chat library | `additionalDownloadBytes` | each model row |

```js
downloadFacts: null | {
  totalBytes,   // integer bytes, exact; null when not known
  upperBound,   // boolean
  parts: [{
    kind,       // 'model' | 'vad' | 'runtime'
    bytes,      // integer bytes, exact; null when not known (then totalBytes is null too)
    fileCount,  // integer, 1 or more
    sources: [{ role, host, repository, revision, version }],
    licenses,   // strings exactly as the lock or catalog file has them; may be empty
    licensesConfirmed, // boolean
  }],
  savedBytes,   // integer, only when above 0: what an earlier download of these files left here
  rulesUrl,     // only on a model whose maker sets rules for its use: the page that explains them
}
```

- `null` means there is no download to describe: the state is ready, cannot be set up on this
  device or build, or the facts could not be built. A fault while building them never fails the
  status.
- **Repair of a ready Parakeet.** Its set-up keeps the model and the speech detector and downloads every
  runtime package again. A ready status therefore carries these packages in `repairFacts` (same shape)
  when the runtime was downloaded, and `null` when it ships inside the app. The card stays without
  facts. **Repair** on a downloaded runtime opens the question of a first set-up with the exact size,
  the sources and the licences, and nothing is sent to main before the yes; without facts it still asks
  and says that the size is not available. Healthy bundled repairs stay local with zero downloads.
- **A repair never fetches model or voice detection files that nobody was asked about.** Main decides
  that from its own download list, after it has seen which installed files can be used again, and never
  from a status: the one on the page can be old. The page sends `acceptedDownload: { model?, vad? }`, the
  bytes of each kind in the facts that the person saw at the click: the `downloadFacts` of the card in
  Settings, of the wizard or of the CUDA upgrade card, nothing for a Parakeet that was ready. When the
  list needs more of a kind than that, or a kind that was not shown, `setupParakeet` stops before the
  first request with `PARAKEET_DOWNLOAD_CONSENT_REQUIRED` and the `downloadFacts` of every file it would
  fetch, runtime packages included. `requestParakeetSetup` in the renderer, which every caller of a
  repair goes through, asks with these facts and tries again with them. It asks once more when the next
  attempt needs more than that. A no makes zero requests. For the progress and the downloads list the
  question ends the operation as `cancelled`, so no failure stays behind; the next attempt has a new
  operation ID, which progress and Cancel then follow. A first set-up (`install`) is not checked this way.
- `savedBytes` is part of `totalBytes`, and is already taken off `requiredFreeBytes`. Models share files, so it does not
  say that a person stopped this model: the page offers "Resume" only together with `startedDownloads` (`ipc.md`).
- `totalBytes` is the size of all files of the action, all parts together; what is saved of them is not transferred again. Whenever it and the byte field
  beside it are numbers, they are equal. The parts' `bytes` add up to it.
- `upperBound: true` means `totalBytes` is the most the action can transfer, because files already
  on the device that still match their pin are kept: a Parakeet repair (and a first set-up when the
  shared speech detector is already there), a Speaker Identification pack whose files all have the
  right size, a multi-file summary model with a checksum mismatch. Qwen3-ASR keeps or downloads a
  whole part and never sets it. Known limit: a status call compares sizes only, because hashing
  every file on each read would be too slow. A file on the device that has its pinned length but
  damaged content is therefore counted as kept; the set-up checks its SHA-256, refuses it and
  downloads it again, so it can transfer more than was stated.
- A part is the files of one kind that share their sources. A part that is already on the device
  and valid, or that ships inside the app, is not listed. Order: `model`, `vad`, `runtime`.
- `sources` are in the order the set-up asks them: `role: 'copy'` (the AvaNevis copy) first and
  `role: 'original'` second where a copy exists, one `'original'` otherwise. `host` is taken from the
  pinned address itself (the Summaries & Chat runtime comes from `api.github.com`). `repository` is
  `owner/name` or `null` (Python packages), `revision` the full pinned commit or `null`, `version`
  the pinned release tag or version or `null` (also `null` for a part that groups several
  packages). Our copy is named only when an address really leads to it.
- `licensesConfirmed: true` means every string in `licenses` comes from a record of that very item
  in its lock or catalog file. Each Summaries & Chat model states its own in `SUMMARY_MODEL_SOURCES`,
  and `buildHuggingFaceModelSource` refuses a model without one. The page names the licences of a
  part only when the flag is exactly `true` and the list is not empty; otherwise it points to the
  third-party notices.
- Parakeet and Qwen3-ASR facts come from the set-up's own `downloadPlan`, Speaker Identification
  and Summaries & Chat facts from the catalog entries their set-ups download from
  (`src/ai-addon/download-facts.js`). The facts describe the download and never steer it.
- Only the status calls carry the facts. The answer of another call (a removal, main's own check)
  may carry `null` although a repair would download something; the page reads the status again.
- With several source lines, each starts with the parts it stands for (`Model · huggingface.co ·
  CC BY 4.0`); a single line names none.
- The page counts these sizes in thousands and shows the exact count beside the rounded one
  (`1.01 GB (1,006,809,760 bytes)`). It maps a licence string to a display name, shows a string it
  does not know as it is, and never shows one that is long or has a line break (one package carries
  its whole licence text in that field). A part without a recorded licence points to the
  third-party notices. With `totalBytes: null`, or no facts in a state that offers a download, the
  page says that the size is not available and never shows a guess, a zero or a partial sum.

**Parakeet on the processor, exact `int8` arithmetic where it is needed (`v0.5.4`).** x64 processors without VNNI add up 8-bit products in 16 bits, which overflows without an error and gives garbled text that would be saved as a finished transcript. The session entry `session.x64quantprecision` = `1` makes ONNX Runtime calculate exactly, but by the source of `onnxruntime` 1.32.0 it also acts on processors with VNNI and costs speed there (not measured). So the app asks the runtime first: before `CpuParakeet` (`backend/transcription/parakeet_onnx.py`) loads the CPU `int8` model, `parakeet_int8_check.py` runs one built-in `MatMulInteger` (a `uint8` graph input, constant `int8` weights, kept as bytes in the code) with known numbers on the CPU provider. A wrong result, or a check that cannot run, sets the entry on the encoder and the decoder session, through the one options object `onnx-asr` uses for both. A right result opens every session as in `v0.5.3`. It runs once per model load and takes a few milliseconds. The VAD, the resamplers and every CUDA session never get the entry, CUDA adapters never run the check, and macOS uses MLX and never imports this adapter. A runtime that refuses the entry still loads, with the plain options. What the check found goes to Python `logging` at info level (`Parakeet int8 check: …`); the app shows it nowhere and it never reaches the result or the user. The pinned model has only `MatMulInteger` products of this kind (217 in the encoder, 3 in the decoder), and the runtime picks their kernel once per process by the types alone, so the small product stands for all of them. A new model needs a new look: the entry does not repair a `ConvInteger` with `int8` weights, and the check does not test one.

**Parakeet on the processor: a copy for a faster start (`v0.5.7`).** ONNX Runtime optimizes the `int8` graphs at every load, which takes seconds on processors that need the exact maths. `<int8 model folder>/start-copy/copy/` can hold them as optimized on this computer, opened with the optimizer off; `record.json` beside it has their checksums, the key, the verdict and the number of tries. Only Parakeet v3 `int8` on Windows and Linux. After a transcription whose load took 2 s or more, `src/main/transcription/start-copy-job.js` checks the status, hashes the pinned files anew, makes the copy in a process of its own and compares two pinned and two copied starts. It is kept only when every start saves 2 s, counting its checksum and an uncached read of the disk, and when tokens, times and probabilities of up to two windows of that recording are equal to the bit. Otherwise it is deleted and not made again for the same key. The key has the pinned checksums, the runtime lock, ONNX Runtime with the SHA-256 of its libraries, the processor and the session options. Two makings of the same files are not byte for byte equal, so never compare copies by checksum.
The pinned files are checked before each job as ever. The record is user-writable: its checksums show damage, not who wrote the copy, so the copy never makes a model ready. At any doubt the pinned files are loaded. When the process fails with the copy, the same job runs once more without it; if that works, the copy is deleted and given up. It is deleted before that is recorded, so a full disk cannot keep a broken copy in use. At most three tries for the same pins and app version; giving way, a quit and a recording that cannot be judged do not count. Repair, Remove and a new model revision delete it with the model folder, and the start of the app removes what an unfinished making left. A new ONNX Runtime or model changes the key by itself; a new way of making or loading the copy raises `FORMAT` in both `src/main/parakeet/start-copy.js` and `backend/transcription/parakeet_start_copy.py`.

**Parakeet: words where two windows meet (`v0.5.5`).** Parakeet reads windows of 18 s with 0.35 s more on
each side. That is too little for the model: it times the last words of a window too early and the first
ones of the next too late, and garbles a word that is cut off. So the time alone gave one spoken word to
both windows, or to none. `join_windows` (`backend/transcription/parakeet_segments.py`) compares the words
of both windows before anything is thrown away. The longest row of equal words within 1 s of the border,
the right copy from 0.2 s earlier to 0.5 s later, is the same speech: the text changes windows behind one
of these words. Of equally long rows the most usual time difference wins, so a real "yes, yes" stays.
Words are equal without case and punctuation, but a sign, a decimal point (also ٫ and ．) or a separator between digits makes
another number, and then both stay (`common/word_key.py`; the path with speakers and Qwen3-ASR use it too).
Without a shared word each window keeps its side of the border, `repair_seam` runs as before, and a word
that only one window heard, 0.5 s or more from the words of the other, stays. The path with speakers uses
`join_shared` between the windows of one turn longer than 18 s; the rest stays with
`assign_words_to_speaker_turns`. The rule needs no second run of the model and is the same for all adapters.
The name `parakeet-boundaries-v1` did not change, because `v0.5.4` reads only that one.

**Parakeet: speech the model leaves out (`v0.5.5`).** Parakeet sometimes returns nothing for seconds of clear
speech, at the start, inside or at the end of a window. The same speech in another piece of audio is mostly
read. So each adapter looks at its own window before it returns the words: where there is speech and no word
starts for 2 s (`silent_speech`), `read_silent_speech_again` reads only that piece again, and once more from
0.5 s later when that gives fewer than three new words. Only the gap is filled (`fill_silence`): every word
of the first reading stays, in its order. The piece begins with the last word before the gap, so its first copy
of that word goes, and so do new words within 0.3 s of a neighbour. A neighbour that starts up to 0.3 s outside
the detected speech counts too, because the sign for speech can begin or end inside a word. With fewer than
three words that are really added nothing changes, because one or two are more often a wrong copy of a
neighbour. A second reading that is not valid is ignored; any other error fails the job as in the first
reading. What counts as speech: with ONNX the Silero segments of the window, so silence, noise and music are
not read again; with MLX, which has no voice detection, sound at least 12 dB above the quiet level of its
window (`loud_parts`). In a recording with strong steady noise that sign finds nothing, and the text stays as
it was. Speech that the model leaves out twice stays missing.

**Parakeet: a second reading counts only when the model is sure (`v0.5.5`).** A short piece is sometimes
misread: as English in a recording of another language, or as words nobody said. The model's own confidence
shows it. So the adapter uses a second reading of left out speech only from a limit on, over all its tokens;
with ONNX a mean log probability of -0.3, with MLX a mean token confidence of 0.94 (from the entropy, so the
scales differ). Both runtimes work the values out in every run. Below the limit the next try follows, or the
text stays as it was. A missing or impossible value of one token makes the whole second reading unsure
(`token_scores`); the first reading never depends on these values. More audio around the piece did
not help: it brought back less and was misread more often. No language is named anywhere. A new model or
runtime needs the limit measured again.

**Parakeet ONNX model revision (`v0.5.1`).** Windows and Linux use
`ONNX_MODEL_REVISION` (`12905fe…`) for CPU `int8` and CUDA `fp32`. Recordings made with
`PREVIOUS_ONNX_MODEL_REVISION` (`8f23f0c…`, `v0.5.0`) stay valid in both the JS and Python
checks, but that model is never admitted for new work. An install that has only the
previous model is `repair-required`, with `modelOutdated: true` on bundled CPU runtimes.
Repair removes the previous folder for that precision only after the new model is
verified and promoted.

**Parakeet CUDA runtime (H-5).** The Windows and Linux CUDA `float32` adapters
pin `onnxruntime-gpu` 1.32.0 (CUDA 13 build) with its own CUDA 13.5 and cuDNN
9.29.0.40 wheel closure (`build/parakeet/{linux,windows}-cuda.lock.json`,
`cudaMajor: 13`). `assertParakeetLockIntegrity` rejects any CUDA 12 wheel,
`cudaMajor` other than 13, a different ORT or cuDNN version, and any wheel or
path shared with the Linux managed CUDA 12 tree. The adapter ids stay
(`parakeet-onnx-{linux,win}-cuda-v1`, persisted in recordings); the runtime
identity is the lock digest. An installed generation for an earlier digest (the
CUDA 12 runtime) is `repair-required` with `runtimeOutdated: true` and a Repair
message, is never admitted, and new work defaults to the CPU adapter; only an
explicit Repair (same consent, disk-space, progress and cancel) installs the
CUDA 13 generation and then prunes the old one. Requests saved with the lock of
v0.5.1 to v0.5.4 (`COMPATIBLE_RUNTIME_LOCK_ALIASES`) stay valid. Requests saved with
the CUDA 12 `runtimeLockId` fail with `PARAKEET_SELECTION_UNAVAILABLE`; an ordinary Retry
re-resolves the current runtime. On Windows the bootstrap preloads only
`nvidia/cu13/bin/x86_64` and `nvidia/cudnn/bin` from the pinned runtime, or only
verified Store system directories, never both. On Linux the child clears
`LD_LIBRARY_PATH` to the pinned runtime, and after the CUDA probe and after the
model load it reads `/proc/self/maps` and fails closed
(`PARAKEET_GPU_UNAVAILABLE`) if a CUDA toolkit library loads from outside the
pinned runtime or is not `.so.13` (driver `libcuda`/`libnvidia-*` excepted).
The Linux managed CUDA 12 tree is no longer installed (H-7); Parakeet never shared it.

### Bundled Parakeet base runtime (direct builds)

`build/prepare-resources.js` stages the build host's base adapter
(`catalog.getBaseAdapterId`: `parakeet-onnx-win-cpu-v1`,
`parakeet-onnx-linux-cpu-v1`, `parakeet-mlx-metal-v1`) from its lock into
`build/resources/runtimes/parakeet-base/<adapterId>/<lockDigest>` via
`build/parakeet-base-runtime.js`: hash-pinned wheel downloads, traversal-guarded
extraction, then the lock's exact tree, size and SHA-256 check. After that check
`build/parakeet-base-trim.js` removes the `tests` folders, which only the macOS
wheels have; the lock still names them, and the package check leaves them out. Direct NSIS,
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

- **First-run model download:** Neither direct nor Store builds auto-download transcription models on startup (since `H-2`, the first-run Whisper setup modal is removed). Users can launch and record immediately; Parakeet model setup happens only after explicit consent, from **Settings → Transcription** or from the downloads step of the first-launch setup wizard. Both show the download size and required free disk space of the selected adapter first. The wizard defaults new installs to CPU and keeps an existing install, including one that needs Repair, on its own adapter. Its add-ons step starts Speaker Identification and Summaries & Chat setup only when they are ticked, with the download size shown first.
- **CUDA runtime downloads & Windows Store system CUDA detection:** `install-gpu`, `ensure-compatible-gpu-runtime`, and `uninstall-gpu` reject fail-closed with `STORE_RUNTIME_DOWNLOAD_DISABLED` without downloading or extracting CUDA wheels; passive `check-gpu`, `check-cuda`, and explicit on-demand `recheck-system-cuda` probes remain available. On Windows Store builds, `src/main-process/system-cuda-detector.js` detects off the main thread once on startup (and refreshes on `recheck-system-cuda`, sharing any in-flight scan) the NVIDIA driver (`%SystemRoot%\System32\nvidia-smi.exe` or `%ProgramFiles%\NVIDIA Corporation\NVSMI\nvidia-smi.exe`, `shell: false`), CUDA 12.x/13.x Toolkits (`CUDA_PATH_V12_*`, `CUDA_PATH_V13_*`, `CUDA_PATH`, Registry via `reg.exe`, and `%ProgramFiles%\NVIDIA GPU Computing Toolkit\CUDA\v*` with verified regular non-symlink `cublas64_<major>.dll`), and cuDNN 9 (`CUDNN_PATH`, `%ProgramFiles%\NVIDIA\CUDNN\v9*`, and Toolkit `bin` with verified regular non-symlink `cudnn64_9.dll`), rejecting relative, UNC, traversal, missing, and symlinked directories or DLLs. Per-backend readiness keeps recording always ready, admits Speaker ID (Speakrs) with a compatible NVIDIA driver alone, admits Summaries & Chat (`llama.cpp`) with a compatible driver plus the CUDA 13 Toolkit matching the bundled CUDA 13.5 `ggml-cuda.dll` import table (Decision `S1-A`, since H-6 MSIX staging/verification rejects CUDA 12 variants; unknown linkage fails closed for this backend, and `buildSummaryRuntimeEnv` prepends only verified Toolkit `bin` dirs to the restricted `PATH`), and requires a compatible driver plus CUDA 13 Toolkit and cuDNN 9 for Parakeet GPU (since H-5; failing closed on CUDA 12-only, a driver without CUDA 13 support, or missing cuDNN 9; `dllSearchDirs` and `getSystemCudaDllDirs()` default to the `parakeetGpu` backend). `parakeet_bootstrap.py` loads verified Windows Store system DLL directories through `backend/transcription/windows_cuda.py` (`configure_system_cuda`) via `SetDefaultDllDirectories(0x1800)` + `os.add_dll_directory` strictly on validated absolute non-symlink directories (`AVANEVIS_WINDOWS_SYSTEM_CUDA_DIRS`, set only by Parakeet's own child env). `buildCudaRuntimeEnv` on Windows scrubs the retired `AVANEVIS_WINDOWS_CUDA_DIR` / `CUDNN_SHA256` / `CUDA_REQUIRED` / `SYSTEM_CUDA_DIRS` variables.
- **Summaries & Chat (`llama.cpp`):** Runtime archive downloads and archive extraction are disabled (`installSummaryRuntime` rejects with `STORE_RUNTIME_DOWNLOAD_DISABLED`). `checkSummaryRuntimeCache` and `setupSummaryModel` resolve and verify the bundled trimmed runtime under `resourcesPath/runtimes/llama-cpp` (non-symlink regular executables contained inside the bundled root, supporting both `<dir>/llama-cli[.exe]` and `<dir>/extract/llama-cli[.exe]`), failing closed with `STORE_BUNDLED_RUNTIME_MISSING` if absent or invalid. Pure `.gguf` model weights continue to download into `userData` on explicit user setup, and `removeSummaryModel` removes only `userData` weights without touching bundled resources or counting bundled files in `reclaimableBytes`/`sharedRuntimeBytes`.
- **Parakeet:** PyPI wheel downloads and `parakeet_bootstrap.py` wheel extraction are disabled (`downloadPlan(..., { allowsRuntimeCodeDownload: false })` excludes wheels; `materializeParakeetRuntime` rejects with `STORE_RUNTIME_DOWNLOAD_DISABLED`). Status, setup, compute admission, and validation verify the bundled non-NVIDIA runtime under `resourcesPath/runtimes/parakeet` (non-symlink, contained regular files, Python ABI checked), download only pure model (`float32` or `int8` separated via `modelRelativeDir`) and Silero VAD weights into `userData`, persist `device.json` and `NUMBA_CACHE_DIR` under `userData` so `resourcesPath` stays read-only, and remove only `userData` weights and device evidence on uninstall.
- **Parakeet v3 (`parakeet-tdt-0.6b-v3`):** Supports 25 European languages (`PARAKEET_SUPPORTED_LANGUAGES`) with `language: 'auto'` auto-detection (rejecting Whisper-only languages like `zh`, `ja`, `pa`, `hi`, `ko` fail-closed), while preserving historical `parakeet-tdt-0.6b-v2` recordings readable in `meetings.json` and cleaning up legacy v2 model directories (`LEGACY_PARAKEET_MODEL_REVISIONS`, path-jailed under `userData/ai-addons/models/transcription/parakeet/`) after v3 activates or on Parakeet removal. Windows and Linux x64 support explicit CUDA `float32` and CPU `int8` (`parakeet-onnx-win-cpu-v1` / `parakeet-onnx-linux-cpu-v1`) adapters; CPU `int8` passes `--bundled-site-packages` and `--probe-cpu` to `parakeet_bootstrap.py` while keeping CUDA and Metal 100% isolated (never falling back to CPU for a GPU request).
- **Store CUDA admission & H-8 Windows isolation:** The scan worker checks the bundled `ggml-cuda.dll` without loading native code (in direct Windows builds `llamaCudaMajor` defaults to `13`, while Store builds require verified PE linkage). Present PE import and delay-import tables must be file-backed and end in a complete zero descriptor. Ambiguous or malformed linkage blocks Summaries & Chat. Flat-directory cuDNN 9 (`bin\` without a versioned `12`/`13` subdir) is PE-inspected via `readCudnnPeCudaMajor` (`cudnn64_9.dll` / `cudnn_ops64_9.dll`) and `cudnn9ForMajor(13)` fails closed on `cudaMajor: null` or `12`, so a flat CUDA 12 cuDNN 9 build cannot pass CUDA 13 admission. A rejected scan invalidates cached admission for the Windows Store backends, and Store `getDiarizationAvailability` / `getSummaryAvailability` / `buildAiAddonStatus` fail closed when `getCachedCudaStatus() === null` (cold cache). Store Parakeet `getStatus` reflects live `systemCuda.backends.parakeetGpu` readiness even when `device.json` has stale positive evidence. Launch paths await valid readiness and revalidate the required DLLs. Parakeet children receive the Store flag even when the approved system DLL list is empty, so the restricted loader policy still applies.
- **Unified GPU runtime resolver & Direct builds (`distributionMode === 'direct'`):** `src/main-process/gpu-runtime-resolver.js` (`resolveFeatureGpuRuntime`, `resolveAllFeatureGpuRuntimes`) consolidates the single-major CUDA 13 rule (Decision `C1`) across features (`parakeetGpu`, `summaries`, `diarization`) and channels (`direct`, `store`). Windows system CUDA 13 detection (`system-cuda-detector.js`, including `compute_cap` pre-Turing `< 7.5` detection) runs in direct Windows builds as well as Store builds. Direct-mode Windows `buildSummaryRuntimeEnv` locks down `llama-cli` / `llama-server` `PATH` to a single verified source (`runtimeDir/extract` for managed CUDA 13.5, or verified system CUDA 13 dirs when no managed dir exists) + `System32` and scrubs ambient `CUDA_PATH*`, `CUDNN_PATH`, and `HIP_PATH` so ambient system CUDA DLLs cannot mix into managed processes. Linux has no managed CUDA runtime install since H-7 (`install-gpu` / `ensure-compatible-gpu-runtime` reject with `unsupportedPlatform`; `check-cuda` and `uninstall-gpu` stay for a leftover tree). Direct Windows has no managed Whisper CUDA runtime since H-4 (`check-cuda` reports `unsupportedPlatform`; `install-gpu` / `ensure-compatible-gpu-runtime` / `uninstall-gpu` reject with `unsupportedPlatform`). Parakeet's base adapter uses the bundled base runtime described in "Bundled Parakeet base runtime"; GPU adapters keep the pinned wheel download.
