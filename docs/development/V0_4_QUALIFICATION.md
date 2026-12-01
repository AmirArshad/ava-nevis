# AvaNevis 0.4 Qualification Record

This document records platform qualification results for AvaNevis 0.4.

## Windows x64 CUDA Qualification — Rust `1.100.1` + Speakrs `0.8.1` (`2026-12-01`)

- **Target commit:** `4137892` (`chore(deps): upgrade Rust to 1.100.1 and Speakrs to 0.8.1`)
- **Environment:** Windows x64 with an NVIDIA CUDA-capable discrete GPU (compute capability `8.9`)

### 1. Rust Toolchain, Unit Tests, and Security Audit

- Verified Rust `1.100.1` (`x86_64-pc-windows-msvc`) via `rustup`.
- `native/speakrs-cli`:
  - `cargo test --locked`: **PASS** (`9` unit tests including `windows_dll_search_is_system32_only_and_fails_closed`, plus `1` `npz_compat` integration test).
  - `cargo audit` (`.cargo/audit.toml` `ignore = []`): **PASS** (`117` crate dependencies scanned, `0` vulnerabilities).
- `native/speakrs-cpu-smoke`:
  - `cargo test --locked`: **PASS** (`9` unit tests).
  - `cargo audit`: **PASS** (`73` crate dependencies scanned, `0` vulnerabilities).

### 2. Windows CUDA Probe and DLL-Search Hardening

- `scripts/probe-speakrs-windows-cuda.ps1`: **PASS** (`exit=0`)
  - Verified `speakrs 0.8.1` crate SHA-256 (`0db077f782686a799f8364b1e73ada240a5021257e0ec137f01b6f0be2c7dac8`), CUDA PTX tiers (`cuda-sm75`, `cuda-sm80`, `cuda-sm90`, `cuda-sm120`), absence of `hf-hub`/`ort`/`online`, validation WAV fixture SHA-256 (`1eed9687badcdd0d554638c8229fdb48d5c80e21ed1393c3bb5621f0c83bd998`), all `9` pinned Speakrs 0.8 model files, and live CUDA inference (`exit=0`, `device="cuda"`, `annotationSource="exclusive_speaker_diarization"`, `6` segments).
- **DLL loader audit and PE import inspection:**
  - Inspected `cudakit-cudarc 0.19.10` (`src/loading.rs`) and `cudakit 0.3.0` (`src/identity.rs`), and inspected the PE import tables of both the probe binary and packaged `dist/win-unpacked/resources/bin/speakrs-cli.exe`: zero static CUDA DLL imports and zero delay-load imports (`delay_rva=0, delay_sz=0`).
  - `nvcuda.dll` and `nvml.dll` load exclusively from System32 by full path with `LOAD_LIBRARY_SEARCH_SYSTEM32`; optional library fallbacks (`cudnn64_9.dll`, `cublas64_12/13.dll`, `cublasLt64_12/13.dll`, `nvrtc64_120_0/130_0.dll`) never search CWD or relative `PATH` entries and are unused on driver-only PTX tiers.
- **Decoy-isolated checks under `SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32)`:**
  - Stripped `PATH` to a decoy directory plus System32, unset `CUDA_PATH` and `CUDA_HOME`, and placed non-PE decoy files (`nvcuda.dll`, `cuda.dll`, `nvml.dll`, `cudnn64_9.dll`, `cublas64_12.dll`, `cublasLt64_12.dll`, `nvrtc64_120_0.dll`, `cublas64_13.dll`, `cublasLt64_13.dll`, `nvrtc64_130_0.dll`) in CWD, the decoy `PATH` directory, and beside the executable:
    - Default CUDA inference: **PASS** (`exit=0`, `device="cuda"`, `6` segments).
    - `SPEAKRS_CUDA_FORCE_PTX_JIT=1`: **PASS** (`exit=0`, `device="cuda"`, `6` segments).
    - `SPEAKRS_CUDA_FORCE_LIBRARY=1`: **PASS (fail-closed)** (`exit=1`, `could not load the cuDNN shared library`) without loading any decoy DLL.

### 3. Regression Suite, Unpacked Build, and Packaging Verification

