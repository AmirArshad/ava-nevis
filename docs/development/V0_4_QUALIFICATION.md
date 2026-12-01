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

*(Update: disposable-runner NSIS verification and Linux x86_64 CUDA Speakrs qualification were subsequently completed; see the [Open Cross-Platform Qualification Matrix (`v0.4.0`)](#open-cross-platform-qualification-matrix-v040) below.)*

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

*(Update: Linux x86_64 CUDA Speakrs qualification was subsequently completed; see the [Open Cross-Platform Qualification Matrix (`v0.4.0`)](#open-cross-platform-qualification-matrix-v040) below.)*

- **macOS-only code or packaging adjustments needed:** None.
- **Remaining open checks:**
  - Linux x86_64 CUDA qualification for Rust `1.100.1` + Speakrs `0.8.1`.
  - Signed/notarized macOS `.dmg`/`.zip` installer verification (`scripts/verify-macos-installer.sh`) on release/CI with locked `npm ci` (`electron 46.0.0-alpha.15`).

## Open Cross-Platform Qualification Matrix (`v0.4.0`)

After aligning Python `3.13.18+20261124`, Electron `46.0.0-alpha.15`, Rust `1.100.1`, Speakrs `0.8.1`, `mlx-whisper 0.4.3`, `onnxruntime 1.32.0`, `nvidia-cublas-cu12 12.9.2.10`, Parakeet `cp313` locks (`numpy 2.5.5`, `packaging 26.4`), and Pyannote `certifi==2026.11.20`:

| Platform | Qualified so far | Remaining open qualification |
|---|---|---|
| **Windows x64** (`win32/x64`, RTX 4070) | Rust `1.100.1` + Speakrs `0.8.1` CUDA; Python `3.13.18` / `cp313` migration & ABI guards; ONNX Runtime `1.32.0` ETW + Silero VAD; post-`d42a63d` RTX 4070 hardware re-qualification (`windows-cuda12-cp313-v2`, `v1`→`v2` Repair, Parakeet `numpy 2.5.5`/`packaging 26.4`, Pyannote `certifi==2026.11.20` split CUDA, Speakrs CUDA) + hosted Windows CI & unsigned NSIS installer (`b520e32`) | Windows 10 + Authenticode signing (hosted `macos-15` CI jobs in run `46695665705` also remain open after runner queue cancellation) |
| **macOS arm64** (`darwin/arm64`) | Full `v0.4.0` qualification on Apple Silicon (`macOS 26.7.3`): `npm run test:all` (with Node 24 `unlinkReparsePoint` fix in `src/main/parakeet-setup.js`), `check-build-requirements-closure.py macos`, `pip-audit`, `parakeet-macos-metal` lock audit, Pyannote `darwin-arm64` resolve + live MPS smoke (`certifi==2026.11.20`), Rust `1.100.1` + Speakrs `0.8.1` (`cargo test --locked` / `cargo audit --deny warnings`), `npm run build:mac` (ad-hoc) + `verify:mac:packaged` + `verify:mac:installer` + `verify-speakrs-packaging.js`, and isolated packaged hardware smoke (mic+desktop `coreaudio_tap`, `mlx-whisper 0.4.3` `mps`/`float16`, Parakeet Metal + `cp311` fail-closed/Repair, Speakrs CoreML guided transcription, Electron `46.0.0-alpha.15` Keychain `safeStorage` + Pyannote `cp311→cp313` ABI guard, `llama.cpp b12631` Metal `gemma-4-e4b` Summary & Chat) | Developer ID signing/notarization, macOS 15 host check, hosted `macos-15` CI rerun (`46695665705` cancelled in runner queue), and live gated Pyannote HF model download (no user HF token on host) |
| **Linux x86_64** (`linux/x64`, CachyOS RTX 4070) | Full `v0.4.0` CachyOS RTX 4070 qualification (`aca5b8f`): Rust `1.100.1` + Speakrs `0.8.1` CUDA (`cargo test --locked`, `cargo audit --deny warnings`, ELF `readelf -d`, live `speakrs-cli` CUDA `SPEAKRS_EXCLUSIVE=1`/`0` + fail-closed `SPEAKRS_NUM_SPEAKERS=2`), `check-build-requirements-closure.py linux`, `pip-audit` (`requirements-linux-build.txt` + `parakeet-linux-cuda` `numpy 2.5.5`/`packaging 26.4`), ONNX `1.32.0` vs `1.31.1` Silero VAD parity, `npm run test:all` (under XWayland), `npm run build:linux` + `verify:linux:packaged` (`--unpacked --appimage --pacman --deb`) + `verify-speakrs-packaging.js`, and isolated AppImage hardware smoke (non-FUSE2 `--appimage-help`, Electron `46.0.0-alpha.15` `safeStorage` `v10` reject / `v11` `gnome_libsecret`, Wayland+PipeWire capture, CPU/CUDA Whisper, `cp311` fail-closed/Repair, Uninstall->CPU, Parakeet CUDA, Speakrs CUDA guided transcription, `llama.cpp b12631` CUDA 12.8 `gemma-4-e4b` Summary & Chat) + hosted Ubuntu `b520e32` `--check-network` | Local `strace` `--check-network` check (`strace` not installed on CachyOS host; passed on hosted Ubuntu `b520e32`), and representative multi-speaker speech acceptance |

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

## macOS Apple Silicon (arm64) Qualification — v0.4.0 Upgrades (`2026-12-01`)

- **Target commit:** `release/0.4.0` (base `afa5272` plus the `unlinkReparsePoint` fix in `src/main/parakeet-setup.js`, which tries `unlinkSync` before `rmdirSync`/`rmSync` so Node `24.13.0` on macOS unlinks POSIX directory symlinks cleanly instead of throwing `ERR_FS_EISDIR`).
- **Environment:** Apple Silicon (`arm64`), macOS `26.7.3` (`25G342`), `48.0 GiB` (`51,539,607,552` bytes) unified memory, Node `v24.13.0` (`npm 11.6.2`), Electron `46.0.0-alpha.15`, Rust `1.100.1` (`aarch64-apple-darwin`), `cargo-audit 0.22.2`, Python `3.13.18` (`cp313` `.venv` with `mlx-whisper==0.4.3`, `numpy==2.5.5`, `packaging==26.4`, `certifi==2026.11.20`, `pip-audit==2.10.1`).

### 1. Automated & Supply-Chain Gates

- `node --test tests/js/parakeet-setup.test.js` (post-`unlinkReparsePoint` fix): **PASS** (`26 passed, 0 failed`).
- `npm run test:all` (post-fix): **PASS** (`exit=0`; JS syntax clean across `86` files under `src/`, JS tests `1,435 passed, 0 failed, 5 skipped` out of `1,440`, Python tests `1,024 passed, 0 failed, 5 skipped`, recursive Python syntax clean under `backend/`).
- `.venv/bin/python scripts/check-build-requirements-closure.py macos`: **PASS** (`exit=0`, `ok requirements-macos-build.txt`).
- `.venv/bin/python -m pip_audit -r requirements-macos-build.txt`: **PASS** (`exit=0`, `No known vulnerabilities found`).
- `node scripts/extract-dependency-inventory.js --inventory parakeet-macos-metal` + `.venv/bin/python scripts/pip_audit_inventory.py`: **PASS** (`exit=0`, `53` wheels in `build/parakeet/macos-metal.lock.json` including `mlx==0.32.5`, `mlx-metal==0.32.5`, `numpy==2.5.5`, `packaging==26.4`, `parakeet-mlx==0.5.2`; `0 pip-audit finding(s)`).
- `.venv/bin/python scripts/qualify-pyannote-runtime.py --resolve-only --platform-key darwin-arm64`: **PASS** (`exit=0`, `94` distributions including `pyannote.audio==4.0.7`, `torch==2.13.0`, `torchaudio==2.11.0`, `torchcodec==0.16.0`, `certifi==2026.11.20`; `0 pip-audit finding(s)`).
- `.venv/bin/python scripts/qualify-pyannote-runtime.py --platform-key darwin-arm64` (isolated live MPS smoke): **PASS** (`exit=0`, `94` distributions, `0 pip-audit finding(s)`, `torch: "2.13.0"`, `torchaudio: "2.11.0"`, `torchcodec: "0.16.0"`, `pyannote.audio: "4.0.7"`, `device: "mps"`, `kaldi_fbank_shape: [298, 80]`, `embedding_shape: [2, 256]`, `embedding_finite: true`).
- `native/speakrs-cli`: `cargo test --locked` (**PASS**, `8` unit + `1` integration) and `cargo audit --deny warnings` (**PASS**, `117` crates, `1,594` advisories, `0` vulnerabilities, `0` warnings).
- `native/speakrs-cpu-smoke`: `cargo test --locked` (**PASS**, `8` unit) and `cargo audit --deny warnings` (**PASS**, `73` crates, `1,594` advisories, `0` vulnerabilities, `0` warnings).

### 2. Packaged `.app` & `.dmg` Build and Verification

- `npm run build:mac`: **PASS** (`exit=0`, ad-hoc identity `"-"`; `dist/mac-arm64/AvaNevis.app` `972M`, `dist/AvaNevis-Setup-0.3.2.dmg` `946M`, `dist/AvaNevis-Setup-0.3.2.zip` `913M`).
- `npm run verify:mac:packaged`: **PASS** (`exit=0`, `codesign --verify --deep --strict`, `LSMinimumSystemVersion = 15.0`, `arm64` `ffmpeg`, `arm64` `speakrs-cli`, Opus encode, MLX imports, `speakrs-cli` & `audiocapture-helper` codesign/entitlements).
- `npm run verify:mac:installer`: **PASS** (`exit=0`, `hdiutil verify`, `verifyMacUpdateMetadata`, read-only `.dmg` mount + `verify-macos-packaged-app.sh` passed; DMG `.app` `935M`, `python` `624M`, `ffmpeg` `32M`).
- `node scripts/verify-speakrs-packaging.js --packaged` & `--check-product-modes dist/mac-arm64/AvaNevis.app/Contents/Resources/bin/speakrs-cli`: **PASS** (`exit=0`).
- Packaged bundle checks:
  - `AvaNevis.app/Contents/Resources/python/bin/python3 --version`: `Python 3.13.18`; `site-packages/torch` pruned.
  - Bundled Python (`PYTHONDONTWRITEBYTECODE=1 PYTHONNOUSERSITE=1`) imported `mlx_whisper==0.4.3`, `numpy==2.5.5`, `packaging==26.4`, `certifi==2026.11.20`, and `transcription.mlx_whisper_transcriber` cleanly; `codesign --verify --deep --strict` remained valid.
  - `speakrs-cli`: `Mach-O 64-bit executable arm64`, `minos 15.0`, `sdk 27.0`, `1,391,648` bytes, SHA-256 `00b80e3a989b38fd565fb82d3330e15b453c584879fcd45db8f2ba1d6ca63f8b`, linking only Apple system frameworks and `/usr/lib/*`; `speakrs-two-speaker-16k.wav`: `455,230` bytes, SHA-256 `1eed9687badcdd0d554638c8229fdb48d5c80e21ed1393c3bb5621f0c83bd998`.

### 3. Packaged Hardware Smoke (`dist/mac-arm64/AvaNevis.app`, isolated `--user-data-dir`)

- **Mic + desktop capture & offline `mlx-whisper` Metal `float16`:** Recorded `MacBook Pro Microphone` + `System Audio (ScreenCaptureKit)` while playing `tests/fixtures/speakrs-two-speaker-16k.wav` via `afplay` (`15.75s`, `helperCaptureBackend: "coreaudio_tap"`, `1,484` chunks / `759,808` samples / `6,078,464` helper bytes, `peakLevel: 0.7321`, `0` dropped chunks). `mlx-whisper 0.4.3` transcribed offline on `mps` / `float16` (`transcriptionStatus: "completed"`), generating timestamped Markdown (`**[00:00 - 00:14]**`) and `.captions.json` (`5` segment-precision cues, `captionsEngine: "mlx-whisper"`).
- **Parakeet Metal (`parakeet-mlx 0.5.2`), `cp311` fail-closed ABI guard -> Repair -> Ready:** Setup reached `ready` (`parakeet-mlx-metal-v1`, lock `cc3a4bbb767a22e1d61764f0b2e2e469d5381a464d51457bb76ecdec23f44227`); transcribed the `14.22s` fixture on `mps` / `float32` (`6` word-precision cues). Inserting a real `_cffi_backend.cpython-311-darwin.so` into the active runtime directory caused `getTranscriptionEngineStatus` (`status: "repair-required"`, `code: "PARAKEET_ARTIFACT_INVALID"`, `abiMismatch: true`, `foundPythonAbis: ["cp311"]`, `expectedPythonAbi: "cp313"`) and Parakeet compute (`transcriptionStatus: "failed"`, `transcriptionError: "PARAKEET_ARTIFACT_INVALID"`) to fail closed. `setupTranscriptionEngine({ engine: 'parakeet', operation: 'repair' })` removed the foreign `.so`, returned `ready`, and `retryTranscription` succeeded while preserving all prior `.opus` SHA-256 digests.
- **Speakrs CoreML guided transcription:** `setupDiarization({ engine: 'speakrs' })` and `validateDiarizationSetup()` passed (`ready`, `67/67` pinned `67f963b` CoreML files); `transcribeAudioWithSpeakers` completed with `model: "speakrs-community1-vbx"`, `device: "coreml"`, `annotationSource: "exclusive_speaker_diarization"`, `6` speaker segments (`speakerCount: 1`), `4` caption cues, and Whisper `metal` / `float16`.
- **Electron `46.0.0-alpha.15` Keychain `safeStorage` & Pyannote `cp311 -> cp313` ABI check:** `tests/fixtures/electron/token-migration-smoke.js` passed `async-roundtrip`, `async-write`, and `restart` (`electron: "46.0.0-alpha.15"`, `available: true`, `protectedByAppPolicy: true`, `roundTrip: true`, `format: "v10"`). Packaged `storeDiarizationToken` persisted across app restart on the isolated profile (`hasToken: true`); seeding a `cp311` Pyannote dependency tree under `ai-addons/dependencies/diarization/pyannote-audio-4.0.7-darwin-arm64-mps/site-packages` with real `_cffi_backend.cpython-311-darwin.so` and `install.json` (`pythonAbi: "cp311"`) triggered `status: "error"` with `cp311 -> cp313` reinstall guidance while keeping `tokenStatus.hasToken: true`, followed by clean token deletion (`hasToken: false`). Live gated `pyannote/speaker-diarization-community-1` HF download was not exercised because no user HF token is stored on this host.
- **Summaries & Chat (`llama.cpp b12631` Metal):**
  - `gemma-4-e4b` (`llama-cpp-b12631-darwin-arm64-metal`): `getAiAddonStatus({ checkDevice: true })` reported `likely_fits` (`51.5 GB` unified memory); `setupSummaryModel` and `validateSummaryModel` reached `ready` (`shaMatch: "match"`); `generateSummary` wrote `.summary.md` and `.summary.json` (`Model: Gemma 4 E4B`); grounded `askHistory` (`direct_full`) answered via loopback `llama-server` with verified `[E1]` citation (`status: "answered"`, `citations: 1`); general `askHistory` (`scope.type: "none"`) answered with `0` citations; `unloadHistoryQaModel()` unloaded cleanly (`status: "unloaded"`).
  - Additional `b12631` model checks on the 15s (`~38`-word) fixture: `bonsai-2-9b-q2-0` passed `setupSummaryModel` + 32k `validateSummaryModel` (`ready`) and failed closed on `generateSummary` at `summary_language.py` (`Summary language mismatch or indeterminate result`), while `ministral-3-14b` passed `setupSummaryModel`, `validateSummaryModel`, and `generateSummary` (`Model: Ministral 3 14B`) and failed closed in grounded `askHistory` at `citation_verifier.py` (`missing_citations`).
- **Host preservation:** Confirmed zero leftover `AvaNevis` / `audiocapture-helper` / `llama-server` processes and verified real `~/Library/Application Support/AvaNevis/recordings/meetings.json` SHA-256 (`83acf49d652e6a7b9b80ae2935c6097f9158c0c291d2c9fddf57729451044dd2`) and `150` entries remained untouched.

## Linux x86_64 (CachyOS RTX 4070) Qualification — v0.4.0 Upgrades (`2026-12-01`)

- **Target commit:** `aca5b8f` (`release/0.4.0`)
- **Environment:** CachyOS Linux (`7.3.7-1-cachyos`, `x86_64`), Hyprland/Wayland (`WAYLAND_DISPLAY=wayland-1`) + PipeWire `1.6.12`, `gnome-keyring-daemon` (`org.freedesktop.secrets`), NVIDIA GeForce RTX 4070 (`12,282 MiB` VRAM, NVIDIA driver `620.73.04`, compute capability `8.9`), Node `v24.23.0` (`npm 11.21.3`), Electron `46.0.0-alpha.15`, Rust `1.100.1` (`x86_64-unknown-linux-gnu`), `cargo-audit 0.22.2`, `.venv` Python `3.13.15` (`onnxruntime==1.32.0`, `numpy==2.5.5`, `packaging==26.4`, `certifi==2026.11.20`, `pip-audit==2.10.1`), `ar`/`tar`/`zstd`/`fakeroot`.

### 1. Rust `1.100.1`, Speakrs `0.8.1` CUDA, and Automated Supply-Chain / ONNX Gates

- `native/speakrs-cli`:
  - `cargo test --locked`: **PASS** (`8` non-Windows unit tests + `1` `npz_compat` integration test).
  - `cargo audit --deny warnings`: **PASS** (`117` crate dependencies scanned, `1,594` advisories loaded, `0` vulnerabilities, `0` warnings).
  - `cargo build --release --locked --target x86_64-unknown-linux-gnu`: **PASS**; `file` reported `ELF 64-bit LSB pie executable, x86-64, version 1 (SYSV), dynamically linked, interpreter /lib64/ld-linux-x86-64.so.2, for GNU/Linux 6.1.0, stripped`; `readelf -d` showed `NEEDED` limited to `libgcc_s.so.1`, `libm.so.6`, `libc.so.6` (zero static CUDA or ORT dependencies).
  - `node scripts/verify-speakrs-packaging.js` & `--check-product-modes native/speakrs-cli/target/x86_64-unknown-linux-gnu/release/speakrs-cli`: **PASS** (`Speakrs catalog pins are complete.`, `Product Speakrs CLI rejected CPU and fast modes.`).
  - Verified `speakrs 0.8.1` crate SHA-256 (`0db077f782686a799f8364b1e73ada240a5021257e0ec137f01b6f0be2c7dac8`) in both `Cargo.lock` files and `9/9` `cudaPins` in `src/ai-addon/speakrs-model-files.json` matching upstream `speakrs-0.8.1/src/models.rs`.
- `native/speakrs-cpu-smoke`:
  - `cargo test --locked`: **PASS** (`8` unit tests).
  - `cargo audit --deny warnings`: **PASS** (`73` crate dependencies scanned, `1,594` advisories loaded, `0` vulnerabilities, `0` warnings).
- `.venv/bin/python scripts/check-build-requirements-closure.py linux`: **PASS** (`ok requirements-linux-build.txt`).
- `.venv/bin/python -m pip_audit -r requirements-linux-build.txt`: **PASS** (`No known vulnerabilities found`).
- `node scripts/extract-dependency-inventory.js --inventory parakeet-linux-cuda --out /tmp/parakeet-linux.txt` + `.venv/bin/python scripts/pip_audit_inventory.py /tmp/parakeet-linux.txt`: **PASS** (`0 pip-audit finding(s)`, pins `numpy==2.5.5` and `packaging==26.4`).
- `.venv/bin/python scripts/qualify-onnx-vad.py --baseline-site-packages /tmp/ort-base` (`onnxruntime==1.31.1` vs `1.32.0`): **PASS** (`{"baseline": "1.31.1", "candidate": "1.32.0", "telemetry_opt_out": "1", "speech_segments": 1, "network_checked": false, "probabilities_match": true, "boundaries_match": true, "silence_empty": true}`). Local `--check-network` was skipped because `strace` is not installed on the host (`sudo` required); hosted Ubuntu CI (`b520e32`) already passed `--check-network`.
- `WAYLAND_DISPLAY= npm run test:all` (XWayland): **PASS** (`exit=0`; JS syntax clean, JS tests `1,437 passed, 0 failed, 3 skipped` out of `1,440`, Python tests `1,026 passed, 0 failed, 3 skipped`, Python syntax clean). Under live Hyprland native Wayland tiling, `tests/js/history-detail-interaction.test.js` synthetic CDP `:hover` raced with compositor focus/tiling; under XWayland (`WAYLAND_DISPLAY=`), it passed (`383 ms`).
- `.venv/bin/python scripts/agents/validate_setup.py`: **PASS** (`exit=0`).

### 2. Linux Build & Packaging Verification

- `npm run build:linux`: **PASS** (`exit=0`; `dist/AvaNevis-Setup-0.3.2.AppImage` `380M`, `dist/AvaNevis-Setup-0.3.2.pkg.tar.zst` `344M`, `dist/AvaNevis-Setup-0.3.2.deb` `284M`, `dist/latest-linux.yml` `698 B`).
- `npm run verify:linux:packaged -- --unpacked --appimage --pacman --deb`: **PASS** (`exit=0`; verified bundled Python `>= 3.13.18`, `onnxruntime == 1.32.0`, static-PIE AppImage without FUSE2, `pacman` `.PKGINFO` depends, and `deb` control depends via `ar`+`tar`).
- `node scripts/verify-speakrs-packaging.js --packaged` & `--check-product-modes dist/linux-unpacked/resources/bin/speakrs-cli`: **PASS** (`exit=0`; `speakrs-cli` `89,758,488` bytes, SHA-256 `60f84e0a5a58627efa5fd176d400cc59df6640aa7675abff8ee80101aab156ff`; `speakrs-two-speaker-16k.wav` `455,230` bytes, SHA-256 `1eed9687badcdd0d554638c8229fdb48d5c80e21ed1393c3bb5621f0c83bd998`).
- `dist/linux-unpacked/resources/python/bin/python3 --version`: `Python 3.13.18`.

### 3. Packaged Functional & Hardware Smoke (`AvaNevis-Setup-0.3.2.AppImage`, isolated `--user-data-dir`)

- **Non-FUSE2 AppImage & Electron `46.0.0-alpha.15` `safeStorage`:**
  - `dist/AvaNevis-Setup-0.3.2.AppImage --appimage-help`: **PASS** (`exit=0`, zero `libfuse.so.2` dependency; `file -b`: `ELF 64-bit LSB pie executable, x86-64, static-pie linked`).
  - `tests/fixtures/electron/token-migration-smoke.js` (`electron 46.0.0-alpha.15`): `password-store=basic` -> `format: "v10"`, `protectedByAppPolicy: false`; `gnome-libsecret` with nonexistent DBus socket -> `format: "v10"`, `protectedByAppPolicy: false`; live `gnome_libsecret` (`async-roundtrip`, `async-write`, `restart`) -> `available: true`, `protectedByAppPolicy: true`, `roundTrip: true`, `format: "v11"`.
- **Wayland + PipeWire capture & CPU `faster-whisper`:**
  - Launched `dist/AvaNevis-Setup-0.3.2.AppImage --user-data-dir=<isolated-profile>` on Hyprland/Wayland + PipeWire `1.6.12`; `getAudioDevices()` returned opaque `pulse-source:*` / `pulse-monitor:*` IDs; `checkGPU()` detected `NVIDIA GeForce RTX 4070`; baseline `checkCUDA()` reported `installed: false` (`missingLibraries`).
  - Recorded `tests/fixtures/speakrs-two-speaker-16k.wav` live via PipeWire (`mic-and-desktop` + `paplay`) into `meeting_20261201_183325.opus` (`230,619` bytes, SHA-256 `e1f674a972f8bdafd41a7277730e55d712892702aa4486f8497bf01b2a229bfb`) and transcribed offline with Whisper `small` on `cpu` / `int8` (`transcriptionStatus: "completed"`, `.captions.json` written).
- **Managed CUDA 12 install (`nvidia-cublas-cu12==12.9.2.10` + `nvidia-cudnn-cu12==9.22.0.52`), `cp311` fail-closed -> Repair -> CUDA `float16`, Uninstall -> CPU:**
  - `installGPU()` installed managed CUDA 12 (`statusCode: "ready"`, RTX 4070 `computeCapability: "8.9"`, driver `620.73.04`); Whisper `small` transcribed on `cuda` / `float16`.
  - Injecting real `_crypt.cpython-311-x86_64-linux-gnu.so` into `ai-addons/cuda/python/nvidia/cublas/lib/` caused `checkCUDA()` (`statusCode: "runtimeIntegrityFailed"`) and `retryTranscription()` to fail closed without CPU fallback. `installGPU({ mode: 'repair' })` removed the foreign `.so`, restored `ready`, and `retryTranscription()` succeeded on `cuda` / `float16`.
  - `uninstallGPU()` removed the managed CUDA tree (`installed: false`, `managedRuntimePresent: false`) and `retryTranscription()` cleanly returned to `cpu` / `int8`; `meeting_20261201_183325.opus` SHA-256 remained `e1f674a972f8bdafd41a7277730e55d712892702aa4486f8497bf01b2a229bfb`.
- **Parakeet Linux CUDA (`linux-cuda.lock.json`):**
  - `setupTranscriptionEngine({ engine: 'parakeet' })` & `validateTranscriptionEngine({ engine: 'parakeet' })` reached `ready` (`parakeet-onnx-linux-cuda-v1`, lock `1cbf7c610537f397aa948ea242e88ddc270d9615f6fcc53d990ea26386595429`, `numpy-2.5.5`, `packaging-26.4`, `onnxruntime_gpu-1.23.2`); `finalizeRecordingTranscription` completed on `cuda` / `float32` (`parakeet-tdt-0.6b-v2`, `.captions.json` written).
- **Speakrs `0.8.1` CUDA guided transcription & live packaged CLI smoke:**
  - `setupDiarization({ engine: 'speakrs' })` & `validateDiarizationSetup()` verified `9/9` pinned `67f963b` CUDA files; `transcribeAudioWithSpeakers` completed with `model: "speakrs-community1-vbx"`, `diarization.device: "cuda"`, `annotationSource: "exclusive_speaker_diarization"`, `6` speaker segments, `5` caption cues, and Whisper `cuda` / `float16`.
  - Direct `dist/linux-unpacked/resources/bin/speakrs-cli` against `dist/linux-unpacked/resources/bin/speakrs-two-speaker-16k.wav` with cleared HF env (`HF_TOKEN_PATH=/dev/null`) and contained `LD_LIBRARY_PATH` (`ai-addons/cuda/python/nvidia/cublas/lib` + `cudnn/lib` + `/usr/lib:/usr/lib64:/usr/lib/x86_64-linux-gnu`):
    - `SPEAKRS_EXCLUSIVE=1`: **PASS** (`exit=0`, `device="cuda"`, `annotationSource="exclusive_speaker_diarization"`, `6` segments).
    - `SPEAKRS_EXCLUSIVE=0`: **PASS** (`exit=0`, `device="cuda"`, `annotationSource="speaker_diarization"`, `6` segments).
    - `SPEAKRS_NUM_SPEAKERS=2`: **PASS (fail-closed)** (`exit=1`, `SPEAKRS_NUM_SPEAKERS is not supported; speakrs 0.8.1 is auto-only`).
- **Summaries & Chat (`llama.cpp b12631` CUDA 12.8):**
  - `setupSummaryModel({ modelId: 'gemma-4-e4b' })` & `validateSummaryModel({ modelId: 'gemma-4-e4b' })` reached `ready`; `generateSummary` wrote `.summary.md` (`1,013` bytes, `Model: Gemma 4 E4B`) and `.summary.json` (`1,893` bytes); grounded `askHistory` (`direct_full`) answered via loopback `llama-server` with `[E1]` citation (`status: "answered"`, `citations: 1`); general `askHistory` answered with `0` citations; `unloadHistoryQaModel()` unloaded cleanly (`status: "unloaded"`).
- **Host preservation:** Confirmed zero leftover `AvaNevis` / `llama-server` / `speakrs-cli` processes and verified real `~/.config/avanevis/recordings/meetings.json` SHA-256 (`ac83cabebaaa046e821270c4ffcd8ec286282c381251b7278bbe9eb29f9f958e`) and `13` entries remained untouched.

## Pre-Release Review Hardening & Release Cut Verification (`2026-12-01`)

- **Hardening commit:** `27f029b` (`fix(release): harden guided cancel, Windows env isolation, and Speakrs verifier`, landed after `afa5272`, `aca5b8f`, and `a4ab98c`), followed by the `0.3.2 -> 0.4.0` release-cut prep on `release/0.4.0` (`package.json`, `package-lock.json`, `docs/releases/v0.4.0.md`, `THIRD_PARTY_NOTICES.md`, `README.md`, `docs/README.md`, `docs/guides/AUR_PACKAGE_GUIDE.md`, `docs/guides/MACOS_FEATURE_COMPATIBILITY.md`, `docs/development/LOCAL_AI_MODEL_CATALOG.md`, `docs/development/contracts/local-ai.md`, `docs/development/contracts/packaging.md`, `docs/development/V0_4_QUALIFICATION.md`, and `todo.md`).
- **CachyOS Linux verification (post-`27f029b` + release-cut edits):**
  - `WAYLAND_DISPLAY= npm run test:all`: **PASS** (`exit=0`; JS syntax clean, JS tests `1,440 passed, 0 failed, 3 skipped` out of `1,443`, Python tests `1,026 passed, 0 failed, 3 skipped`, recursive Python syntax clean under `backend/`).
  - Targeted JS tests (`legal-notices.test.js`, `updater.test.js`, `linux-packaging.test.js`, `cross-platform-version-parity.test.js`, `speakrs-packaging.test.js`, `transcription-service-admission.test.js`, `windows-cuda-runtime.test.js`): **PASS** (`122 passed, 0 failed`).
  - `npm run legal:release-assets`: **PASS** (`exit=0`; verified `ffmpeg-8.1.2.tar.xz` and staged `release-legal/avanevis-legal-0.4.0.zip` and `release-legal/legal/THIRD_PARTY_NOTICES.md`).
  - `python3.13 scripts/agents/validate_setup.py`: **PASS** (`exit=0`).
- **Scope note:** Post-`27f029b` Windows and macOS hardware smoke runs were not re-executed; `27f029b` is covered on CachyOS by the full cross-platform JS/Python unit and behavioral suite above (including the new tests in `tests/js/speakrs-packaging.test.js`, `tests/js/transcription-service-admission.test.js`, and `tests/js/windows-cuda-runtime.test.js`).
