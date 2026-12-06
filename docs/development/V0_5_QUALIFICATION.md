# AvaNevis 0.5.0 Qualification Record

This document records platform qualification results on `release/0.5.0` prior to the final `0.5.0` version cut (`package.json` remains `0.4.1` until cross-platform release cut).

## Slice 3 workflow baseline and inventory

The baseline is the first attempt of each 2026-12-02 run at `a56b376`. Durations are elapsed minutes and seconds from each job's GitHub Actions start and completion timestamps. All listed jobs succeeded. Parallel job times can overlap.

**[CI run 46867896668](https://github.com/AmirArshad/ava-nevis/actions/runs/46867896668)**

- Backend and packaging: Windows Python `2:22`, macOS Python and packaging `10:39`, Windows frontend and build smoke `4:54`, Ubuntu Python and Linux packaging `8:39`.
- Dependency audits: npm `0:14`, Windows Python `0:45`, macOS Python `0:22`, Linux Python `0:20`, Speakrs Cargo locks `2:11`, Parakeet locks/bootstrap pip/native catalog `0:25`.
- Documentation `0:34`. The historical Pyannote closure jobs ran for `1:12` on Windows and `0:33` on macOS, before the release branch retired them.

**[Release run 46868336855](https://github.com/AmirArshad/ava-nevis/actions/runs/46868336855)**

- Verify Speakrs release artifact checksums `0:13` and stage and verify release legal assets `0:25`.
- Build installers: Windows `5:35`, macOS `12:17`, Linux `6:44`.
- Publish GitHub Release `2:05`.
- The published baseline contains twelve installer and updater assets and three legal assets. [v0.4.1 release assets](https://github.com/AmirArshad/ava-nevis/releases/tag/v0.4.1)

### Updated job and cache inventory

- CI covers pushes to and PRs targeting `release/*`. It retains Windows and macOS backend jobs, the Windows frontend/build smoke, Ubuntu backend/packaging, documentation, and the npm, Python, Cargo, and optional-runtime audits with their existing schedules and Dependabot conditions.
- The Windows and macOS backend pip keys use their respective platform requirements, platform build requirements, and shared development requirements. The audit jobs cache pip downloads for pinned `pip-audit==2.10.1`. The Cargo audit job caches its executable by OS, architecture, and version and checks the executable's version before reuse.
- CI's three packaging hosts and the direct release build matrix cache SHA-256-verified archives by OS, architecture, and download manifest. Both macOS packaging jobs cache the Swift helper's incremental build using a key derived from its sources and Swift toolchain. The direct release keeps its separate Speakrs verification download cache.
- Existing npm and Cargo caches remain in the packaging jobs that use them. CI also retains the Linux backend pip cache and the three packaging hosts' separate Speakrs CPU smoke caches.
- CI's Windows frontend job and the direct release workflow run offline MSIX asset verification. The standalone Store manifest, bundled runtime, and exact MSIX artifact checks remain part of the Store qualification flow.
- The direct release matrix produces twelve installer and updater assets: Windows `.exe`, its blockmap, and `latest.yml`; macOS `.dmg` and `.zip`, their blockmaps, and `latest-mac.yml`; Linux `.AppImage`, `.pkg.tar.zst`, `.deb`, and `latest-linux.yml`. The legal staging job supplies the FFmpeg source archive, third-party notices, and versioned legal ZIP. Signing enforcement, macOS notarization and stapling, and the separate Speakrs verification job remain release gates.

When a restored build-download cache contains a missing or corrupt archive, resource preparation fetches and verifies a fresh copy on the runner. An exact-key hit leaves the hosted cache unchanged because GitHub Actions caches are immutable. If subsequent runs repeatedly download the same archive, delete the affected cache entry for the matching key and ref in the repository's Actions cache settings. A successful run on that ref can then repopulate the same key with verified archives. [GitHub Actions cache hits and misses](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#cache-hits-and-misses)

Post-change runner timings and cache hit rates require hosted runs. The local regression suite and offline asset verification leave signed installer, native hardware, clean-VM, and portal acceptance open.

## Windows x64 Qualification — Wave 1 & Store MSIX (`2026-12-06`)

- **Base branch / starting commit:** `release/0.5.0` at `0f7fb8c`, plus Windows-host fixes on `release/0.5.0` (`parseNvidiaSmiMaxCuda` `CUDA UMD Version` support in `src/main-process/system-cuda-detector.js`, Store `ctranslate2/cudnn64_9.dll` pruning + exact-path `nvidia_dll_loader.py` SHA-256 check in `scripts/build-msix.js`, and test fixes in `tests/js/system-cuda-detector.test.js`, `tests/js/ai-addon-setup.test.js`, and `tests/js/msix-packaging.test.js`).
- **Environment:** Windows 11 x64 (`Windows NT 10.0.26300.0`), NVIDIA GeForce RTX 4070 (`Driver Version: 621.47`, `CUDA UMD Version: 13.5`), NVIDIA CUDA `13.5` Toolkit installed (no CUDA `12.x` Toolkit and no cuDNN `9` installed on host), Node `v22.15.0` (`npm 10.9.2`), Electron `46.0.0-alpha.15`, Python `3.13.17` (`.venv`) / bundled standalone Python `3.13.18+20261201`, Rust `1.100.1` (`x86_64-pc-windows-msvc`), `cargo-audit 0.22.2`, Windows SDK `10.0.19041.0`.

### 1. Automated Regression, Supply-Chain, Rust & Legal Gates

- `npm run test:all`: **PASS** (`exit=0`)
  - `test:syntax`: `91` JavaScript files checked under `src/`.
  - `test:js`: `1,448` tests (`1,443 passed, 0 failed, 0 cancelled, 5 skipped`).
  - `test:python`: `1,016 passed, 5 skipped`.
  - `test:python-syntax`: recursive check under `backend/` clean.
- `py -3.13 scripts/agents/validate_setup.py`: **PASS** (`exit=0`, `18` canonical skills validated).
- `py -3.13 scripts/check-build-requirements-closure.py windows`: **PASS** (`exit=0`, `ok requirements-windows-build.txt`).
- `npm audit --omit=dev`: **PASS** (`exit=0`, `0` vulnerabilities).
- `native/speakrs-cli`:
  - `cargo +1.100.1 test --locked`: **PASS** (`10` passed: `9` unit + `1` integration `npz_compat`).
  - `cargo audit --deny warnings`: **PASS** (`118` crate dependencies scanned against `1,617` advisories, `0` vulnerabilities, `0` warnings).
- `native/speakrs-cpu-smoke`:
  - `cargo +1.100.1 test --locked`: **PASS** (`9` unit tests passed).
  - `cargo audit --deny warnings`: **PASS** (`73` crate dependencies scanned against `1,617` advisories, `0` vulnerabilities, `0` warnings).
- `npm run legal:sbom` & `npm run legal:release-assets`: **PASS** (`exit=0`, `68` direct Python pins, `ffmpeg-8.1.2.tar.xz` SHA-256 `464beb5e7bf0c311e68b45ae2f04e9cc2af88851abb4082231742a74d97b524c` verified).
- `scripts/probe-speakrs-windows-cuda.ps1`: **PASS** (`exit=0`, CUDA PTX tiers present, no `hf-hub`/`ort`/`online`, `9/9` Speakrs model files verified, `inference_device=cuda`, `segments=6`, `speakers=1`).

### 2. Direct Windows Build (`dist/win-unpacked` & NSIS)

- `npm run build` (unsigned local build, `package.json` `build.win.target` strictly `nsis`): **PASS** (`exit=0`).
  - Installer artifact: `dist/AvaNevis-Setup-0.4.1.exe` (`272,188,943` bytes, SHA-256 `7f64d6a3e46d33e52b0b1721037f9b71d4c5c0f41166ac41a559d5280e7ba55c`).
- `node scripts/verify-speakrs-packaging.js --packaged` & `--check-product-modes dist/win-unpacked/resources/bin/speakrs-cli.exe`: **PASS** (`exit=0`).
  - `speakrs-cli.exe`: `90,031,616` bytes, SHA-256 `f4f32624c7cbb1e7cff2e2e9b94fde73c19cc55196a6722838cc27324d91b4fb`.
  - `speakrs-two-speaker-16k.wav`: `455,230` bytes, SHA-256 `1eed9687badcdd0d554638c8229fdb48d5c80e21ed1393c3bb5621f0c83bd998`.
- Bundled Python (`dist/win-unpacked/resources/python/python.exe`, `AVANEVIS_PACKAGED=1`, `PYTHONNOUSERSITE=1`):
  - Version `3.13.18`, `ctranslate2==4.9.2`, `faster_whisper==1.2.1`, `onnxruntime==1.32.0` imported cleanly.
  - Confirmed `pip` and `ensurepip` are absent (`importlib.util.find_spec` returned `None` for both).
  - Confirmed `ctranslate2/cudnn64_9.dll` (`266,288` bytes, SHA-256 `9edbcdff73b0af070eb160b2ce66e59feca04aa017351d8eedcc5e8e149967d2`) remains present for direct managed CUDA and matches `src/main-process/windows-cuda.lock.json` `bundledDispatcher`.

### 3. Wave 1 Isolated RTX 4070 Hardware Smokes

All smokes ran in isolated temporary user-data directories; the local user profile remained untouched.

- **Speakrs `0.8.1` CUDA & legacy Pyannote migration:**
  - `loadManifest` normalized a synthetic legacy `diarization.engine === 'pyannote'` manifest to `speakrs` / `notConfigured`.
  - `setupDiarizationAddon` downloaded and validated `9/9` pinned Speakrs `0.8.1` model files via packaged `speakrs-cli.exe`, removed synthetic legacy `ai-addons/dependencies/diarization/` and `ai-addons/tokens/diarization-huggingface-token.bin`, and preserved `recordings/meetings.json` `ai.diarization` metadata.
  - Packaged `speakrs-cli.exe` on `speakrs-two-speaker-16k.wav`: `SPEAKRS_EXCLUSIVE=1` (`device="cuda"`, `annotationSource="exclusive_speaker_diarization"`, `6` segments), `SPEAKRS_EXCLUSIVE=0` (`device="cuda"`, `annotationSource="speaker_diarization"`, `6` segments), `SPEAKRS_NUM_SPEAKERS=2` failed closed (`exit=1`, auto-only error).
- **Whisper CPU (`int8`) + Managed Windows CUDA 12 (`windows-cuda12-cp313-v2`) + `ctranslate2 4.9.2`:**
  - Bundled Python transcribed `speakrs-two-speaker-16k.wav` on CPU `int8` (`1` merged segment, `276` chars).
  - `createWindowsCudaRuntime` installed pinned `windows-cuda12-cp313-v2` (`nvidia-cublas-cu12==12.9.2.10` + `nvidia-cudnn-cu12==9.10.2.21`), probed `ctranslate2==4.9.2` `float16` ready, and transcribed the fixture on `cuda` / `float16` (`1` merged segment, `277` chars).
  - `uninstall()` removed the managed CUDA tree (`isPresent() === false`) and restored CPU `int8` fallback (`1` segment).
- **Parakeet Windows CUDA (`parakeet-onnx-win-cuda-v1`):**
  - `setupParakeet` verified all `18` wheels from `build/parakeet/windows-cuda.lock.json` (including `onnxruntime-gpu==1.23.2`, `onnx-asr==0.12.0`, `numpy==2.5.5`, `packaging==26.4`), `parakeet-tdt-0.6b-v2`, and `silero_vad.onnx`, passed `CUDAExecutionProvider` probe, and reached `ready`.
  - `transcription.parakeet_transcriber` transcribed `speakrs-two-speaker-16k.wav` via `parakeet_bootstrap.py` (`-S -P`) on `cuda` / `float32` (`6` segments, `276` chars, `.captions.json` written).
- **`llama.cpp b13023` Windows CUDA (`12.4` and `13.5`) with `Ternary-Bonsai-2-9B-Q2_0.gguf`:**
  - Verified SHA-256 digests against `src/ai-addon-state.js` for `llama-b13023-bin-win-cuda-12.4-x64.zip` (`375,825,095` B), `cudart-llama-bin-win-cuda-12.4-x64.zip` (`391,443,627` B), `llama-b13023-bin-win-cuda-13.5-x64.zip` (`234,970,348` B), `cudart-llama-bin-win-cuda-13.5-x64.zip` (`426,314,199` B), and `Ternary-Bonsai-2-9B-Q2_0.gguf` (`2,556,640,128` B).
  - `readStoreLlamaCudaMajor` returned `12` for CUDA `12.4` `ggml-cuda.dll` and `13` for CUDA `13.5` `ggml-cuda.dll`.
  - Both `b13023` CUDA `12.4` and CUDA `13.5` passed live RTX 4070 (`-ngl 99`) `llama-cli.exe` (`287.5` / `298.1` prompt t/s, `120.5` / `124.0` gen t/s; `--reasoning off --reasoning-effort none --reasoning-budget 0` returned `READY` at `80.7` gen t/s) and `llama-server.exe` (`/health` + `/v1/chat/completions` HTTP `200`).

### 4. Wave 2 Microsoft Store MSIX Build & Store-Mode Qualification (`MS-4`–`MS-6`, partial `MS-8`)

- **Staged non-NVIDIA Store runtimes:**
  - Trimmed `llama.cpp b13023` CUDA `13.5` (`27` files, `279,247,645` bytes: `llama-cli.exe`, `llama-server.exe`, `llama-cli-impl.dll`, `llama-server-impl.dll`, `llama-common.dll`, `llama.dll`, `mtmd.dll`, `libomp.dll`, `ggml.dll`, `ggml-base.dll`, `ggml-rpc.dll`, `14` `ggml-cpu-*.dll` files, `ggml-cuda.dll`, `LICENSE-LLVM-OpenMP`; zero `cudart`/`cublas*`). Verified `llama-cli.exe` ran on RTX 4070 against the host CUDA `13.5` Toolkit alone (`PATH` restricted to `CUDA\v13.5\bin\x64` and `System32`).
  - Non-NVIDIA Parakeet (`3,181` files, `487,046,730` bytes from the `11` non-NVIDIA wheels in `build/parakeet/windows-cuda.lock.json`) passed `verifyBundledParakeetRuntimeDir({ expectedPythonAbi: 'cp313' })` and `assertNoForbiddenNvidiaPayload`.
- **MSIX build (`node scripts/build-msix.js --test-identity --skip-prepare-build ...`):** **PASS** (`exit=0`)
  - Output artifact (unsigned local test-identity build): `dist/msix/AvaNevis-Store-0.4.1-x64.msix` (`891,271,536` bytes, SHA-256 `2d192a6957fe31e91e050ab959ffdac301674d401f801808eae686488b0e60e1`, `11,656` zip entries).
  - Verified `AppxManifest.xml` (`Identity Name="AvaNevis.LocalTest"`, `Version="0.4.1.0"`, `ProcessorArchitecture="x64"`, `MinVersion="10.0.19041.0"`, `MaxVersionTested="10.0.26100.0"`, `rescap:Capability Name="runFullTrust"`, `DeviceCapability Name="microphone"`, `45` visual assets).
  - Verified inside `.msix`: `app/resources/distribution-mode.json` (`{"mode":"store","channel":"microsoft-store"}`), `app/resources/bin/speakrs-integrity.json` matches raw bytes of `speakrs-cli.exe` and `speakrs-two-speaker-16k.wav`, `27` `llama-cpp` entries, `3,181` `parakeet` entries, `0` `cudnn*` entries, `0` `pip` entries, and `build/resources/python/Lib/site-packages/ctranslate2/cudnn64_9.dll` untouched for direct NSIS.
- **Store-mode runtime checks on `dist/msix/win-unpacked`:** **PASS**
  - `resolveDistributionMode`: `distributionMode: "store"`, `storeChannel: "microsoft-store"`, `allowsRuntimeCodeDownload: false`, `allowsSelfUpdate: false`.
  - `createUpdaterService`: `mode: "store-managed"` with `autoUpdater` unused.
  - `detectWindowsSystemCuda`: on driver `621.47` (`maxCudaVersion: "13.5"`) + CUDA `13.5` Toolkit (no CUDA 12, no cuDNN 9):
    - `llamaCudaMajor: 13`: `recording: ready`, `whisperCpu: ready`, `speakrs: ready`, `llamaCpp: ready`, `whisperGpu` & `parakeetGpu`: `CUDA_12_AND_CUDNN_9_REQUIRED`.
    - `llamaCudaMajor: 12`: `llamaCpp` failed closed (`ready: false`, `MISSING_CUDA_TOOLKIT`).
  - Bundled Store Python (with `ctranslate2/cudnn64_9.dll` pruned and `CUDA_VISIBLE_DEVICES=""`) transcribed `speakrs-two-speaker-16k.wav` on CPU `int8` (`1` segment, `276` chars).
  - Bundled Store `speakrs-cli.exe` ran on RTX 4070 CUDA (`6` segments).
  - Bundled Store `parakeet` passed `verifyBundledParakeetRuntimeDir` and `-S -P` bootstrap import (`onnxruntime 1.23.2`, `onnx_asr`).
  - Bundled Store `llama-cli.exe` (`STORE_OK`, `301.9` prompt t/s, `92.1` gen t/s) and `llama-server.exe` (`/health` + `/v1/chat/completions` HTTP `200`, `"OK"`) ran on RTX 4070 using only host CUDA `13.5` Toolkit `bin\x64` + `System32`.

### 5. Remaining Open Gates (`v0.5.0`)

- **Windows:** Signed MSIX sideload + launch + clean uninstall; clean Windows 11 non-GPU VM end-to-end audit (including first-run Store Whisper consent UI dismiss/accept, audio import, network/filesystem monitoring); Windows host with CUDA 12 Toolkit + cuDNN 9 verifying Store Whisper GPU and Store Parakeet GPU; Partner Center identity/submission (`MS-1`–`MS-3`, `MS-7`–`MS-8`) and WACK; Windows Authenticode signing, physical-device mic quality, and Windows 10 check.
- **Cross-platform:** Pin and verify Electron 46. Stable is preferred, with the latest published 46 beta or, if no beta is available, the latest 46 alpha approved for the release cut. Linux `safeStorage` prefix verification and the full regression suite remain due on the final pin. Other open gates include packaged Speakrs smoke on macOS and Linux, macOS and Linux `b13023` / `ctranslate2 4.9.2` / Parakeet smokes, AUR (`avanevis-bin`), Flathub (`com.avanevis.AvaNevis`), Apple Developer ID notarized DMG, the MAS App Sandbox prototype (`MAC-3`), and `avanevis.com` sync on release.