- `npm run test:all`: **PASS** (`exit=0`; JS syntax clean, JS tests `1,417 passed, 0 failed, 6 skipped`, Python tests `1,024 passed, 5 skipped`, Python syntax clean).
- `npm run build:dir`: **PASS** (`exit=0`, unsigned local unpacked build).
- `node scripts/verify-speakrs-packaging.js --packaged`: **PASS** (`exit=0`, `Packaged Speakrs layout OK`).
- `node scripts/verify-speakrs-packaging.js --check-product-modes dist/win-unpacked/resources/bin/speakrs-cli.exe`: **PASS** (`exit=0`, `Product Speakrs CLI rejected CPU and fast modes.`).
- Packaged `speakrs-integrity.json` raw-byte pins:
  - `speakrs-cli.exe`: `90,031,616` bytes, SHA-256 `9dbb84c6faf1f7c75498a8909fedc4d38247f9a5f3de386eeef873e78d64a477`
  - `speakrs-two-speaker-16k.wav`: `455,230` bytes, SHA-256 `1eed9687badcdd0d554638c8229fdb48d5c80e21ed1393c3bb5621f0c83bd998`

### 4. Live Packaged Speakrs CUDA Diarization Smoke

Executed `dist/win-unpacked/resources/bin/speakrs-cli.exe` against `dist/win-unpacked/resources/bin/speakrs-two-speaker-16k.wav` with cleared Hugging Face token env vars (`HF_TOKEN_PATH=NUL`) and isolated `XDG_CONFIG_HOME`:

- Exclusive (`SPEAKRS_EXCLUSIVE=1`, standard env): **PASS** (`exit=0`, `device="cuda"`, `annotationSource="exclusive_speaker_diarization"`, `6` segments, `SPEAKER_00`).
- Exclusive (`SPEAKRS_EXCLUSIVE=1`, decoy-isolated with stripped `PATH` and unset `CUDA_PATH`): **PASS** (`exit=0`, identical `device="cuda"` output).
- Overlap (`SPEAKRS_EXCLUSIVE=0`, decoy-isolated): **PASS** (`exit=0`, `device="cuda"`, `annotationSource="speaker_diarization"`, `6` segments).

### 5. Remaining Open Checks

- Disposable-runner NSIS installer verification (`scripts/verify-windows-installer.ps1`) and Windows Authenticode signing.
- Linux x86_64 CUDA qualification for Rust `1.100.1` + Speakrs `0.8.1` (macOS arm64 CoreML recorded below).
- Representative multi-speaker speech acceptance across supported platforms.

## macOS Apple Silicon (arm64) CoreML Qualification — Rust `1.100.1` + Speakrs `0.8.1` (`2026-12-01`)

- **Target commit:** `4137892` (`chore(deps): upgrade Rust to 1.100.1 and Speakrs to 0.8.1`)
- **Environment:** Apple Silicon (`arm64`), macOS `26.7.3` (`25G342`)

### 1. Rust Toolchain, Unit Tests, and Security Audit

- Verified Rust `1.100.1` (`aarch64-apple-darwin`, `rustc 1.100.1 (20ddd0171 2026-11-25)`, `cargo 1.100.1 (3acc79c0c 2026-11-05)`) via `rustup` and crate `rust-toolchain.toml`.
- Verified `speakrs 0.8.1` crate SHA-256 (`0db077f782686a799f8364b1e73ada240a5021257e0ec137f01b6f0be2c7dac8`) in both `Cargo.lock` files.
- `native/speakrs-cli`:
  - `cargo test --locked`: **PASS** (`8` non-Windows unit tests + `1` `npz_compat` integration test).
  - `cargo audit` and `cargo audit --deny warnings` (`.cargo/audit.toml` `ignore = []`): **PASS** (`117` crate dependencies scanned, `1,593` advisories loaded, `0` vulnerabilities, `0` warnings).
- `native/speakrs-cpu-smoke`:
  - `cargo test --locked`: **PASS** (`8` unit tests).
  - `cargo audit` and `cargo audit --deny warnings`: **PASS** (`73` crate dependencies scanned, `1,593` advisories loaded, `0` vulnerabilities, `0` warnings).

