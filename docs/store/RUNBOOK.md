# AvaNevis v0.5.x & App Store Execution Runbook

This runbook contains the complete, reviewed, self-contained task specifications for delivering **AvaNevis `v0.5.0`** (Direct release) and executing the three-store rollout that follows the **`v0.5.1`** Direct release (**Microsoft Store → AUR + Flathub → Apple Developer ID DMG (`v0.5.0`) → Mac App Store prototype (`v0.5.1`)**).

> **Current targets (`2026-12-31`):** the AUR and the Microsoft Store go with `v0.5.7`, Flathub and the Mac App Store with `v0.5.8`. See [todo.md](../../todo.md). Older targets below are history.
>
> **Flathub, agents stop here:** its [generative AI policy](https://docs.flathub.org/docs/for-app-authors/requirements#generative-ai-policy) forbids AI-made or AI-assisted manifests, pull requests, commit messages and replies. In `LNX-2`, `LNX-4` and `LNX-5` the maintainer writes these by hand and discloses the AI-made parts of the app.
>
> **Store target update (`2026-12-16`):** Store submissions are decoupled from the `v0.5.1` Direct release. They follow from its published tag, or from `v0.5.2`. The `v0.5.1` targets in the wave headings below mean the earliest version to submit.
>
> **Earlier update (`2026-12-14`):** `v0.5.0` ships Direct installers with Store-mode architecture implemented and CPU-verified. **App Store submissions (Wave 2 Microsoft Store MSIX, Wave 3 Flathub Flatpak, and Wave 4 Mac App Store prototype/submission) are retargeted to `v0.5.1`** so store users receive the `v0.5.1` guided FTUE onboarding wizard, Chat empty state, global download progress indicator, and Record banner priority.

Every task follows the same structure: **Goal & Constraints**, **Research / Pre-flight**, **Implementation / Deliverable**, and **Verification Gate**. Always read the relevant canonical contracts under [docs/development/contracts/](../development/contracts/) before editing code (`local-ai.md`, `packaging.md`, `ipc.md`, `recording.md`, `meeting-persistence.md`, `macos-audio.md`).

**No-Nerf Principle:** Store builds must retain full product capabilities (recording, Parakeet v3 transcription, Speakrs speaker identification, and Summaries & Chat) by bundling trimmed non-NVIDIA executable runtimes inside store packages while leaving multi-GB model weights as runtime data downloads and NVIDIA CUDA/cuDNN as user-installed system components. If a store sandbox forces cutting core features, stop at its Go/No-Go gate instead of shipping a degraded store build.

---

## Wave 1 — Foundation, Pyannote Removal & `v0.5.0` Upgrades

> Historical implementation record (W1-1 through W1-3). Workstream H superseded the transcription, runtime and toolkit choices below. Use the [local AI contract](../development/contracts/local-ai.md) and [H-9 qualification record](../development/V0_5_QUALIFICATION.md) for current behavior and remaining gates.

### Task W1-1: Remove Pyannote Across Every Platform (Speakrs-Only)

- **Type:** Code, packaging, tests, and docs change (all platforms)
- **Contracts:** `local-ai.md`, `ipc.md`, `packaging.md`, `meeting-persistence.md`
- **Research / Pre-flight:**
  1. Inventory every active reference to `pyannote` / `pyannote.audio` / `diarizationHuggingFace` across `src/`, `backend/`, `build/`, `requirements*.txt`, `scripts/`, `tests/`, `THIRD_PARTY_NOTICES.md`, and `docs/development/contracts/`.
  2. Confirm Speakrs (`0.8.1`) already handles speaker identification on `win32/x64` (CUDA PTX JIT via `System32\nvcuda.dll`), `darwin/arm64` (CoreML), and `linux/x64` (CUDA). Note that `history-detail-helpers.js` currently gates the Windows Home speaker CTA on Whisper's managed CUDA directory even though Speakrs only needs an NVIDIA driver — align that condition.
  3. Identify every facade export pinned by characterization tests (`src/ai-addon-setup.js`, `src/preload.js`, `src/main/ai-addon-ipc.js`) and update owners, callers, and tests together.
- **Implementation:**
  1. Remove Pyannote catalog entries, dependency install/pip/source-build code paths, split Windows PyTorch+Whisper child workaround (`runAdmittedGuidedWhisper`), `includeManagedDiarization` PATH injection, UI engine selector cards, Hugging Face token inputs, Pyannote speaker-count UI, and `scripts/qualify-pyannote-runtime.py`.
  2. **Graceful upgrade & data safety:** Normalize legacy `manifest.diarization.engine === 'pyannote'` on load to Speakrs (`notConfigured`) without crashing; safely clean up obsolete `userData/ai-addons/dependencies/diarization/` and `diarization-huggingface-token.bin` files; preserve historical `ai.diarization` metadata on existing recordings in `meetings.json`.
  3. Remove bundled `pip` (`pip-26.3`) from Windows and macOS packaged Python in `build/prepare-resources.js` (and evaluate replacing Linux managed CUDA offline `pip` with stdlib `zipfile` extraction so bundled `pip` can be dropped everywhere).
  4. Update `THIRD_PARTY_NOTICES.md`, `scripts/extract-dependency-inventory.js`, `docs/development/contracts/{local-ai,ipc,packaging}.md`, `docs/development/LOCAL_AI_MODEL_CATALOG.md`, `README.md`, and `tests/manual/local-ai-addons-checklist.md`. Record website copy removal for `avanevis.com` at release cut.
- **Verification Gate:**
  - Repo-wide grep across `src/`, `backend/`, `build/`, and `requirements*.txt` confirms zero active Pyannote references (excluding migration normalizers and historical release/qualification archives).
  - `npm run test:all` and `npm run legal:sbom` exit `0`.
  - Manual smoke on each target platform: record/import audio, transcribe, confirm speaker labels via Speakrs end-to-end.

---

### Task W1-2: Fix Cargo Audit & Bundle Qualified Dependency Upgrades

- **Type:** Dependency, toolchain, CI, and audit update
- **Contracts:** `packaging.md`, `local-ai.md`
- **Research / Pre-flight:**
  1. Confirm `cargo audit --deny warnings` failure on yanked `pin-project-lite 0.2.18` in both `native/speakrs-cli/Cargo.lock` and `native/speakrs-cpu-smoke/Cargo.lock`.
  2. Verify `ndarray-npy 0.11.0` (`zip ^9`) compatibility with `native/speakrs-cli` integration test `npz_compat` so `vendor/ndarray-npy` and `[patch.crates-io]` can be removed cleanly.
  3. Check whether `electron 46.0.0` stable has cut (and inspect Chromium `safeStorage` Linux provider prefix mapping) vs staying on `45.6.1` stable for store-grade stability; check latest `electron-builder` release for dev-only `glob`/`rimraf`/`temp` audit fixes.
  4. Verify latest SHA-256 checksums for `python-build-standalone 3.13.18+20261201` (Win/Mac/Linux) and `shaka-project/static-ffmpeg-binaries n8.1.2-2` (Mac/Linux); check whether cross-platform FFmpeg `9.x` static binaries and GPLv3 source archive have parity (otherwise hold Windows `8.1.2`).
- **Implementation:**
  1. Refresh `Cargo.lock` in `native/speakrs-cli` and `native/speakrs-cpu-smoke`, upgrade `ndarray-npy` to `0.11.0`, and remove `native/speakrs-cli/vendor/ndarray-npy`.
  2. Bump `dompurify` (`3.5.0 → 3.5.1`), apply resolved stable `electron` decision, and pin `actions/setup-node` (`v7.2.0`) and `softprops/action-gh-release` (`v3.0.5`) by immutable commit SHA in `.github/workflows/`.
  3. Update `build/download-manifest.js` (`python-build-standalone 20261201`, macOS/Linux FFmpeg `n8.1.2-2`) and `requirements-*-build.txt` (`ctranslate2 4.9.2`, `filelock 4.3.3`, `idna 3.21`, `regex 2026.12.2`). Retain documented `.github/dependabot.yml` holds (`av<19`, `huggingface-hub<2`, `mpmath<1.4`).
- **Verification Gate:**
  - `cargo test --locked` and `cargo audit --deny warnings` pass in both `native/speakrs-cli` and `native/speakrs-cpu-smoke`.
  - `check-build-requirements-closure.py` (Windows/macOS/Linux), `pip-audit`, `npm audit --omit=dev`, `npm run legal:release-assets`, and `npm run test:all` all exit `0`.

---

### Task W1-3: Upgrade `llama.cpp` Runtime & Qualify Parakeet / Model Catalog Updates

- **Type:** Local AI runtime and model catalog upgrade
- **Contracts:** `local-ai.md`
- **Research / Pre-flight:**
  1. Inspect latest qualified `ggml-org/llama.cpp` release (`b13007` or newer): verify macOS arm64 Metal, Windows x64 CUDA 12.4 + CUDA 13.5, and Ubuntu/Linux x64 CUDA 12.8 + CUDA 13.5 archives, licenses, and extracted `.so`/`.dll` lists.
  2. Check `ctranslate2 4.9.2` compatibility with refreshed `nvidia-cublas-cu12 12.9.3.13` / `nvidia-cudnn-cu12` (direct-download builds) and check whether upstream `ctranslate2` supports CUDA 13 ABI.
  3. Test `onnxruntime-gpu 1.32.0` (Windows/Linux Parakeet, verifying Windows ETW telemetry opt-out) and `parakeet-mlx 0.8.1` (macOS arm64 Parakeet) before regenerating `build/parakeet/*.lock.json`.
  4. Inspect `ggml-org/Inkling-2-Mini-GGUF` commit `0bdc5806` (held; `IQ4_NL` byte-identical). `ggml-org/Qwen4-35B-A3B-GGUF` and `ggml-org/Qwen3.8-Flash-Next-GGUF` remain deferred out of `v0.5.0`; **`parakeet-tdt-0.6b-v3`** (25 European languages) is promoted into `v0.5.0` (Workstream A in 2026-12-05-v0.5.0-release-and-store-plan.md).
- **Implementation:**
  1. Pin upgraded `llama.cpp` archives (sizes, SHA-256s, Linux extracted file hashes) in `src/ai-addon/catalog/` while preserving legacy installed runtime continuity (`b9173`/`b12631`).
  2. Apply only hardware-qualified Parakeet lockfile refreshes and approved model catalog updates; document every accept/defer decision in `docs/development/LOCAL_AI_MODEL_CATALOG.md`.
- **Verification Gate:**
  - `npm run test:all` passes, `DOWNLOAD_REDIRECT_HOSTS` / archive-integrity tests pass, and live local smoke passes for Whisper, Parakeet, Speakrs, and Summaries & Chat on target hardware.

---

## Wave 2 — Zero-Nerf Store Mode & Microsoft Store (`MSIX`, Target Submission: `v0.5.1`, Feb–Mar 2027)

### Task MS-1: Product Support Mailbox Setup (`support@avanevis.com`)

- **Type:** Research & DNS checklist (no app code changes)
- **Research / Pre-flight:**
  1. Compare current email options for `avanevis.com` (registered at Namecheap, website hosted on GitHub Pages): Namecheap free Email Forwarding, Cloudflare Email Routing (free, receive-only), and low-cost custom-domain mailbox hosting (e.g., Zoho Mail / Fastmail / Migadu).
  2. For each option verify from current provider docs: cost, Microsoft Partner Center verification email deliverability, ability to send replies as `support@avanevis.com`, required DNS records (`MX`, `SPF`, `DKIM`, `DMARC`), and non-interference with existing GitHub Pages `A`/`AAAA`/`CNAME` records for `avanevis.com`.
- **Deliverable:**
  - Recommend one option with cited provider pricing/docs, exact DNS records to apply, lock-in review, and a verification checklist confirming `support@avanevis.com` receives test mail without disrupting `https://avanevis.com`.

---

### Task MS-2: Microsoft Partner Center Individual Account Pre-Flight

- **Type:** Operational research & checklist (no app code changes; manual portal registration)
- **Research / Pre-flight:**
  1. Verify current official Microsoft Learn / Partner Center documentation starting at `https://storedeveloper.microsoft.com`.
  2. Confirm individual free registration eligibility, identity verification steps (government ID + selfie), no credit card requirement, and no payout/tax profile requirement for free apps.
  3. Document common traps: starting from legacy paid Partner Center signup links, legal-name mismatch against ID documents, and typical verification lead times.
- **Deliverable:**
  - One-page ordered pre-flight checklist with official Microsoft documentation links, using `support@avanevis.com` as the dedicated developer account.

---

### Task MS-3: Reserve `"AvaNevis"` & Capture MSIX Identity Values

- **Type:** Portal capture & packaging metadata verification (manual reservation)
- **Research / Pre-flight:**
  1. Confirm current Partner Center name-reservation flow (**Apps and games → New product → MSIX or PWA app**), reservation hold duration (3 months), and lapse rules.
  2. Cross-check exact MSIX `AppxManifest.xml` field names against Microsoft documentation (`Package/Identity/Name`, `Package/Identity/Publisher`, `PublisherDisplayName`, Package Family Name).
- **Deliverable:**
  - Verify [docs/store/microsoft-identity.md](microsoft-identity.md) matches current portal labels; capture real values into local env vars or CI secrets (never commit private credentials or personal details).

---

### Task MS-4: Zero-Nerf `distributionMode` (`direct` vs `store`), Updater Suppression & Bundled Store Runtimes

- **Type:** Core architecture & packaging change
- **Contracts:** `local-ai.md`, `packaging.md`, `ipc.md`
- **Research / Pre-flight:**
  1. Verify Microsoft Store Policy 10.2.2 and Apple Guideline 2.5.2 wording on downloaded executable code vs data files.
  2. Audit every runtime download path in `src/main/`, `src/main-process/`, `src/ai-addon/`, and `backend/` (`gpu-runtime-service.js`, `summary-setup.js`, `parakeet-setup.js`, `updater-service.js`).
  3. Measure exact trimmed sizes for Store-bundled runtimes:
     - Trimmed `llama.cpp` (`llama-server`, `llama-cli`, `ggml*` libs only — dropping `llama-bench`/`llama-quantize`/etc. and excluding `cudart` on Windows so it binds to the user's CUDA Toolkit).
     - Non-NVIDIA Parakeet Python modules (`~268.7 MB` Windows / `~138.1 MB` macOS / `~327.7 MB` Linux — excluding `1.68–1.75 GB` NVIDIA wheel trees).
- **Implementation:**
  1. Add `src/main/distribution-mode.js` detecting `direct` vs `store` (`process.windowsStore`, `process.mas`, `process.env.FLATPAK_ID`, plus explicit build marker/test override) and expose read-only capabilities via IPC (`isStoreBuild`, `storeChannel`, `allowsRuntimeCodeDownload`, `allowsSelfUpdate`).
  2. Update `src/main/updater-service.js`: when `isStoreBuild === true`, force `updateMode = 'store-managed'` — never initialize `electron-updater`, never query GitHub Releases, and never show external installer download prompts.
  3. In `store` mode, hard-disable all runtime executable/wheel/binary downloads (`llama.cpp` archive download and Parakeet wheel extraction). Resolve `llama.cpp` and Parakeet runtimes from bundled package resources instead, keeping all model weights (`.gguf`, `.onnx`, `.safetensors` and other pinned model files) as explicit runtime data downloads.
  4. Direct builds retain in-app runtime downloads for optional features. Confirm **Support AvaNevis** is visible in Direct and Flathub, and hidden in MSIX and MAS.
- **Verification Gate:**
  - Automated tests prove zero reachable `pip`, wheel-extraction, `llama.cpp` binary download, or GitHub update calls when `isStoreBuild === true`.
  - `npm run test:all` exits `0`.

---

### Task MS-5: Windows System CUDA Toolkit + cuDNN 9 Detection (Store Mode)

- **Type:** Windows GPU runtime detection & UI implementation
- **Contracts:** `local-ai.md`, `ipc.md`, `packaging.md`
- **Runtime and admission:** Use `system-cuda-detector.js`, `gpu-runtime-resolver.js` and the [local AI contract](../development/contracts/local-ai.md). Settings reports per-feature readiness and offers the official NVIDIA links and **Re-check**. Windows Direct uses its own isolated managed downloads for Parakeet GPU and Summaries & Chat.
- **Qualification on the exact MSIX:**
  1. CPU-only Windows 11 VM. Launch, record or import, explicitly download the model, then complete Parakeet CPU `int8` transcription and export.
  2. Compatible NVIDIA GPU and driver without Toolkit. Speakrs can use its model pack. Parakeet GPU and Summaries & Chat report the missing system components.
  3. With only a legacy CUDA 12 Toolkit, confirm the CUDA 13 backends remain unavailable.
  4. With the matching CUDA 13 Toolkit, test Summaries & Chat. Confirm Parakeet GPU asks for cuDNN 9 for CUDA 13 when absent, then re-check and test with it installed.
  5. With an old driver or unsupported GPU, verify the feature diagnostic and fail-closed GPU admission. Core recording and Parakeet CPU remain available with completed model setup.

---

### Task MS-6: Add MSIX Packaging Target & Visual Assets

- **Type:** Windows build/packaging change (alongside NSIS)
- **Contracts:** `packaging.md`
- **Research / Pre-flight:**
  1. Audit `electron-builder` `appx` target options (`identityName`, `publisher`, `publisherDisplayName`, `applicationId`, 4-part `.0` version, visual assets under `build/appx/`, `extraResources` VFS compatibility).
  2. Confirm `build/after-pack.js` preserves `resources/bin/speakrs-integrity.json` raw-byte integrity in the MSIX layout and confirm Electron `app.getPath('userData')` resolves safely under MSIX AppData virtualization.
- **Implementation:**
  1. Generate required MSIX visual assets under `build/appx/` (`Square44x44Logo`, `Square150x150Logo`, `Wide310x150Logo`, `StoreLogo`, `SplashScreen`, targetsize variants) from the 1024px app icon.
  2. Add isolated `npm run build:msix` script reading `MSIX_IDENTITY_NAME`, `MSIX_PUBLISHER`, and `MSIX_PUBLISHER_DISPLAY_NAME` from environment variables (with clear validation errors if unset), four-part version (`0.5.0.0`), and bundled trimmed Store runtimes (zero NVIDIA CUDA/cuDNN wheels). Enter `https://avanevis.com/privacy.html` in Partner Center.
  3. Confirm `npm run build` (NSIS) remains completely untouched and passes regression checks.
- **Verification Gate:**
  - Build `.msix`, verify `verify-speakrs-packaging.js` passes, side-load on a clean Windows 11 VM/machine, test with and without CUDA/cuDNN installed, test uninstall, and verify NSIS build still passes.

---

### Task MS-7: Microsoft Store Listing Copy & Policy 10.2.2 Certification Notes

- **Type:** Documentation & submission copy (no code changes)
- **Deliverable:**
  - Field-by-field content for all six Partner Center sections: **Pricing & availability** (Free), **Properties** (Productivity), **Age ratings**, **Packages** (`.msix`), **Store listings** (short/long description aligned with `avanevis.com`, stating clearly up front that Parakeet GPU requires the NVIDIA driver, CUDA 13 Toolkit and cuDNN 9. Summaries & Chat uses the compatible driver and matching CUDA 13 Toolkit. Speakrs uses the compatible driver alone. Recording and Parakeet CPU are available on Windows 10/11 x64), and **Submission options**.
  - **Notes for certification:** Explain explicitly that AvaNevis downloads zero executable code after install, uses user-installed NVIDIA system components for GPU acceleration, downloads only AI model weight data files on explicit user action, and includes a step-by-step sample-audio recording/import + CPU transcription test flow that succeeds on a standard non-GPU certification VM.
  - Cross-check every single claim against actual built MSIX behavior; remove anything unverified.

---

### Task MS-8: Pre-Submission Clean-VM Audit & Post-Launch Store Badge

- **Type:** Release verification (manual submission in Partner Center) + post-launch website/README PR
- **Pre-Submission Audit (exact `.msix` to upload):**
  1. Fresh install on clean Windows 11 VM (without GPU and with GPU + CUDA/cuDNN). **Mandatory CPU-only release gate** (mirrors `tests/manual/recording-smoke-checklist.md`): on the non-GPU VM with zero settings changes, verify clean install / first launch → download the Parakeet v3 model in first-launch setup (or **Set up later**, then Settings → Transcription → Download) → record or import audio → Parakeet v3 CPU `int8` transcription completes with calm pacing UX (no alarming GPU warnings) → transcript view & export.
  2. Inspect network & filesystem activity during launch and model setup: prove zero executable/code downloads (model-weight data files only) and zero GitHub updater requests. Capture at least five idle minutes after launch, check that no spellcheck dictionary is requested, and confirm spelling underlines and **Support AvaNevis** are absent.
  3. Verify `AppxManifest.xml` identity, 4-part `.0` version, recording, CPU & GPU transcription, Speakrs, Summaries & Chat, and clean uninstall. Check with a made-up library that Repair and a Store update keep the recordings and that uninstall removes them ([steps](microsoft-submission.md#evidence-still-required)). Confirm the privacy link (`https://avanevis.com/privacy.html`) in the Partner Center submission preview.
  4. Record pass/fail evidence table; stop if any check fails.
- **Post-Certification (only after Partner Center confirms live listing):**
  - Prepare draft diff adding the official Microsoft Store badge and live Store URL to `README.md` and `avanevis.com`.

---

## Wave 3 — Linux Distribution (`AUR` + `Flathub`, Flathub Submission Target: `v0.5.1`)

### Task LNX-0: Publish AUR `avanevis-bin`

- **Type:** Arch User Repository packaging
- **Steps:** Follow [docs/guides/AUR_PACKAGE_GUIDE.md](../guides/AUR_PACKAGE_GUIDE.md) and [docs/initiatives/AUR_PACKAGING_AND_AUTOMATION.md](../initiatives/AUR_PACKAGING_AND_AUTOMATION.md) to claim `avanevis-bin`, update `PKGBUILD` / `.SRCINFO` for `v0.5.1` once it is published, verify clean install/uninstall on CachyOS/Arch, and push to AUR.

---

### Task LNX-1: Lock Verified Flatpak App ID

- **Type:** Flatpak identity configuration
- **Research / Pre-flight:** Verify Flathub domain-verified App ID rules (`com.avanevis.AvaNevis` via `avanevis.com/.well-known/org.flathub.VerifiedApps.txt`) and audit `com.avanevis.app` across Electron config, `.desktop`, icons, and data paths.
- **Implementation:** Lock **`com.avanevis.AvaNevis`** strictly for Flatpak manifest, `.metainfo.xml`, `.desktop`, and Flatpak icon assets without changing `com.avanevis.app` on Windows, macOS, or existing Linux AppImage/`pacman`/`.deb` packages.
- **Verification Gate:** Confirm existing Linux packages build without regression and zero stale IDs appear in Flatpak packaging files.

---

### Task LNX-2: Offline Reproducible Flatpak Manifest & AppStream Metainfo

- **Type:** Flatpak packaging implementation (`packaging/flathub/`)
- **Research / Pre-flight:**
  1. Select current supported Freedesktop SDK + `org.electronjs.Electron2.BaseApp` runtime.
  2. Audit complete runtime dependency inventory (Node/Electron, Python 3.14 + wheels, Rust `speakrs-cli`, trimmed `llama.cpp` / Parakeet runtimes, FFmpeg via `org.freedesktop.Platform.codecs-extra`). Use the Speakrs model-pack attribution and current runtime inventory.
- **Implementation:**
  1. Generate pinned offline build sources (`flatpak-node-generator`, `flatpak-pip-generator`, `flatpak-cargo-generator`) with SHA-256 hashes for every source.
  2. Author `com.avanevis.AvaNevis.yml` with minimal, commented `finish-args` (Wayland/X11/IPC, PulseAudio/PipeWire capture, `org.freedesktop.secrets`, XDG portals for recordings instead of broad `--filesystem=home`, `--share=network` for explicit model-weight downloads only, `--device=dri` + NVIDIA GL/CUDA testing).
  3. Author `com.avanevis.AvaNevis.metainfo.xml` (MIT license, `avanevis.com` copy & hosted screenshots, categories, release notes) and `.desktop` entry.
- **Verification Gate:** `appstreamcli validate` and `flatpak-builder-lint` pass with zero errors.

---

### Task LNX-3: Local Offline Flatpak Build, Smoke & GPU Sandbox Assessment

- **Type:** Local verification & No-Nerf GPU checkpoint
- **Steps:**
  1. Build completely offline (`flatpak-builder`, zero network during build), install locally, and launch.
  2. Test real flows: mic + desktop PipeWire capture, Parakeet v3 CPU transcription, saving/opening recordings via portal, explicit model-weight download into persistent XDG data dir, and Store-managed updater suppression. **Mandatory CPU-only release gate** (mirrors `tests/manual/recording-smoke-checklist.md`): verify clean install / first launch → download the Parakeet v3 model in first-launch setup (or **Set up later**, then Settings → Transcription → Download) → record or import audio → Parakeet v3 CPU `int8` transcription completes with calm pacing UX → transcript view & export with zero settings changes required.
  3. **Honest GPU/CUDA investigation:** Test whether host NVIDIA driver/CUDA is reachable from inside the Flatpak sandbox for Speakrs, Parakeet GPU, and `llama.cpp`; record exact pass/fail evidence, installed bundle size, and first-run download size.
  4. **Checkpoint:** Document exact GPU/CUDA behavior honestly (never quietly ship a broken GPU flow; decide whether full GPU parity works or requires a Flatpak CUDA extension/documented limitation).
- **Verification Gate:** `flatpak-builder-lint` and `appstreamcli validate` clean + written pass/fail test report.

---

### Task LNX-4: Prepare `flathub/flathub` `new-pr` Submission Branch

- **Type:** Submission preparation (maintainer opens PR manually)
- **Steps:**
  1. Clone fork of `flathub/flathub`, branch off `new-pr` (never `master`/`main`), and add only required submission files at the branch root per `docs.flathub.org`.
  2. Draft a clear, factual PR description covering: app summary, domain-verified App ID (`com.avanevis.AvaNevis`), justification for every `finish-arg`, offline local build/test evidence, and honest GPU/CUDA status.
- **Verification Gate:** Clean branch diff, `flatpak-builder-lint` pass, confirmed target branch `new-pr`.

---

### Task LNX-5: Flathub Review Iteration Workflow

- **Type:** Reviewer feedback remediation (maintainer replies directly on GitHub)
- **Per Review Round:**
  1. Categorize each reviewer comment (blocker vs suggestion).
  2. Apply minimal, scoped manifest/metainfo/app fixes.
  3. Re-run `flatpak-builder-lint`, `appstreamcli validate`, offline rebuild, and functional smoke test.
  4. Prepare concise factual changelog notes referencing exact commits and test output.

---

### Task LNX-6: Post-Merge Flathub Verification & Release Automation

- **Type:** Post-merge website token & update checker setup
- **Steps:**
  1. Prepare `/.well-known/org.flathub.VerifiedApps.txt` in the website repo with the exact token issued by the Flathub developer portal (review diff before deploying).
  2. Configure `flatpak-external-data-checker` in the merged `flathub/com.avanevis.AvaNevis` repository targeting `AmirArshad/ava-nevis` GitHub releases.
- **Verification Gate:** Live `https://avanevis.com/.well-known/org.flathub.VerifiedApps.txt` returns exact token content; data checker resolves the latest AvaNevis release cleanly.

---

## Wave 4 — Apple Distribution (Notarized DMG in `v0.5.0` → No-Nerf MAS Prototype targeting `v0.5.1`)

### Task MAC-1: Apple Developer Program Enrolment & Certificate Inventory

- **Type:** Operational research & checklist (manual enrolment/Keychain setup)
- **Deliverable:**
  - Split checklist ("Browser / Developer Portal" vs "Local Mac / Keychain") citing current Apple documentation: Apple ID with 2FA, `$99/year` enrolment, Team ID capture, App Store Connect API key for `notarytool`, `Developer ID Application` / `Developer ID Installer` certificates (for notarized DMG), and `Mac App Distribution` / `Mac Installer Distribution` certificates (for MAS), all aligned with bundle ID `com.avanevis.app`.

---

### Task MAC-2: Activate & Verify Existing Developer ID Signing & Notarization Pipeline

- **Type:** Signing/notarization activation & hardware verification (NOT MAS — zero App Sandbox changes, zero nerfing)
- **Contracts:** `packaging.md`, `macos-audio.md`
- **Research / Pre-flight:**
  1. Review the existing signing & notarization pipeline already built in the repo: `scripts/check-mac-signing-identity.js`, `build/mac-sign.js` (including `speakrs-integrity.json` post-sign refresh and outer `.app` re-seal without `--deep`), `scripts/notarize-macos-dmg.sh`, `scripts/verify-macos-packaged-app.sh`, `scripts/verify-macos-installer.sh`, and `.github/workflows/build-release.yml`.
  2. Preserve `package.json` `build.mac.identity: "-"` and `build.mac.notarize: false` so certificate-less local/PR builds continue to ad-hoc sign cleanly.
- **Implementation & Verification:**
  1. Supply Developer ID certificate + `notarytool` credentials exclusively via local environment variables / GitHub Actions secrets (never commit credentials).
  2. Run `npm run build:mac`, `npm run verify:mac:packaged`, and `npm run verify:mac:installer`.
  3. Test on a clean macOS user account: `codesign --verify --deep --strict`, `spctl --assess --type execute`, `xcrun stapler validate`, Gatekeeper launch with no "Open Anyway" warning, Squirrel.Mac `in-app` update mode (`isMacAppDeveloperIdSigned`), CoreAudio tap + mic recording, Parakeet v3 Metal, Speakrs CoreML, and Summaries & Chat (`llama.cpp` Metal).

---

### Task MAC-3: Time-Boxed Mac App Store App Sandbox Feasibility Prototype (No-Nerf Go/No-Go Gate)

- **Type:** Feasibility prototype (isolated from direct DMG build)
- **Contracts:** `packaging.md`, `macos-audio.md`, `local-ai.md`
- **Research / Pre-flight:**
  1. Audit `build/entitlements.mac.plist` and `build/entitlements.mac.inherit.plist`: MAS requires `com.apple.security.app-sandbox = true` and generally rejects `com.apple.security.cs.disable-library-validation`, `allow-unsigned-executable-memory`, and `allow-dyld-environment-variables`.
  2. Audit every bundled Mach-O binary and Python C-extension (`audiocapture-helper`, `speakrs-cli`, `ffmpeg`, bundled `llama-server`/`llama-cli` Metal [`~42.7 MB`], `mlx`, `scipy`, `numpy`, `soxr`, `numba`/`llvmlite`) for Mac App Distribution signing and sandbox inheritance (`com.apple.security.inherit`).
  3. Settle before any submission: FFmpeg without its GPL parts, Python's own App Store patch (`itms-services` in `urllib`), and `com.apple.security.network.server` for the local `llama-server`.
- **Implementation:**
  1. Add isolated `build/entitlements.mas.plist` and `build/entitlements.mas.inherit.plist` plus an experimental MAS prototype target (zero impact on direct DMG).
  2. Bundle `llama.cpp` Metal inside the MAS prototype (`distributionMode = 'store'`, updater disabled, zero runtime executable downloads; model weights only).
  3. Verify container data paths (`~/Library/Containers/com.avanevis.app/...`) and Keychain `safeStorage`.
- **Verification & Strict No-Nerf Go/No-Go Gate:**
  - Test on Apple Silicon macOS 15+: mic recording, system-audio capture (CoreAudio tap + ScreenCaptureKit fallback), Parakeet v3 Metal, Speakrs CoreML, Summaries & Chat, file export/import, and explicit model-weight download.
  - Produce a feature-by-feature pass/fail matrix with exact entitlement/sandbox failure causes.
  - **Decision Rule:** Only proceed to Tasks `MAC-4`–`MAC-6` if all core capabilities survive App Sandbox cleanly. If Apple's sandbox forces cutting system-audio capture, MLX transcription, or Summaries & Chat, record **No-Go** and distribute on macOS via the notarized direct DMG (`MAC-2`) rather than shipping a degraded MAS build.

---

### Task MAC-4: App Store Connect Record, Listing Copy & App Privacy Label *(Gated on `MAC-3` Go)*

- **Type:** Submission preparation (manual portal entry)
- **Deliverable:** Verified field-by-field App Store Connect metadata matching bundle ID `com.avanevis.app` (`<= 30`-char name, subtitle, promotional text, description from `avanevis.com`, keywords, category `Productivity`, Free pricing, 1280×800–2560×1600 screenshots, 1024×1024 icon, support & privacy URLs, age rating, and App Privacy label `Data Not Collected` — noting that MAS mode disables external GitHub update checks).

---

### Task MAC-5: MAS `.pkg` Build, Upload & TestFlight Clean-Mac Verification *(Gated on `MAC-3` Go)*

- **Type:** MAS distribution build & validation
- **Steps:** Configure isolated `mas` target (`.pkg` signed with `Mac App Distribution` + `Mac Installer Distribution`, monotonic build number, `com.avanevis.app`), run local archive/entitlement validation, upload via Transporter / `xcrun altool`, and run full fresh-install TestFlight verification on a clean Mac (permissions, mic + system audio, transcription, Speakrs, Summaries & Chat, model-weight download, quit/relaunch persistence).

---

### Task MAC-6: App Review Notes & Rejection Response Drafts *(Gated on `MAC-3` Go)*

- **Type:** App Review submission package (manual submission/replies)
- **Deliverable:**
  - Concise App Review notes explaining 100% local on-device processing (no account, no server upload), step-by-step sample-audio test walkthrough (including explicit model-weight download size/time and Guideline 2.5.2 data-only weights explanation), Speakrs bundled speaker ID, and justification for every permission/entitlement.
  - Short, factual response drafts prepared for likely review questions: (1) permission purpose strings & entitlements, (2) Guideline 2.5.2 model-weight downloads, (3) triggering recording/transcription without a live call. Cross-check every claim against the exact TestFlight build.
