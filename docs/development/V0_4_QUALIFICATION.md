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
- macOS arm64 CoreML and Linux x86_64 CUDA qualification for Rust `1.100.1` + Speakrs `0.8.1`.
- Representative multi-speaker speech acceptance across supported platforms.