### 2. CoreML Model Pack Alignment (`speakrs 0.8.1` vs `speakrs-pack-spec.js`)

- Audited upstream `speakrs 0.8.1` (`src/models.rs`, `src/models/chunk_ladder.rs`, `src/inference/embedding/native/loaders.rs`, `src/inference/segmentation/native.rs`) against `src/ai-addon/speakrs-pack-spec.js` and `src/ai-addon/speakrs-model-files.json`:
  - Repository and revision match exactly: `avencera/speakrs-models` at `67f963b6a1d94fcd4678948237b3cc8bd69bf1d8`.
  - `required_model_files(ExecutionMode::CoreMl)` matches `coremlPins` 1:1 in paths and order (`67/67` files, `272,600,614` bytes total: `7` PLDA/metadata files, `10` common `.mlmodelc` bundles × `4` leaf files, and `5` `COREML_CHUNK_CONFIGS` `p1s-w{21,36,51,81,111}.mlmodelc` bundles × `4` leaf files; zero missing, zero extra).
  - `wespeaker-voxceleb-resnet34-tail-b64.mlmodelc` is explicitly `AssetRequirement::Optional` in `speakrs 0.8.1` and excluded from required files; zero `.onnx` files are loaded in CoreML mode; `SPEAKRS_ORT_RUNTIME_ARTIFACTS['darwin-arm64']` is empty (`[]`).
  - Verified `67/67` locally installed pinned model files match `coremlPins` byte sizes and SHA-256 digests.

### 3. Regression Suite, Unpacked Build, and Packaging Verification

- `npm run test:all`: **PASS** (`exit=0`; JS syntax clean, JS tests `1,420 passed, 0 failed, 3 skipped`, Python tests `1,023 passed, 6 skipped`, Python syntax clean).
- `npm run build:mac:dir`: **PASS** (`exit=0`, ad-hoc signed local unpacked build, `dist/mac-arm64/AvaNevis.app` `977M`).
- `npm run verify:mac:packaged`: **PASS** (`exit=0`; verified `arm64` `ffmpeg`, `arm64` `speakrs-cli`, Opus encode, MLX imports, `speakrs-cli` codesign/entitlements, no bundled `torch`).
- `node scripts/verify-speakrs-packaging.js --packaged`: **PASS** (`exit=0`, `Packaged Speakrs layout OK`).
- `node scripts/verify-speakrs-packaging.js --check-product-modes dist/mac-arm64/AvaNevis.app/Contents/Resources/bin/speakrs-cli`: **PASS** (`exit=0`, `Product Speakrs CLI rejected CPU and fast modes.`).
- Packaged Mach-O and `speakrs-integrity.json` checks:
  - `speakrs-cli`: `1,391,648` bytes, SHA-256 `00b80e3a989b38fd565fb82d3330e15b453c584879fcd45db8f2ba1d6ca63f8b`
  - `speakrs-two-speaker-16k.wav`: `455,230` bytes, SHA-256 `1eed9687badcdd0d554638c8229fdb48d5c80e21ed1393c3bb5621f0c83bd998`
  - `otool -l`: `LC_BUILD_VERSION` `platform 1` (macOS), `minos 15.0`, `sdk 27.0`.
  - `otool -L`: links only Apple system frameworks (`CoreML`, `ImageIO`, `CoreGraphics`, `CoreVideo`, `Metal`, `Foundation`, `CoreFoundation`) and `/usr/lib/` (`libobjc.A.dylib`, `libiconv.2.dylib`, `libSystem.B.dylib`); zero ONNX Runtime or third-party dylibs.

### 4. Live Packaged Speakrs CoreML Diarization Smoke

Executed `dist/mac-arm64/AvaNevis.app/Contents/Resources/bin/speakrs-cli` with `SPEAKRS_MODE=coreml`, cleared Hugging Face token env vars (`HF_TOKEN_PATH=/dev/null`), isolated `XDG_CONFIG_HOME`, and pinned `67f963b` CoreML models, measured via `/usr/bin/time -l`:

- Validation WAV (`14.22s`), exclusive (`SPEAKRS_EXCLUSIVE=1`, cold): **PASS** (`exit=0`, `device="coreml"`, `annotationSource="exclusive_speaker_diarization"`, `6` segments, `SPEAKER_00`, `0.70s` wall, `195.9 MiB` max RSS, `537.5 MiB` peak memory footprint).
- Validation WAV (`14.22s`), overlap (`SPEAKRS_EXCLUSIVE=0`, warm): **PASS** (`exit=0`, `device="coreml"`, `annotationSource="speaker_diarization"`, `6` segments, `SPEAKER_00`, `0.28s` wall, `178.1 MiB` max RSS, `510.7 MiB` peak memory footprint).
- Multi-speaker local recording (`2m 37.19s`, decoded to 16 kHz mono s16le WAV via bundled `ffmpeg`), exclusive (`SPEAKRS_EXCLUSIVE=1`): **PASS** (`exit=0`, `device="coreml"`, `annotationSource="exclusive_speaker_diarization"`, `28` strictly non-overlapping segments across `4` speakers `SPEAKER_00`–`SPEAKER_03`, `0.98s` wall, `200.7 MiB` max RSS, `1,405.7 MiB` peak memory footprint).
- Same multi-speaker local recording (`2m 37.19s`), overlap (`SPEAKRS_EXCLUSIVE=0`): **PASS** (`exit=0`, `device="coreml"`, `annotationSource="speaker_diarization"`, `39` overlapping segments across `4` speakers `SPEAKER_00`–`SPEAKER_03`, `0.84s` wall, `199.5 MiB` max RSS, `1,372.5 MiB` peak memory footprint).
- Fail-closed auto-only check (`SPEAKRS_NUM_SPEAKERS=2`): **PASS** (`exit=1`, `SPEAKRS_NUM_SPEAKERS is not supported; speakrs 0.8.1 is auto-only`).

### 5. Adjustments and Remaining Open Checks

- **macOS-only code or packaging adjustments needed:** None.
- **Remaining open checks:**
  - Linux x86_64 CUDA qualification for Rust `1.100.1` + Speakrs `0.8.1`.
  - Signed/notarized macOS `.dmg`/`.zip` installer verification (`scripts/verify-macos-installer.sh`) on release/CI with locked `npm ci` (`electron 46.0.0-alpha.15`).

## Open Cross-Platform Qualification Matrix (`v0.4.0`)

After aligning Python `3.13.18+20261124`, Electron `46.0.0-alpha.15`, Rust `1.100.1`, Speakrs `0.8.1`, `mlx-whisper 0.4.3`, `onnxruntime 1.32.0`, `nvidia-cublas-cu12 12.9.2.10`, Parakeet `cp313` locks (`numpy 2.5.5`, `packaging 26.4`), and Pyannote `certifi==2026.11.20`:

| Platform | Qualified so far | Remaining open qualification |
|---|---|---|
| **Windows x64** (`win32/x64`, RTX 4070) | Rust `1.100.1` + Speakrs `0.8.1` CUDA; Python `3.13.18` / `cp313` migration & ABI guards; ONNX Runtime `1.32.0` ETW + Silero VAD; post-`d42a63d` RTX 4070 hardware re-qualification (`windows-cuda12-cp313-v2`, `v1`→`v2` Repair, Parakeet `numpy 2.5.5`/`packaging 26.4`, Pyannote `certifi==2026.11.20` split CUDA, Speakrs CUDA) + hosted Windows CI & unsigned NSIS installer (`b520e32`) | Windows 10 + Authenticode signing (hosted `macos-15` CI jobs in run `46695665705` also remain open after runner queue cancellation) |
| **macOS arm64** (`darwin/arm64`) | Rust `1.100.1` + Speakrs `0.8.1` CoreML at commit `4137892` (prior to Python `3.13` & `mlx-whisper` changes) | Full Python `3.13.18` / `cp313` qualification (`mlx-whisper 0.4.3` Metal transcription + guided Whisper, `macos-metal.lock.json` `cp313` Parakeet, Pyannote `cp313` ABI guard + `certifi==2026.11.20`, Electron `46.0.0-alpha.15`, `npm run build:mac` + `verify:mac:packaged` + `verify:mac:installer`, and `check-build-requirements-closure.py macos` / `qualify-pyannote-runtime.py`) |
| **Linux x86_64** (`linux/x64`, CachyOS RTX 4070 + Omarchy) | Hosted Ubuntu `npm run test:all` + CPU Silero VAD parity (`1.32.0` vs `1.31.1`) + network syscall check + Linux packaging (`b520e32`) | Full Rust `1.100.1` + Speakrs `0.8.1` CUDA qualification (`cargo audit`, `verify-speakrs-packaging.js`, live CUDA diarization), Python `3.13.18` / `cp313`, `linux-cuda.lock.json` (`packaging 26.4`) Parakeet CUDA, managed CUDA 12 `cp311→cp313` ABI guard + live Whisper CUDA, Electron `46.0.0-alpha.15` `safeStorage` (`v11`/`v12`), and `npm run build:linux` + `npm run verify:linux:packaged` |

## Windows x64 RTX 4070 Re-Qualification — Post-`d42a63d` Version Alignment (`2026-12-01`)

- **Target commit:** `b520e32e659662dae72cb2d617b229e60c340f63` (`release/0.4.0`, following `6c31ea4e37deb8aedb29a39efab58e5e5579fd25` with a test-only non-Windows mock order fix in `tests/python/test_transcriber_helpers.py`; production runtime unchanged from `6c31ea4`)
- **Environment:** Windows x64, NVIDIA GeForce RTX 4070 (`12,282 MiB` VRAM, NVIDIA driver `621.40`), bundled Python `3.13.18` (`cp313`)

### 1. Local Automated Checks & Unpacked Build

- `npm run test:all` (`6c31ea4`): **PASS** (`exit=0`; JS syntax clean across `86` files under `src/`, JS tests `1,435 passed, 0 failed, 5 skipped` including `tests/js/cross-platform-version-parity.test.js` `6/6`, Python tests `1,024 passed, 0 failed, 5 skipped`, recursive Python syntax clean); after the test-only edit in `b520e32`, `npm run test:python` (`1,024 passed, 5 skipped`) and a non-Windows `WinDLL`-absent simulation re-passed.
- `.\.venv\Scripts\python.exe scripts/check-build-requirements-closure.py windows`: **PASS** (`exit=0`, `requirements-windows-build.txt`).
- `.\.venv\Scripts\python.exe scripts/agents/validate_setup.py`: **PASS** (`exit=0`).
- `npm run build:dir`: **PASS** (`exit=0`, unsigned unpacked `dist/win-unpacked/AvaNevis.exe`).
- `node scripts/verify-speakrs-packaging.js --packaged` & `--check-product-modes dist/win-unpacked/resources/bin/speakrs-cli.exe`: **PASS** (`exit=0`).

### 2. Packaged Hardware Smoke (`dist/win-unpacked/AvaNevis.exe`, isolated `--user-data-dir`)

- **Fresh profile (`windows-cuda12-cp313-v2` + Parakeet + Speakrs):**
  - **Managed CUDA `v2`:** Baseline `checkCUDA` reported `runtimeUnavailable`; `installGPU` installed `windows-cuda12-cp313-v2` (`nvidia-cublas-cu12==12.9.2.10` + `nvidia-cudnn-cu12==9.10.2.21`), verified all `10/10` pinned DLLs against `src/main-process/windows-cuda.lock.json`, reached `ready`, and Whisper `small` transcribed the `14.22s` speech fixture on `cuda` / `float16`.
  - **Parakeet Windows CUDA:** Setup and `validateTranscriptionEngine` reached `ready`; private runtime verified `numpy==2.5.5` and `packaging==26.4`; `finalizeRecordingTranscription` completed the fixture on `cuda` / `float32` (`parakeet-tdt-0.6b-v2`).
  - **Speakrs CUDA guided transcription:** Setup and `validateDiarizationSetup` reached `ready`; `transcribeAudioWithSpeakers` completed with Speakrs on `cuda` (`exclusive_speaker_diarization`, `6` segments) and Whisper on `cuda` / `float16`.
- **Existing `v1` profile (`v1 → v2` Repair + Pyannote `certifi==2026.11.20` split CUDA):**
  - **Fail-closed `v1` & Repair to `v2`:** Initial `checkCUDA` (`runtimeIntegrityFailed`) and `transcribeAudio` (`WINDOWS_CUDA_UNAVAILABLE`) failed closed on the `windows-cuda12-cp313-v1` pointer with Repair guidance without falling back to CPU or ambient CUDA. `installGPU({ mode: 'repair' })` upgraded `active` cleanly to `windows-cuda12-cp313-v2`, removed the orphaned `v1` generation, restored `ready` and Whisper `cuda` / `float16`, and left all `27` ambient user-site NVIDIA DLLs and all `5` prior `.opus` recording hashes unchanged (`0` mismatches).
  - **Pyannote `certifi==2026.11.20` split guided transcription:** Detected stale `certifi==2026.10.19` while preserving the saved encrypted token; `setupDiarization` reinstalled pinned dependencies (`certifi-2026.11.20.dist-info`), passed `validateDiarizationSetup`, and `transcribeAudioWithSpeakers` with managed CUDA `v2` active completed Pyannote diarization on `cuda` (`6` segments) and Whisper `small` in its separate isolated `cuda` / `float16` process.

### 3. Hosted GitHub Actions CI & NSIS Installer Verification (`b520e32`)

- **Workflow run (`CI - Tests & Validation`, `workflow_dispatch`, `qualify_installers=true`):** [Run 46695665705](https://github.com/AmirArshad/ava-nevis/actions/runs/46695665705)
- **Passed (`10/10` Windows, Ubuntu/Linux, audit, and documentation jobs):**
  - `Test Python Backend (Windows)` (ONNX 1.32.0 ETW + CPU VAD): [Job 142814842675](https://github.com/AmirArshad/ava-nevis/actions/runs/46695665705/job/142814842675) (**PASS**)
  - `Test Electron Frontend & Build Smoke` (unsigned Windows NSIS build + `verify-windows-installer.ps1` install/uninstall): [Job 142814842005](https://github.com/AmirArshad/ava-nevis/actions/runs/46695665705/job/142814842005) (**PASS**)
  - `Test Python Backend and Linux Packaging (Ubuntu)`: [Job 142814842909](https://github.com/AmirArshad/ava-nevis/actions/runs/46695665705/job/142814842909) (**PASS**)
  - `Security audit (pyannote win32-x64 resolved closure)` (`certifi==2026.11.20`): [Job 142814842478](https://github.com/AmirArshad/ava-nevis/actions/runs/46695665705/job/142814842478) (**PASS**)
  - `Security audit (Parakeet locks, bootstrap pip, native catalog)`: [Job 142814842452](https://github.com/AmirArshad/ava-nevis/actions/runs/46695665705/job/142814842452) (**PASS**)
  - `Security audit (windows-python)`: [Job 142814842492](https://github.com/AmirArshad/ava-nevis/actions/runs/46695665705/job/142814842492) (**PASS**)
  - `Security audit (linux-python)`: [Job 142814842689](https://github.com/AmirArshad/ava-nevis/actions/runs/46695665705/job/142814842689) (**PASS**)
  - `Security audit (npm)`: [Job 142814842739](https://github.com/AmirArshad/ava-nevis/actions/runs/46695665705/job/142814842739) (**PASS**)
  - `Security audit (speakrs-cli Cargo.lock)`: [Job 142814842605](https://github.com/AmirArshad/ava-nevis/actions/runs/46695665705/job/142814842605) (**PASS**)
  - `Validate Documentation`: [Job 142814842499](https://github.com/AmirArshad/ava-nevis/actions/runs/46695665705/job/142814842499) (**PASS**)
- **Cancelled in runner queue (pending later rerun):**
  - `Test Python Backend (macOS)` ([Job 142814842559](https://github.com/AmirArshad/ava-nevis/actions/runs/46695665705/job/142814842559)), `Security audit (macos-python)` ([Job 142814842535](https://github.com/AmirArshad/ava-nevis/actions/runs/46695665705/job/142814842535)), and `Security audit (pyannote darwin-arm64 resolved closure)` ([Job 142814842886](https://github.com/AmirArshad/ava-nevis/actions/runs/46695665705/job/142814842886)) timed out waiting for GitHub Actions `macos-15` runners (a subsequent `--failed` rerun was also cancelled at user request).
