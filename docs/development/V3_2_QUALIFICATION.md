# AvaNevis 3.2 Local AI Qualification Record

This document records verified runtime artifact digests, Linux ELF dynamic-library closure, and native host checks for AvaNevis 3.2. On supported platforms, setup and Chat eligibility depend on checks run on each device. Summary languages require separate qualification.

## Slice C1: Unified `llama.cpp` `b12631` Runtime Pin & Inkling 2 Mini Status (2026-11-22)

### Upstream release & verified archive digests

- **Repository:** `ggml-org/llama.cpp`
- **Tag:** `b12631` (published `2026-11-22T09:03:19Z`). The [GitHub release API](https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/b12631) reported release ID `454321893` with `immutable: false`.
- **Commit:** `e300919cc704ddde3a8a8346a8714f57eeeee71b` (20 commits ahead of Inkling loop-layer scale fix `690b87d8`)
- **Shared runtime catalog:** `B12631_SUMMARY_RUNTIME_ARTIFACTS` in `src/ai-addon-state.js`. Linux Gemma 4 and Inkling 2 Mini use the shared catalog. The subsequent macOS and Windows native checks are recorded below.

Downloads use the [numeric GitHub release-asset endpoint](https://docs.github.com/en/rest/releases/assets#get-a-release-asset) with `Accept: application/octet-stream` and GitHub's required user-agent header. Replacing an asset creates a different ID, and deleting the pinned asset makes that download fail. All five assets redirect to the allowlisted `release-assets.githubusercontent.com` CDN. Local `stat` and `sha256sum` results matched the API's exact sizes and published digests for all five files.

| Platform | Archive | GitHub asset ID | Size (bytes) | Expanded (bytes) | Published and computed SHA-256 |
|---|---|---:|---:|---:|---|
| `darwin-arm64` | `llama-b12631-bin-macos-arm64.tar.gz` | 778478489 | 16,599,970 | 42,656,342 | `8de65a20e743b27405f05e6f89c636b879fd040fdd2c9abd4730fc0632ca49a5` |
| `win32-x64` | `llama-b12631-bin-win-cuda-12.4-x64.zip` | 778480590 | 357,975,625 | 833,394,973 | `2c0a950896f370185f704ef0bc4085278462c444049c47158007af870515aef5` |
| `win32-x64` | `cudart-llama-bin-win-cuda-12.4-x64.zip` | 778477150 | 391,443,627 | 574,138,880 | `8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6` |
| `linux-x64` | `llama-b12631-bin-ubuntu-cuda-12.8-x64.tar.gz` | 778478682 | 220,074,287 | 281,493,150 | `7d5cbac777defa888ed81bd7095da5d8eff780538254faed50ab4303eeaa7408` |
| `linux-x64` | `cudart-llama-b12631-bin-ubuntu-cuda-12.8-x64.tar.gz` | 778475193 | 594,376,039 | 868,893,264 | `5e921d59295bc67642055b73d348a6c488e375a910185523bf89fca9fb795cc6` |

### Linux CUDA 12.8 ELF closure (`readelf -d`)

Inspected all 51 regular ELF files in `llama-b12631-bin-ubuntu-cuda-12.8-x64.tar.gz` (29 shared libraries and 22 executables) and all 3 CUDA runtime libraries in `cudart-llama-b12631-bin-ubuntu-cuda-12.8-x64.tar.gz`. Both archives passed the application extractor and full runtime cache verification.

- **No NCCL dependency:** `libggml-cuda.so` `DT_NEEDED` is strictly `libggml-base.so.1`, `libcudart.so.12`, `libcublas.so.12`, `libcublasLt.so.12`, `libcuda.so.1`, `libstdc++.so.6`, `libm.so.6`, `libgcc_s.so.1`, `libc.so.6`, `ld-linux-x86-64.so.2`. Unlike `ai-dock/llama.cpp-cuda`, `libnccl.so.2` is not referenced anywhere in the `b12631` closure.
- **Bundled CUDA 12.8 runtime (`summary-runtime`):** `libcudart.so.12`, `libcublas.so.12`, and `libcublasLt.so.12` are pinned by SHA-256 and byte size from `cudart-llama-b12631-bin-ubuntu-cuda-12.8-x64.tar.gz`.
- **External `DT_NEEDED` closure:** `libcuda.so.1` (`nvidia-driver`) plus standard system libraries (`libssl.so.3`, `libcrypto.so.3`, `libstdc++.so.6`, `libgcc_s.so.1`, `libm.so.6`, `libgomp.so.1`, `libpthread.so.0`, `libdl.so.2`, `librt.so.1`, `libc.so.6`, `ld-linux-x86-64.so.2`).
- **Runtime file pins:** `llama-b12631/llama-cli` (1,493,760 B), `llama-b12631/llama-server` (30,872 B), all 29 regular `.so*` files, and `LICENSE`. The app launches the CLI and server, which use `RUNPATH=$ORIGIN`.
- **Validator:** The NCCL exemption is limited to the audited Linux `b12631` runtime identity. It requires the CUDA 12.8 archive with regular-file pins and declarations for all three bundled libraries, plus a declared NVIDIA driver dependency. The legacy NCCL path still requires an `nccl-wheel` and the pinned `libnccl.so.2`.

### CLI & Server flag verification (`b12631` Linux CUDA 12.8)

Confirmed via `llama-cli --help` and `llama-server --help`:
- `llama-cli`: `--no-warmup`, `--single-turn`, `--simple-io`, `--fit [on|off]`, `--reasoning [on|off|auto]`, `--reasoning-effort LEVEL`, `--reasoning-budget N`.
- `llama-server`: `--no-webui`, `--parallel N`, `--fit [on|off]`, `--reasoning [on|off|auto]`, `--reasoning-effort LEVEL`, `--reasoning-budget N`, `LLAMA_API_KEY` env (`--api-key`).

### Native Linux CUDA 32k verification

- **Host:** CachyOS Linux x86_64 (`7.3.5-2-cachyos`), GNU libc `2.44`, NVIDIA GeForce RTX 4070 (`12,282 MiB` VRAM, driver `620.73.04`).
- **`llama-cli` 32,768-token smoke (`gemma-4-12b` `Q4_0`, `--n-gpu-layers 999 --fit off --single-turn --simple-io --reasoning off --no-warmup`):** exited `0` in `2.72s`, all layers assigned to `CUDA0` (`NVIDIA GeForce RTX 4070`), `297.9 t/s` prompt, `53.7 t/s` generation, returned `READY`.
- **`llama-cli` 32,768-token smoke (`qwen3.5-9b-q4-k-m`, `--n-gpu-layers 999 --fit off --single-turn --simple-io --reasoning off --no-warmup`):** exited `0` in `2.05s`, `402.2 t/s` prompt, `70.0 t/s` generation, returned `READY`.
- **`llama-server` 32,768-token loopback check (`gemma-4-12b` `Q4_0`, `127.0.0.1`, `--no-webui --parallel 1 --reasoning off --fit off`, `LLAMA_API_KEY` auth):** `/health` returned HTTP `200`, authenticated `/v1/chat/completions` returned `READY`, `SIGTERM` exited cleanly with code `0`.
- **Asset-ID pin recheck:** Using the app's Linux loader environment and both verified archives, Gemma 4 12B returned `READY` at 32,768 context in both CLI and loopback server checks. The server used 8,196 MiB of GPU memory, rejected an unauthenticated completion with HTTP `401`, and exited with code `0` after `SIGTERM`.

### Platform gates & remaining hardware checks

- **Gemma 4 E4B & 12B:** At C1, Linux used `b12631` and macOS/Windows retained `b12606`. Subsequent [macOS](#macos-arm64-qualification-2026-11-23) and [Windows](#windows-continuation-shared-gemma-runtime-2026-11-29) checks promoted both platforms to `b12631`; language admission remains separate.
- **Inkling 2 Mini (`inkling-2-mini`):** Slice C1 initially wired the catalog entry to the shared `b12631` runtime at 32k with reasoning disabled and a zero reasoning budget. The [macOS arm64 qualification (2026-11-23)](#macos-arm64-qualification-2026-11-23) below (`51c49b5`) subsequently updated `inkling-2-mini` to `disableThinking: false` (`--reasoning auto`), `reasoningEffort: 'minimal'`, and `reasoningBudget: 256` (with `[Start thinking]...[End thinking]` stripping), passing the macOS arm64 `b12631` Metal 32k setup, Chat, and English summary deadline checks (`"before Tuesday"`). Setup is available on the three supported platforms after local compatibility checks; 24+ GiB Linux CUDA and Windows CUDA native checks remain open:
  - **Linux CUDA:** This CachyOS host has 12 GiB VRAM (RTX 4070), below Inkling 2 Mini's 17.6 GB weight / 19.2 GB (`minRuntimeBytes`) footprint; requires a 24+ GiB CUDA host for native 32k Inkling setup, Chat, and English summary qualification.
  - **macOS arm64:** Passed at `51c49b5` on Apple M4 Pro (48 GiB) using `llama-cpp-b12631-darwin-arm64-metal` (see [macOS arm64 qualification (2026-11-23)](#macos-arm64-qualification-2026-11-23) below).
  - **Windows x64 CUDA:** Requires native 32k setup, Chat, and English summary verification on a 24+ GiB Windows CUDA host using `llama-b12631-bin-win-cuda-12.4-x64.zip`.
- **Summary language policy (`src/summary-language-policy.js`):** At C1, the language allowlist remained at `summary-language-v3`. C2 advances the policy revision to track platform admission without expanding the language allowlist.

## Slice C2: Bonsai 2 and peer models

### Verified Hugging Face metadata

The Hugging Face tree API at each pinned commit reports the exact filename,
byte size and LFS SHA-256 below. Both the file size and LFS size match the
catalog. The revision links point to the checked API responses.

| GGUF file | Pinned revision | Size (bytes) | LFS SHA-256 |
|---|---|---:|---|
| `Ternary-Bonsai-2-9B-Q2_0.gguf` | [`82265ccc78ddaac4700286a35e9badcc32376dd9`](https://huggingface.co/api/models/prism-ml/Ternary-Bonsai-2-9B-gguf/tree/82265ccc78ddaac4700286a35e9badcc32376dd9?expand=true) | 2,556,640,128 | `1f884aa56aacd2bbbb2e4b7abaead2b1102b74a9c75a23fc33dab916813a384d` |
| `Ternary-Bonsai-2-27B-Q2_0.gguf` *(retired — replaced by Bonsai 2.5 27B)* | [`839bd57023c1558945afea70a74fa83c054f35f9`](https://huggingface.co/api/models/prism-ml/Ternary-Bonsai-2-27B-gguf/tree/839bd57023c1558945afea70a74fa83c054f35f9?expand=true) | 7,626,008,928 | `4f99aed01b8a877e153f9aa6569a4440fe17c59701cc0953e36d7f460549e70e` |
| `Ternary-Bonsai-2.5-27B-Q2_0.gguf` | [`28a7093cc25bc151cc2b284c5570f12ce343fdcf`](https://huggingface.co/api/models/prism-ml/Ternary-Bonsai-2.5-27B-GGUF/tree/28a7093cc25bc151cc2b284c5570f12ce343fdcf?expand=true) | 7,673,194,848 | `84496171ca79d4d33fb45612a2afd8303ec494baf916281023b7dc9cb3b3b9fa` |
| `Ministral-3-14B-Instruct-2512-Q4_K_M.gguf` | [`9b948841b705cc11285ff274b84ba6c885908b19`](https://huggingface.co/api/models/unsloth/Ministral-3-14B-Instruct-2512-GGUF/tree/9b948841b705cc11285ff274b84ba6c885908b19?expand=true) | 8,239,067,840 | `76ce697c065f2e40f1e8e958118b02cab38e2c10a6015f7d7908036a292dc8c8` |
| `gemma-4-26B-A4B-it-Q4_0.gguf` | [`1ca99aae748b4b01f609fa51eb23682ee5f00b85`](https://huggingface.co/api/models/ggml-org/gemma-4-26B-A4B-it-GGUF/tree/1ca99aae748b4b01f609fa51eb23682ee5f00b85?expand=true) | 14,618,145,824 | `d208665ab1cd3a69f7a9a4bc59430e8448c8093d9b06334f566ac59d6d504a03` |
| `Qwen3.8-27B-UD-Q4_K_M.gguf` | [`4af51b3542f775b0a8e4b310bfb3f17e01c306c9`](https://huggingface.co/api/models/unsloth/Qwen3.8-27B-GGUF/tree/4af51b3542f775b0a8e4b310bfb3f17e01c306c9?expand=true) | 16,564,259,744 | `1bce504dfecd84153666928a41d8a66706f0158d3a317bc5196b72819d7dc529` |

### Platform and language admission

These models use the pinned stock `b12631` runtime. Bonsai uses `Q2_0`, and
both Bonsai models and Qwen 3.8 pass `--reasoning off --reasoning-budget 0`.
The catalog memory recommendations are advisory. None of the new peers has a
measured 32k Apple Silicon RSS floor yet. Summary languages stay gated pending
native language qualification.

### Native Linux CUDA 32k checks

Host: CachyOS x86_64 (`7.3.5-2-cachyos`), NVIDIA RTX 4070 (12,282 MiB,
driver `620.73.04`), stock `b12631` CUDA 12.8. SHA-256 of both downloaded
Bonsai files and the Ministral file matched their pinned LFS digests.

| Model | 32k setup and Chat results | CUDA memory |
|---|---|---:|
| Bonsai 2 9B | App setup smoke passed with full GPU offload. CLI returned `READY`. General Chat answered `Paris`. Grounded Chat answered `Friday` and the verifier accepted the citation at 45 seconds. | 3,429 MiB allocated by the CLI |
| Bonsai 2 27B | App setup smoke passed with full GPU offload. CLI returned `READY`. General Chat answered `Paris`. Grounded Chat answered `Friday` and the verifier accepted the citation at 45 seconds. | 9,306 MiB allocated by the CLI |
| Ministral 3 14B | 32k setup exhausted VRAM on this host after offloading all 41 layers. | 7,489.86 MiB weights, then a failed 5,120 MiB context allocation |

Both Bonsai models used an authenticated loopback server and returned answers
without `<think>` output. Maintainer verification on Windows and macOS is still
pending. Gemma 4 26B-A4B and Qwen 3.8 27B still need a larger GPU or suitable
Apple Silicon hardware for maintainer verification.

Ministral's CLI fallback answered `Paris` at 8,192 context using the native
GGUF template. The catalog still requires 32,768 context.

An English synthetic summary probe produced valid structured output for both
Bonsai models. Both preserved “before Thursday at noon” in key points and
shortened it to “Thursday at noon” in the action-item due field. English
summaries remain gated for both models.

## Slice C3: Dependency Sweep, Security Audits & Contract Sync (2026-11-22)

Executed on branch `chore/v3.2-c3-deps-qual` cut from `release/3.2` (`17c773c`) in the main repository checkout (non-symlinked `node_modules` / `.venv`) on CachyOS Linux x86_64 (`7.3.5-2-cachyos`, Node `v26.13.1`, npm `11.20.0`, repo `.venv` Python `3.11.16`, Rust `1.89.0`). `package.json` stays at `3.1.0` pending Task 5.3 cross-platform qualification and release cut authorization.

### Applied dependency & legal updates

- **npm (`package.json`, `package-lock.json`, `THIRD_PARTY_NOTICES.md`):** Updated `dompurify` `3.4.18` → `3.5.0` (2026-11-22 security release; no further `3.4.x` releases). Kept `electron-builder@^26.18.0` (`26.18.0`), `electron-updater@6.8.11`, `marked@18.2.1`, `adm-zip@0.6.1`, and security `overrides` intact.
- **Python (`requirements-windows-build.txt`, `requirements-linux-build.txt`, `requirements-macos-build.txt`, `requirements-common.txt`, `requirements-windows.txt`, `requirements-linux.txt`, `requirements-macos.txt`, `requirements.txt`, `requirements-dev.txt`):** Updated `filelock` `4.2.12` → `4.3.0` (`py3-none-any`, `requires_python >=3.11`, zero transitive dependencies; POSIX atomic-exchange/permission fixes and Windows `release_with_timeout` support).
- **Rust (`native/speakrs-cli/Cargo.lock`):** Updated compatible patch crate `hashbrown` `0.17.1` → `0.17.2` under Rust `1.89.0` while keeping `speakrs = "=0.7.0"` and vendored `ndarray-npy` (`zip = "=9.0.5"`). `native/speakrs-cpu-smoke/Cargo.lock` had no compatible patch updates.
- **Legal SBOM (`legal/PYTHON-BUNDLED-PACKAGES.md`):** Regenerated via `npm run legal:sbom` (`68` direct pins).
- **Contract docs synced:** Updated `docs/development/contracts/local-ai.md`, `docs/development/contracts/ipc.md`, and `docs/development/contracts/meeting-persistence.md` to match the integrated v3.2 surfaces (device fit states + `0.94` nominal GPU tolerance, `unloadLoadedModel` / `SUMMARY_MODEL_LOADED_IN_MEMORY`, unified `b12631` Linux CUDA 12.8 runtime without NCCL, 3-tier `direct_full`/two-stage Chat routing, General Chat `scope.type = 'none'` + mode-switch boundary + `[E\d+]` stripping, and `ai.summary.template` persistence).

### Documented holds (verified live on 2026-11-22)

- **Electron (`46.0.0-alpha.11`):** Held because npm still has no stable `46.x` release (`npm view electron dist-tags`: `latest: 45.4.1`, `beta: 45.0.0-beta.7`, `alpha-46-x-y: 46.0.0-alpha.12`). Linux `safeStorage` version-pinned guards (`src/ai-addon-token-store.js`, `src/main-process/linux-electron-bootstrap.js`) remain unchanged until a stable `46.x` release is published and qualified.
- **FFmpeg (`8.1.2`):** Held across Windows, macOS, Linux, and source (`build/download-manifest.js`) because `shaka-project/static-ffmpeg-binaries` still tops at `n8.1.2-2` (`8.1.2`) while `GyanD/codexffmpeg` is at `9.1`, so no matched cross-platform release `> 8.1.2` exists.
- **Bundled CPython (`3.11.18+20261110`) & `pip` (`26.3`):** Already current against `astral-sh/python-build-standalone` (`20261110`) and PyPI (`pip 26.3`).
- **Held Python upgrades & Python 3.11 ceilings:**
  - `onnxruntime==1.31.1` (latest `1.32.0`): held pending native Windows active ETW telemetry verification (unsuppressed positive control + guarded VAD) and Linux `strace --check-network` VAD parity.
  - `ctranslate2==4.8.5` (latest `4.9.1`): held pending native Windows and Linux CPU (`int8`) + CUDA (`float16`) Whisper transcript parity.
  - `pyobjc-*==12.2.2` (latest `13.0`): held pending native macOS ScreenCaptureKit / CoreAudio permission smoke.
  - Python 3.11 / upstream ceilings: `numpy==2.4.6` (`2.5.5` requires `>=3.12`), `scipy==1.17.1` (`1.18.1` requires `>=3.12`), `av==18.1.1` (`19.0.2` requires `>=3.12`), `networkx==3.6.1` (`3.7` requires `>=3.12`), `huggingface-hub==1.33.0` (`<2`), `mpmath==1.3.0` (`sympy==1.14.0` requires `<1.4`), and `tiktoken==0.3.3` (`lightning-whisper-mlx` compatibility); Parakeet lockfiles and Pyannote runtime pins retained.
- **Rust `speakrs` (`=0.7.0`):** Held because `speakrs 0.8.0` switches to `ort ^2.0.0-rc.15`, requiring full Windows CUDA, Linux CUDA, and macOS CoreML CLI requalification.

### Linux Electron `safeStorage` smoke (`tests/fixtures/electron/token-migration-smoke.js`)

Run directly under Electron `46.0.0-alpha.11` with isolated temporary profiles on CachyOS Linux (`gnome_libsecret` desktop keyring active):

| Case | Mode | Backend switch | D-Bus | Exit | `backend` | `format` | `available` | `protectedByAppPolicy` | `roundTrip` |
|---|---|---|---|---:|---|---|---|---|---|
| Keyring roundtrip | `async-roundtrip` | `gnome-libsecret` | active | `0` | `gnome_libsecret` | `v11` | `true` | `true` | `true` |
| Keyring persist | `async-write` → `restart` | `gnome-libsecret` | active | `0` | `gnome_libsecret` | `v11` | `true` | `true` | `true` |
| Basic store reject | `async-roundtrip` | `basic` | active | `0` | `basic_text` | `v10` | `true` | `false` | `true` |
| Unavailable keyring reject | `async-write` → `restart` | `gnome-libsecret` | disabled | `0` | `gnome_libsecret` | `v10` | `true` | `false` | `true` |

Confirmed `v11` keyring encryption is accepted while `v10` fixed-key fallbacks (`basic_text` and unavailable-D-Bus `gnome_libsecret`) are rejected by `isTokenEncryptionAvailable`.

### Audit, closure & test results

- **GitHub Dependabot:** `gh api repos/AmirArshad/meeting-transcriber/dependabot/alerts?state=open --jq 'length'` returned `0`.
- **npm audits:** `npm audit --omit=dev` and `npm audit` both exited `0` (`found 0 vulnerabilities`).
- **Python closure (`scripts/check-build-requirements-closure.py`):**
  - `requirements-linux-build.txt`: `ok` (exit `0`).
  - `requirements-windows-build.txt`: `ok` (cross-host check from Linux, exit `0`).
  - `requirements-macos-build.txt`: cross-host check from Linux cannot resolve `torch==2.15.0` because `pip --dry-run` evaluates `cuda-bindings<14,>=13.0.3; platform_system == "Linux" and python_version < "3.15"` against the Linux host; native macOS host closure check remains an open Task 5.3 gate.
- **`pip-audit` (`scripts/pip_audit_inventory.py`):** `0` findings across `requirements-windows-build.txt`, `requirements-linux-build.txt`, `requirements-macos-build.txt`, `parakeet-linux-cuda`, `parakeet-macos-metal`, `parakeet-windows-cuda`, and `bootstrap` (`pip 26.3`); the intentionally vulnerable canary (`tests/fixtures/dependency-inventory/vulnerable-parakeet.lock.json`) detected all `8` expected CVEs (`exit 0` with `--expect-findings`).
- **Rust (`cargo audit --deny warnings` & tests):** `0` findings on `native/speakrs-cli/Cargo.lock` (110 crate dependencies) and `native/speakrs-cpu-smoke/Cargo.lock` (72 crate dependencies); `cargo +1.89.0 test --locked` in `native/speakrs-cli` passed (`8` unit + `1` integration test).
- **Full automated suite & setup checks:**
  - `npm run test:all`: exit `0` (JS `1,398` tests: `1,397 passed, 0 failed, 1 skipped`, including real Chromium strict CSP `DOMPurify 3.5.0` XSS test; Python `1,006 passed, 4 skipped` with `filelock 4.3.0`; JS and Python syntax checks clean).
  - `python3 scripts/agents/validate_setup.py`: exit `0`.

### Remaining cross-platform gates (Task 5.3)

- **macOS arm64:** Native `scripts/check-build-requirements-closure.py macos`, `tests/fixtures/electron/token-migration-smoke.js` (Keychain), `build:mac` + `verify:mac:packaged`/`verify:mac:installer`, and Task 4.1/4.2 native `b12631` model checks.
- **Windows 10/11 x64:** `tests/fixtures/electron/token-migration-smoke.js` (`DPAPI`), `build` + `verify-windows-installer.ps1`, and native CUDA model/Job Object checks.
- **Linux x86_64:** Interactive desktop acceptance and `npm run legal:release-assets` at the release version cut remain open. The pre-cut package build and verifier passed as recorded below.

## Task 5.3: integrated pre-release gate (2026-11-22)

On clean `release/3.2` at `735bd5d5777196d85cf1106086c2d0af094d6f3e` after Waves A–C, CachyOS Linux x86_64 kernel `7.3.5-2-cachyos`, Node `v26.13.1`, npm `11.20.0`, and repo `.venv` Python `3.11.16`:

- `npm run test:all` exited `0`: JavaScript `1,397 passed, 0 failed, 1 skipped` of `1,398`; Python `1,006 passed, 4 skipped`; JavaScript and Python syntax checks passed.
- `python3 scripts/agents/validate_setup.py` exited `0`; 16 canonical skills validated.
- `npm audit --omit=dev` and `npm audit` each exited `0` with `0 vulnerabilities`.
- `npm run legal:release-assets` exited `0`, verified FFmpeg `8.1.2` source, and staged the `3.1.0` legal archive (SHA-256 `812328c609b9bbd58ba12d7b78d218738397e0af7942954beb494500a3926b94`). This must be repeated for the authorized release version.
- `npm run build:linux` and `npm run verify:linux:packaged` each exited `0`; the verifier checked unpacked resources and all three packages, including pacman and deb dependencies. Artifacts are pre-cut `3.1.0` builds, not `3.2.0` release artifacts:

| Artifact | Bytes | SHA-256 |
|---|---:|---|
| `AvaNevis-Setup-3.1.0.AppImage` | 379183505 | `1515dd720a59dd4b762a74347a73963ba4d7d27d7d5ae54f62fe0ac55c6b34ad` |
| `AvaNevis-Setup-3.1.0.pkg.tar.zst` | 346914438 | `6c8f3cfcac78a52f211595d7a2342b1f62668142d4339b05c23f2acf3c741dae` |
| `AvaNevis-Setup-3.1.0.deb` | 284843604 | `fa6189733d323a9c58ba3b16deb89b701284806f4b88ecec3be38cef5cb0b624` |

Command logs are retained locally under ignored `logs/v3.2-task-5.3/`. This gate does not establish interactive Linux hardware acceptance or native Windows/macOS qualification. The remaining gates above, including the native macOS dependency closure and model checks, remain open; no new cross-platform limits were accepted in this run. Prior C3 Python and Rust audit evidence is recorded above. Version bump, release-version artifacts, merge, and tag await release-cut authorization.

## macOS arm64 qualification (2026-11-23)

On `release/3.2` (starting at `27d4488`, followed by the `Inkling 2 Mini` reasoning-mode fix), macOS 26.7.3 (25G342), Apple M4 Pro, 48 GiB unified memory, Node 26.13.1, npm 11.20.0, repo Python 3.11.18:

- **Automated gates & audits (after final edit):** `npm run test:all` exited 0 (JavaScript 1,395 passed, 0 failed, 3 skipped of 1,398; Python 1,006 passed, 6 skipped; both syntax checks passed). `python3 scripts/agents/validate_setup.py` exited 0 (17 skills). Both `npm audit` and `npm audit --omit=dev` reported 0 vulnerabilities. Native `python3 scripts/check-build-requirements-closure.py macos` exited 0 (`ok   requirements-macos-build.txt`).
- **Keychain (`safeStorage`):** Electron 46.0.0-alpha.11 Keychain fixture with a disposable profile: `async-roundtrip`, `async-write`, and `restart` each exited 0 and reported `available`, `protectedByAppPolicy`, and `roundTrip` true, with `v10` format.
- **Packaged build & verifiers (after final edit):** `npm run build:mac`, `npm run verify:mac:packaged`, and `npm run verify:mac:installer` exited 0. The build used ad-hoc signing, without notarization. These are pre-cut **3.1.0** artifacts, not release-version artifacts: DMG 1,011,071,503 bytes, SHA-256 `c7c21b368965e587c3140ee1ae9c8810fdb7fe9c8af1dade69b2a439ec6f1e8d`; ZIP 975,902,788 bytes, SHA-256 `ae474a6847a10b04367cbf7fa62f1ce7b35d355b0793613e8705b8003b1fc823`.
- **Audio capture, MLX Whisper & packaged Speakrs CoreML:** In separate disposable profiles, both the development app and packaged app recorded the repository's two-speaker speech fixture through system-audio-only capture. The packaged run saved 22.65 seconds, reported `coreaudio_tap` and peak `0.731964`, and transcribed the spoken design-review dialogue in History with MLX Whisper Small on Metal. Packaged Speakrs setup reached `ready` in the isolated profile, and packaged `speakrs-cli` via `speakrs_runner.py` (`--mode coreml`) ran on `tests/fixtures/speakrs-two-speaker-16k.wav` and returned 6 segments (`exclusive_speaker_diarization`, `coreml`). The packaged microphone-only preflight stopped because macOS microphone permission was not granted. Microphone and mixed-source hardware acceptance remain open.
- **Inkling 2 Mini (`inkling-2-mini`) `b12631` diagnosis, fix & verification:** Explicit setup downloaded and verified `Inkling-2-Mini-IQ4_NL.gguf` (17,627,940,768 bytes) and `llama-cpp-b12631-darwin-arm64-metal`. Initial grounded Chat failed with `malformed_json` because `--reasoning off --reasoning-budget 0` and `chat_template_kwargs.enable_thinking: false` caused `Inkling 2 Mini` on `b12631` to loop on `<|message_model|><|content_thinking|><|end_message|>`. Updated `inkling-2-mini` in `src/ai-addon-state.js` to `disableThinking: false`, `reasoningEffort: 'minimal'`, `reasoningBudget: 256`, wired `--reasoning auto` in `src/main/history-qa-service.js` and `backend/summaries/llama_runtime.py`, omitted `enable_thinking: false` in `backend/history_qa/qa_runner.py` when `disableThinking` is `false`, and added `[Start thinking]...[End thinking]` stripping in `backend/summaries/summary_pipeline.py` and `backend/history_qa/citation_verifier.py`. Re-running against `b12631` `llama-server` and `llama-cli` passed: Grounded Chat (`direct_full`, verified `[E1]` citation), follow-up Chat (`"Go deeper..."`, `direct_full`, `[E1]`), General Chat (`scope.type = 'none'`, 0 citations), and English summary pipeline JSON generation preserving `"before Tuesday"`. Summary language policy stays at `summary-language-v4` (`languages: []` for Inkling) pending cross-platform checks.
- **Bonsai 2 (`b12631` Metal):** Downloaded and SHA-256-verified both `Ternary-Bonsai-2-9B-Q2_0.gguf` (2,556,640,128 bytes, `1f884aa56aacd2bbbb2e4b7abaead2b1102b74a9c75a23fc33dab916813a384d`) and `Ternary-Bonsai-2-27B-Q2_0.gguf` (7,626,008,928 bytes, `4f99aed01b8a877e153f9aa6569a4440fe17c59701cc0953e36d7f460549e70e`). Both passed 32,768-context `llama-cli` `READY` (`--reasoning off --reasoning-budget 0`), `llama-server` Grounded Chat (`direct_full`, verified `[E1]` citation), General Chat (`scope.type = 'none'`), and English summary deadline preservation (`"before Tuesday"`).

### Bonsai 2.5 27B replacement & upstream verification (2026-11-24)

- **Upstream source:** `prism-ml/Ternary-Bonsai-2.5-27B-GGUF` at commit `28a7093cc25bc151cc2b284c5570f12ce343fdcf` (`Apache-2.0`, built from `Qwen/Qwen3.8-27B`). Upstream released Bonsai 2.5 at `27B` only, so `bonsai-2-9b-q2-0` stays in the Compact tier while `bonsai-2.5-27b-q2-0` replaces `bonsai-2-27b-q2-0` in the Balanced tier.
- **Format & runtime selection:** Selected `Ternary-Bonsai-2.5-27B-Q2_0.gguf` (`7,673,194,848` bytes, LFS SHA-256 `84496171ca79d4d33fb45612a2afd8303ec494baf916281023b7dc9cb3b3b9fa`, verified HTTP `302` to allowlisted `us.aws.cdn.hf.co`) for the shared stock `llama.cpp` `b12631` runtime (`ggml-org/llama.cpp#29600`, merged in `b11556`). `PTQ1_0`, `PQ2_0`, and `-mtp` speculative drafting (`--spec-type draft-mtp`) remain fork-specific to `PrismML-Eng/llama.cpp`.
- **GGUF v3 header comparison vs `Ternary-Bonsai-2-27B-Q2_0.gguf`:** Verified matching `general.architecture = "qwen35"`, `general.file_type = 41`, `851` tensors (64 blocks, `context_length = 262144`), identical `prism.hadamard.*` keys, and identical `8,952`-byte `tokenizer.chat_template`. Tensor type change is strictly promoting the `96` `(5120, 48)` `blk.*.ssm_{alpha,beta}.weight` tensors from `BF16` to `F32` (`+47,185,920` bytes).
- **Lifecycle & migration:** Existing `bonsai-2-27b-q2-0` installations remain usable (`retired: true` legacy badge, validation, default selection, and removal supported), new downloads of `bonsai-2-27b-q2-0` are rejected, and uninstalled Chat threads referencing `bonsai-2-27b-q2-0` migrate to `bonsai-2.5-27b-q2-0` when installed.
- **Open native checks:** Native 32,768-token setup, Grounded/General Chat, English summary, and Linux CUDA VRAM floor measurement for `bonsai-2.5-27b-q2-0` remain open on Linux CUDA, macOS arm64 Metal, and Windows x64 CUDA (untested on the headless CPU-only VPS).

Logs are retained locally under ignored `logs/v3.2-macos-qualification/`. Remaining open items: macOS microphone & mixed-source capture (TCC permission), macOS native checks for `bonsai-2.5-27b-q2-0`, `ministral-3-14b`, `gemma-4-26b-a4b`, and `qwen3.8-27b`, Windows and Linux qualification gates, release-version (`3.2.0`) artifacts, and the authorized release cut. No new cross-platform limits are accepted by this run.

## VPS Hardening, Upstream Reconnaissance & Structured JSON Export (2026-11-25)

Executed on a headless CPU-only Linux VPS on `release/3.2` (`package.json` remains `3.1.0`). **No Electron GUI (`BrowserWindow`), audio capture hardware, CUDA GPU, or local LLM binaries were executed here**; only non-hardware static/unit/integration suites and read-only upstream checks ran on this host.

### Read-only upstream dependency & runtime reconnaissance (no pins changed)

- **GitHub Dependabot alerts & npm audits:** `gh api repos/AmirArshad/meeting-transcriber/dependabot/alerts?state=open --jq 'length'` returned `0` (3 held Dependabot PRs remain open: `#159` `onnxruntime 1.32.0`, `#160` `electron 46.0.0-alpha.12`, `#161` `ctranslate2 4.9.0`). Both `npm audit --omit=dev` and `npm audit` exited `0` (`0` vulnerabilities).
- **Python 3.11 dependency closure:** `.venv/bin/python scripts/check-build-requirements-closure.py linux windows` exited `0` (`ok requirements-linux-build.txt`, `ok requirements-windows-build.txt`). Native `macos` closure requires a macOS host.
- **Electron & bundled binaries (holds confirmed):**
  - `npm view electron dist-tags --json`: `latest: "45.5.0"`, `beta: "45.0.0-beta.7"`, `alpha` / `alpha-46-x-y`: `"46.0.0-alpha.13"` — still no stable Electron `46.x`; held at `46.0.0-alpha.11`.
  - `shaka-project/static-ffmpeg-binaries`: remains at `n8.1.2-2` (`8.1.2`); matched cross-platform FFmpeg hold at `8.1.2` remains valid.
  - `astral-sh/python-build-standalone`: `20261124` tag rebuilds the same CPython `3.11.18` version (`cpython-3.11.18+20261124`) while `pip` remains `26.3`; pinned `3.11.18+20261110` stays current.
- **PyPI / npm upstream deltas (no pins changed without approval/native gates):** `marked` has `18.3.0` (`18.2.1` pinned, 0 advisories), `filelock` has `4.3.1` (`4.3.0` pinned), macOS `regex` has `2026.11.24` (`2026.11.19` pinned); `onnxruntime` (`1.32.0`), `ctranslate2` (`4.9.1`), `pyobjc-*` (`13.1`), and Rust `speakrs` (`0.8.0`) remain held pending native verification; Python 3.11 ceilings (`av 18.1.1`, `numpy 2.4.6`, `scipy 1.17.1`, `huggingface-hub <2`) remain valid.
- **`ggml-org/llama.cpp` upstream check (`b12631..b12722`):**
  - Upstream reached tag `b12722` (`2026-11-25T10:37:37Z`, commit `e6443bd7eb970d940b0669cd9ea0d82d91d620a1`, 106 commits ahead of `b12631`) with matching release binaries published across macOS arm64, Windows CUDA 12.4, and Ubuntu CUDA 12.8.
  - Inspecting `b12631..b12722` shows Inkling 2 graph/grammar/weight fixes (`d2bceda3`, `dd53f70d`, `e683365a`, `396ed2cc`, `33aeb17f`), Qwen3.5 GDN cache-slot replay (`d35dc4d9`), CUDA kernel fixes (`46f4da21`, `4c92c5bf`, `9578bd3f`, `922cff91`, `22b99122`), and `server` prompt-cache fixes (`c212d25a`, `82dd9704`, `40fe9164`), with no breaking changes to Gemma 4, Ministral 3, Qwen 3.8, or Hadamard `Q2_0`.
  - **Recommendation: STAY on `b12631` for v3.2.0** unless native Windows CUDA or `bonsai-2.5-27b-q2-0` qualification uncovers a specific defect. `b12631` already carries full Linux CUDA 12.8 ELF closure (`51` binaries / `29` shared libraries + `3` cudart pins) and passing Linux/macOS native 32k qualification checks, whereas bumping to `b12722` would invalidate all prior `b12631` runtime evidence and alter `inkling-2-mini`'s tuned chat grammar behavior.

### Code hardening & Structured JSON export pulled into `release/3.2`

- **Lifecycle / queue / retired-model hardening:** Disarmed `updater-service` `'installing'` state when `clearQuitCommitted()` cancels an interrupted recording-quit flow (`cancelPendingInstall()`), prevented installed-but-unready `bonsai-2-27b-q2-0` threads from silently overwriting `thread.modelId` during transient errors, and serialized Linux CUDA live probes inside `readSummaryModelAdmission` and `validate-diarization-setup` through `enqueueGpuResourceAction`.
- **Structured JSON Transcript Export (`.json`):** Extended `VALID_EXPORT_FORMATS`, `src/renderer/subtitle-export-helpers.js` (`serializeTranscriptToJson`, schema version `1` `avanevis-transcript`), `src/main/file-export-ipc.js` (`save-transcript-as` with `EXPORT_FORMAT_FILTERS.json` and Windows-safe filename sanitization), and the renderer export picker speaker toggle. Exported `.json` files include safe recording metadata, speaker names (unless `includeSpeakers: false`), Markdown + plain-text transcript + `sourceTranscriptHash`, validated caption cues when `.captions.json` is fresh (or explicit `captions.available: false` status when absent/stale without failing export), and completed summary data, while enforcing `recordings` path-jail and non-symlink checks and omitting all host filesystem paths.

## Dependency, Runtime & Ollama Assessment Pass (2026-11-26)

Executed on a headless CPU-only Linux environment on `release/3.2` (`package.json` remains `3.1.0`). **No Electron GUI (`BrowserWindow`), audio hardware, OS keyrings, CUDA/Metal/CoreML accelerators, local AI models, or Rust `cargo` builds (`speakrs-cli` / `prepare-build` / `build:linux`) were executed here**; only non-desktop static/unit/integration suites, dependency-closure/audit checks, archive integrity checks, and read-only upstream verifications ran on this host.

### Applied updates (2026-11-26)

- **Bundled standalone CPython (`build/download-manifest.js`, `tests/js/build-download-manifest.test.js`):** Updated `pythonWin`, `pythonMac`, and `pythonLinux` from `3.11.18+20261110` to Astral `3.11.18+20261124` (`PSF-2.0`), incorporating `libexpat 2.11.0` (fixes `CVE-2026-124317`, `CVE-2026-128241`, `CVE-2026-134703`, plus `#1495` `-fno-strict-aliasing` hardening), `zstd 1.6.0`, and `libffi 3.8.1`:
  - `win32-x64` (`cpython-3.11.18+20261124-x86_64-pc-windows-msvc-install_only.tar.gz`): `49,096,635` B, SHA-256 `3e4a35e3c238e5090d36bf95c041d9052bc82d6e298cb912ba7f70f6c66cf81a` (`4,056` archive entries; `python/python.exe`, `python/DLLs/_ctypes.pyd`, `python/Lib/os.py` present).
  - `darwin-arm64` (`cpython-3.11.18+20261124-aarch64-apple-darwin-install_only.tar.gz`): `27,137,621` B, SHA-256 `89ce773f5eb6f072ceea3a30d86258ecd5d02ea0f8e87fda0b940b9067aebf81` (`2,078` archive entries; `python/bin/python3.11`, `python/lib/python3.11/os.py` present).
  - `linux-x64` (`cpython-3.11.18+20261124-x86_64-unknown-linux-gnu-install_only.tar.gz`): `49,288,374` B, SHA-256 `ef0764e884b5e123692281b91bf388f8ebfd0afb41d6a212bb4f2779e51abf0e` (`4,949` archive entries; isolated Linux interpreter import check reported `3.11.18`, `OpenSSL 3.5.9 29 Sep 2026`, `SQLite 3.54.1`, `expat_2.11.0`).
  - Packaged `prepare-build` and installer verification on Windows, macOS, and Linux hosts remain open.
- **npm (`package.json`, `package-lock.json`, `THIRD_PARTY_NOTICES.md`):** Updated `marked` `18.2.1` → `18.3.0` (`MIT`; fixes quadratic inline-link and GFM `@` scans `#4274` / `#4225` and GFM parser edge cases).
- **Python (`requirements-windows-build.txt`, `requirements-macos-build.txt`, `requirements-linux-build.txt`, `legal/PYTHON-BUNDLED-PACKAGES.md`):** Updated cross-platform `py3-none-any` patch pins `filelock` `4.3.0` → `4.3.1` (`MIT`), `packaging` `26.3` → `26.4` (`Apache-2.0 OR BSD-2-Clause`), and `typer` `0.29.2` → `0.29.3` (`MIT`), and regenerated the `68`-pin direct SBOM via `npm run legal:sbom`.

### Justified holds & native qualification gaps (2026-11-26)

- **`ctranslate2==4.8.5` (upstream `4.9.1`, `MIT`; `faster-whisper==1.2.1` latest; `0` OSV advisories):** Held pending native Windows and Linux CPU (`int8`) + CUDA 12 (`float16`) Whisper transcript parity.
- **`onnxruntime==1.31.1` (upstream `1.32.0`, `MIT`; `0` OSV advisories; Parakeet `onnxruntime-gpu` locks and Speakrs `1.27.1` CUDA 12 DLLs also `0` OSV advisories):** Held because Windows TraceLogging suppression depends on the audited internal `ORT_RUNNING_UNIT_TESTS=1` code path verified by native Windows active ETW capture (`scripts/qualify-windows-onnx.ps1`) and Linux `strace --check-network` VAD parity (`scripts/qualify-onnx-vad.py`); Dependabot PR `#159` failed those qualification gates as designed.
- **`ggml-org/llama.cpp` `b12631` (vs 2026-11-26 source-only `v1.1.0` and binary tag `b12776`, `145` commits ahead, `MIT`):** Held on `b12631` because `b12631` has verified 51-binary Linux CUDA 12.8 ELF closure and passing Linux RTX 4070 / macOS M4 Pro 32k qualification, whereas `b12631..b12776` modifies the Inkling chat parser/grammar (`#32833`) and graph ops (`#32855`, `#33053`) and cannot be qualified on GPU/Metal from a CPU-only host (CUDA `bin_bcast` `#32804` hits `~79k+` context above AvaNevis's `32,768`-token window).
- **Ollama (`v0.40.18`, `MIT`) & Inkling evaluation (not integrated):** Upstream `ollama/ollama` added `inkling-2-mini` in `v0.40.17` (`2026-11-10`, Apple Silicon only) and updated Metal MLX kernels plus embedded `llama.cpp b12651` in `v0.40.18` (`2026-11-24`, `sha256sum.txt` `b1764522...`). However, discrete NVIDIA CUDA Inkling support (`ollama/ollama#19909`) remains unmerged as of `2026-11-26` alongside open CUDA (`#19915`) and Apple Silicon M2 Pro / M4 Max MLX (`#19900`, `#19820`) issues; release archives are `189 MB` (`ollama-darwin.tgz`) to `1.65–1.95 GB` (Linux `.tar.zst` / Windows `.zip` / `.exe`); and Ollama's persistent daemon + `ollama.com` registry/cloud-launch architecture conflicts with AvaNevis's single-slot `summary-process-slot.js` lifecycle, ephemeral `LLAMA_API_KEY` loopback isolation, and HF SHA-256-pinned GGUF catalog where stock `llama.cpp b12631` already supports `Inkling-2-Mini-IQ4_NL.gguf`.
- **Other ecosystem holds (`0` OSV/npm/Dependabot findings):**
  - **Electron (`46.0.0-alpha.11`):** Held (`npm view electron dist-tags`: `latest: 45.5.0`, `beta: 45.0.0-beta.7`, `alpha-46-x-y: 46.0.0-alpha.13` — no stable `46.x` yet; Linux `safeStorage` prefix guard and 3-OS smoke required).
  - **FFmpeg (`8.1.2`) & `pip` (`26.3`):** `shaka-project/static-ffmpeg-binaries` remains at `n8.1.2-2` (`8.1.2`) while `GyanD/codexffmpeg` is at `9.1`, so no matched 3-OS release `> 8.1.2` exists; `pip 26.3` stays current.
  - **macOS-compiled wheels & Python 3.11 ceilings:** Held `pyobjc-*==12.2.2` (`13.1`), `mlx`/`mlx-metal==0.32.4` (`0.32.5`), `charset-normalizer==3.5.2` (`3.5.3`), and `regex==2026.11.19` (`2026.11.25`) pending native macOS closure/Metal/TCC verification; Python 3.11 / upstream ceilings (`av==18.1.1`, `numpy==2.4.6`, `scipy==1.17.1`, `networkx==3.6.1`, `huggingface-hub==1.33.0`, `mpmath==1.3.0`, `tiktoken==0.3.3`) and Parakeet/Pyannote/Linux-CUDA catalogs remain unchanged.
  - **Rust (`speakrs = "=0.7.0"`) & Swift (`AudioCaptureHelper`):** `speakrs 0.8.1` (`ort ^2.0.0-rc.15`) remains held pending full 3-OS native CUDA/CoreML requalification; OSV.dev batch check across all `409` pinned PyPI + crates.io lock entries returned `0` findings (`cargo` CLI not installed on this host); Swift `AudioCaptureHelper` has zero external dependencies.

### Automated checks executed on headless CPU-only Linux (2026-11-26)

- `npm run test:syntax` (`84` JS files under `src/`) & `npm run test:python-syntax` (`backend/` recursive): exited `0`.
- Pure-Node JS tests (`93` test files, explicitly skipping the `4` Electron `BrowserWindow`-spawning suites `chat-helpers.test.js`, `electron-preload-smoke.test.js`, `import-renderer.test.js`, `history-detail-interaction.test.js`): `1,410` tests (`1,409 passed, 0 failed, 1 skipped`), exited `0`.
- `npm run test:python` (with updated `filelock==4.3.1` and `packaging==26.4` in `.venv`): `1,018 passed, 8 skipped`, exited `0`.
- `.venv/bin/python scripts/check-build-requirements-closure.py linux windows`: exited `0` (`ok requirements-linux-build.txt`, `ok requirements-windows-build.txt`; native `macos` closure requires macOS).
- `npm audit --omit=dev` & `npm audit`: both exited `0` (`0` vulnerabilities); `gh api repos/AmirArshad/meeting-transcriber/dependabot/alerts?state=open --jq 'length'` returned `0`; OSV.dev query across `409` pinned PyPI + `Cargo.lock` entries returned `0` findings.
- `node scripts/extract-dependency-inventory.js --list` & `RELEASE_LEGAL_DIR=<tmp> node scripts/stage-release-legal-assets.js` (FFmpeg `8.1.2` source SHA-256 verified, `avanevis-legal-3.1.0.zip` staged cleanly in temp dir and cleaned up): exited `0`.
- `.venv/bin/python scripts/agents/validate_setup.py`: exited `0`.

## CachyOS Linux Dependency Upgrade & Full E2E Qualification (2026-11-29)

Executed on CachyOS Linux x86_64 (kernel `7.3.6-3-cachyos`, Hyprland/Wayland, PipeWire `1.6.12`, NVIDIA GeForce RTX 4070 `12,282 MiB` VRAM, driver `620.73.04`, Node `v26.13.1`, npm `11.20.0`, `.venv` Python `3.11.16`, Rust `1.89.0`) starting from `release/3.2` `1ab5ad0`. All E2E runs used isolated temporary profiles (`~/.config/avanevis` untouched); `package.json` stays at `3.1.0` pending cross-platform release cut.

### Dependency upgrades & confirmed holds

- **Upgraded (`requirements-linux-build.txt`, `requirements-windows-build.txt`, `requirements-macos-build.txt`, `legal/PYTHON-BUNDLED-PACKAGES.md`):**
  - `filelock` `4.3.1` → `4.3.2` (`py3-none-any`, `>=3.11`, zero deps).
  - `httpx` `0.28.1` → `0.29.0` (`py3-none-any`, `>=3.10`).
  - `ctranslate2` `4.8.5` → `4.9.1` (`requirements-linux-build.txt`, `requirements-windows-build.txt`; adds Blackwell CUDA 12 targets). Verified exact 4-segment & text parity against `4.8.5` baseline on `tests/fixtures/speakrs-two-speaker-16k.wav` in both CPU (`int8`) and managed CUDA 12 (`float16`); native Windows hardware parity remains a Windows-host check.
  - Regenerated `legal/PYTHON-BUNDLED-PACKAGES.md` (`68` direct pins).
- **Rust (`native/speakrs-cli/Cargo.lock`, `native/speakrs-cpu-smoke/Cargo.lock`):** Updated compatible patch crates under `cargo +1.89.0` (`allocator-api2 0.2.22`, `cc 1.12.0`, `crc32fast 1.5.6`, `find-msvc-tools 0.1.16`, `pest* 2.9.7`, `zlib-rs 0.6.9`) while keeping `speakrs = "=0.7.0"`. `cargo +1.89.0 test --locked` (`8` unit + `1` integration), `cargo audit --deny warnings` (`0` findings on `110` and `72` crate deps), and `RUSTUP_TOOLCHAIN=1.89.0 node scripts/run-speakrs-cpu-smoke.js` (`6` segments) passed.
- **Confirmed holds (`0` npm/Dependabot/PyPI/Rust advisories):** Electron `46.0.0-alpha.11` (npm `latest: 45.5.0`, `alpha-46-x-y: 46.0.0-alpha.14`; no stable 46.x), FFmpeg `8.1.2` (`shaka-project` tops at `n8.1.2-2`), CPython `3.11.18+20261124` & `pip 26.3`, `onnxruntime 1.31.1` (Windows ETW gate), `speakrs =0.7.0` (`0.8.1` uses `ort ^2.0.0-rc.15`), macOS-compiled wheels (`pyobjc-* 12.2.2`, `mlx`/`mlx-metal 0.32.4`, `charset-normalizer 3.5.2`, `regex 2026.11.19`), Python 3.11 ceilings, and `llama.cpp` `b12631`.

### Automated suites, audits & Linux packaging (after edits)

- `npm run test:all`: exit `0` — JS `1,421 passed, 0 failed, 1 skipped` of `1,422` (including all `4` real Chromium `BrowserWindow` suites); Python `1,022 passed, 4 skipped`; JS and Python syntax checks clean.
- `.venv/bin/python scripts/agents/validate_setup.py`: exit `0`.
- `.venv/bin/python scripts/check-build-requirements-closure.py linux windows`: exit `0`.
- `npm audit --omit=dev` & `npm audit`: `0` vulnerabilities.
- `pip_audit_inventory.py`: `0` findings across `requirements-linux-build.txt`, `requirements-windows-build.txt`, `requirements-macos-build.txt`, `parakeet-linux-cuda`, `parakeet-macos-metal`, `parakeet-windows-cuda`, `pyannote-win32-x64`, `pyannote-darwin-arm64`, and `bootstrap`; canary `--expect-findings` exited `0`.
- `.venv/bin/python scripts/qualify-onnx-vad.py --worker --candidate-version 1.31.1`: exit `0`.
- Electron `46.0.0-alpha.11` `safeStorage` fixture (`gnome_libsecret` active): `async-roundtrip`, `async-write`, and `restart` reported `available: true, protectedByAppPolicy: true, roundTrip: true, format: "v11"`; `basic_text` (`v10`) and unavailable-D-Bus (`v10`) reported `protectedByAppPolicy: false`.
- `RUSTUP_TOOLCHAIN=1.89.0 npm run build:linux` & `npm run verify:linux:packaged`: exit `0`; `RELEASE_LEGAL_DIR=<tmp> node scripts/stage-release-legal-assets.js` exit `0` (`avanevis-legal-3.1.0.zip` + FFmpeg `8.1.2`). Packaged Python verified: `3.11.18`, `OpenSSL 3.5.9`, `SQLite 3.54.1`, `expat_2.11.0`, `filelock 4.3.2`, `httpx 0.29.0`, `ctranslate2 4.9.1`, `onnxruntime 1.31.1`, `faster_whisper 1.2.1`.

| Pre-cut `3.1.0` Artifact | Bytes | SHA-256 |
|---|---:|---|
| `AvaNevis-Setup-3.1.0.AppImage` | 364,988,526 | `3af902a85d151942316ddbd1621b263260396e63c0b117cde78fd15aced31ad3` |
| `AvaNevis-Setup-3.1.0.pkg.tar.zst` | 333,166,179 | `de9ea90e901231b5a0a002aef3127fcb6bf2c299294b6cca0a83906c61c36d20` |
| `AvaNevis-Setup-3.1.0.deb` | 274,959,112 | `fe65d9d3ee55edc3693b624a1da34a5c4e7112e0205c16b91559e9a88d8994e1` |

### Hardware, local model & live packaged UI acceptance (isolated profile)

- **PipeWire capture & recovery:** Packaged `audio.linux_recorder` + FFmpeg `8.1.2` recorded `6.61s` from `pulse-monitor:avanevis_e2e_sink.monitor` (`Integrity check: OK (6.6s, opus)`), `meeting_manager.py scan` registered the recording, `cancel` discard left no `.opus`, and `SIGKILL` mid-capture recovered `3.008s` via `audio.capture_recovery` (`Integrity check: OK (3.0s, opus)`).
- **Whisper & Speakrs 0.7.0 CUDA:** Packaged `faster_whisper_transcriber` produced matching `4`-cue transcripts on CPU (`int8`) and managed CUDA 12 (`device: cuda`, `computeType: float16`), and failed closed when `AVANEVIS_LINUX_CUDA_REQUIRED=1` was invoked with `--device cpu`. Packaged `speakrs-cli` `0.7.0` CUDA (`exclusive_speaker_diarization`) ran via `diarization.guided_transcription` on the `14.22s` fixture (`1` speaker label, `6` segments, `.captions.json` + `.speakers.json`).
- **RTX 4070 (`12,282 MiB`) device fit & `bonsai-2.5-27b-q2-0` native 32k qualification (`b12631` CUDA 12.8):**
  - `getSummaryModelFit` classified `qwen3.5-9b-q4-k-m`, `qwen3.5-4b-q4-k-m`, `bonsai-2-9b-q2-0`, `gemma-4-e4b`, `gemma-4-12b`, and `bonsai-2.5-27b-q2-0` as `likely_fits`, `ministral-3-14b` as `tight`, and `gemma-4-26b-a4b`, `qwen3.8-27b`, and `inkling-2-mini` as `needs_more_memory` (`blocked: true`).
  - `setupSummaryModel` downloaded and SHA-256-verified `llama-b12631-bin-ubuntu-cuda-12.8-x64.tar.gz`, `cudart-llama-b12631-bin-ubuntu-cuda-12.8-x64.tar.gz`, and `Ternary-Bonsai-2.5-27B-Q2_0.gguf` (`7,673,194,848` B) and passed the 32,768-context smoke (`status: "ready"`).
  - `llama-cli` 32k CUDA returned `READY` (`160.1 t/s` prompt, `37.3 t/s` gen). Loopback `llama-server` (`127.0.0.1`, `LLAMA_API_KEY`) used `9,550 MiB` VRAM at 32k (`minLinuxCudaRuntimeBytes: 9550 * MiB` recorded in `src/ai-addon-state.js`), returned HTTP `401` when unauthenticated, passed Grounded Chat (`answered`, `1` `[E1]` citation), follow-up Grounded Chat (`answered`, `1` `[E1]` citation), and General Chat (`answered`, `0` citations), and exited `0` on `SIGTERM`.
  - English summary probe (`tests/fixtures/summary-context-qualification-en.md`) produced valid structured JSON (`topics` preserved `"before Tuesday"`; `action_items` shortened `due` to `'Tuesday'`, matching Bonsai 2; English summaries remain gated in `summary-language-v4`).
- **`gemma-4-12b`, `qwen3.5-9b-q4-k-m`, `summary-process-slot` (`A4`), & exports:**
  - `gemma-4-12b` on `b12631` CUDA 12.8 (`8,204 MiB` VRAM at 32k) passed Grounded QA, General Chat, and `SIGTERM` exit `0`.
  - `qwen3.5-9b-q4-k-m` generated valid English summaries in both `other` and `meeting` templates.
  - `createSummaryProcessSlot` with resident `gemma-4-12b` reported `2,814 MiB` free VRAM and resident-model guidance; `ensureExited` after `SIGTERM` released the slot cleanly (`11,021 MiB` free VRAM).
  - `serializeTranscriptToJson` (`schemaVersion: 1`, `format: "avanevis-transcript"`) verified `includeSpeakers: true/false`, speaker rename `summary.stale: true`, `4` caption cues, and zero host paths (`/home/`, `/tmp/`); `.srt` (`438` B) and `.vtt` (`446` B, `<v Hazel>`) verified.
- **Live packaged Electron & AppImage on Hyprland/Wayland:** `dist/linux-unpacked/avanevis` booted against the isolated profile, rendered `Design Review Sync` in History, `Bonsai 2.5 27B` / `Gemma 4 12B` / RTX 4070 CUDA in Settings, and `Chat` with `0` console errors and `0` exceptions; `AvaNevis-Setup-3.1.0.AppImage` ran cleanly for `10s` without host `fuse2`, with zero orphaned processes.

## macOS arm64 Dependency Updates, Inkling 2 Mini Fix & Full E2E Qualification (2026-11-29)

Executed on an **Apple M4 Pro (`48 GiB` unified RAM, `macOS 26.7.3` `25G342`)** host (`Node v26.13.1`, `npm 11.20.0`, `.venv` CPython `3.11.18`, Swift `6.4`, Rust `1.89.0`) on `release/3.2` (`package.json` still `3.1.0` for pre-cut qualification).

### Applied macOS dependency updates & security/runtime baselines

- **`requirements-macos-build.txt` + `legal/PYTHON-BUNDLED-PACKAGES.md` (`68` direct pins):**
  - Updated coordinated PyObjC 7-package set (`pyobjc-framework-ScreenCaptureKit`, `CoreAudio`, `AVFoundation`, `pyobjc-core`, `Cocoa`, `CoreMedia`, `Quartz`) from `12.2.2` to `13.1`.
  - Updated `mlx` & `mlx-metal` from `0.32.4` to `0.32.5`, `charset-normalizer` from `3.5.2` to `3.5.3`, and `regex` from `2026.11.19` to `2026.11.25`.
  - Verified native PyObjC ScreenCaptureKit permission probe (`check_screen_recording_permission() -> True`), `backend/check_permissions.py --skip-screen-recording-check` (`all_granted: true`, `desktop_audio.backend: "swift"`), and MLX `0.32.5` (`Device(gpu, 0)`).
  - Upstream holds unchanged: Electron `46.0.0-alpha.11` (`latest: 45.5.0`, `alpha-46-x-y: 46.0.0-alpha.14`), FFmpeg `8.1.2`, `onnxruntime==1.31.1`, `speakrs = "=0.7.0"`, `soxr==1.1.0`, `build/parakeet/macos-metal.lock.json`.
- **Closure, audit, Rust & Electron Keychain gates:**
  - `.venv/bin/python scripts/check-build-requirements-closure.py macos windows` -> `ok requirements-macos-build.txt`, `ok requirements-windows-build.txt`.
  - `.venv/bin/python scripts/pip_audit_inventory.py` -> `0` findings across all 9 inventories (`requirements-*-build.txt`, `parakeet-*`, `pyannote-*`, `bootstrap`); canary `tests/fixtures/dependency-inventory/vulnerable-parakeet.lock.json` flagged all `8/8` expected CVEs.
  - `npm audit --omit=dev` & `npm audit` -> `0 vulnerabilities`.
  - `cd native/speakrs-cli && cargo +1.89.0 test --locked` (`8` unit + `1` integration passed), `cargo audit --deny warnings` (`0` findings on `speakrs-cli` `110` deps and `speakrs-cpu-smoke` `72` deps), `RUSTUP_TOOLCHAIN=1.89.0 node scripts/run-speakrs-cpu-smoke.js` (`6` segments passed).
  - `tests/fixtures/electron/token-migration-smoke.js` (`async-roundtrip`, `async-write`, `restart`) -> exit `0`, Keychain `available: true, protectedByAppPolicy: true, roundTrip: true, format: "v10"`.

### Inkling 2 Mini fixes & native `b12631` Metal 32k model qualification

- **`llama.cpp` `b12631` vs `b12844` A/B check & Inkling 2 Mini root-cause fixes:**
  - Tested `inkling-2-mini` side-by-side on `ggml-org/llama.cpp` `b12631` vs `b12844` Metal: even on `b12844`, `--reasoning off --reasoning-budget 0` still looped/failed on structured output (`141.64s` -> `malformed_json`), while `b12631` and `b12844` behaved identically under `--reasoning auto --reasoning-effort minimal --reasoning-budget 256`. Kept `b12631` pinned to preserve the audited Linux CUDA 12.8 ELF closure.
  - **Root cause 1 (`backend/summaries/summary_language.py`):** `check_summary_language` fixed `--predict 96`, exhausting tokens inside `[Start thinking]` under `b12631` minimal reasoning (`SummaryLanguageError: Summary language check was indeterminate`). Fixed by adding bounded reasoning headroom (`96 + min(reasoningBudget, 512)`, i.e. `352` for Inkling) when `disableThinking is False`.
  - **Root cause 2 (`backend/summaries/llama_runtime.py`):** `strip_llama_prompt_echo` matched full first-line prompt echoes and missed when `llama-cli` truncated single-line prompts at `>80` chars (`... (truncated)`), leaking banner noise. Added bounded 80-char prefix fallback gated on `... (truncated)`.
  - Unit regression coverage added in `tests/python/test_summary_language.py` and `tests/python/test_summary_llama_runtime.py` (`178 passed` across summary test files).

| Model ID | 32k Setup Smoke | Peak RSS (`MiB` / `GiB`) | Grounded Chat / Follow-up / General / `SIGTERM` | English Summary Probe (`summary-context-qualification-en.md`) | Catalog Action / Notes |
|---|---|---|---|---|---|
| `inkling-2-mini` | `7.57s` | `19,200,425,984 B` (`17.88 GiB`) | PASS (`401` check, `[E2] 00:18`, `[E1] 00:00`, follow-up `[E3] 00:36`, untimed `summary` cite, `0`-cite General, `llama-cli` fallback, `createSummaryProcessSlot` `hasOutstanding: false`) | `meeting` `50.29s`, `other` `51.16s` PASS (`"before Tuesday"` preserved) | Remains Chat-only in `summary-language-v4` pending Win/Linux language qualification |
| `gemma-4-e4b` | `0.65s` | `5,378,392,064 B` (`5.01 GiB`) | PASS | `12.70s` PASS (`"before Tuesday"` preserved) | Promoted `darwin-arm64` from `b12606` to unified `b12631` in `src/ai-addon-state.js` |
| `gemma-4-12b` | `1.02s` | `8,464,793,600 B` (`7.88 GiB`) | PASS | `27.54s` PASS (`"before Tuesday"` preserved) | Promoted `darwin-arm64` from `b12606` to unified `b12631` in `src/ai-addon-state.js` |
| `bonsai-2.5-27b-q2-0` | `1.66s` | `10,332,700,672 B` (`9.62 GiB`) | PASS | `41.98s` PASS (`"before Tuesday"` preserved) | Recorded `minRuntimeBytes: 10332700672` in `src/ai-addon-state.js` |
| `ministral-3-14b` | `3.78s` | `13,736,656,896 B` (`12.79 GiB`) | Grounded 1, General, `SIGTERM` PASS; Follow-up `"Go deeper on what Avery and Casey are doing."` triggered fail-closed `verification_failed` (`missing_citations` on uncited bullet list after repair pass) | `34.88s` (hallucinated year `2023-10-06` in `due`) | Remains summary-language-gated in `summary-language-v4`; fail-closed citation guard verified |
| `gemma-4-26b-a4b` | `1.73s` | `15,774,154,752 B` (`14.69 GiB`) | PASS | `13.64s` PASS (`"before Tuesday"` preserved) | Remains summary-language-gated pending cross-platform language qualification |
| `qwen3.8-27b` | `3.10s` | `13,512,998,912 B` (`12.58 GiB`) | PASS | `67.94s` PASS (`"before Tuesday"` preserved) | Remains summary-language-gated pending cross-platform language qualification |

### Pre-cut `3.1.0` macOS arm64 installers (`RUSTUP_TOOLCHAIN=1.89.0`)

`npm run build:mac`, `npm run verify:mac:packaged`, and `npm run verify:mac:installer` exited `0`. Packaged `AvaNevis.app/Contents/Resources/python/bin/python3` verified CPython `3.11.18`, `OpenSSL 3.5.9`, `SQLite 3.54.1`, `expat_2.11.0`, `pyobjc-* 13.1`, `mlx`/`mlx-metal 0.32.5`, `charset-normalizer 3.5.3`, `regex 2026.11.25`, `filelock 4.3.2`, `httpx 0.29.0`, `packaging 26.4`, `typer 0.29.3`, `soxr 1.1.0`, `sounddevice 0.5.6`, `certifi 2026.11.20`, with `torch` pruned (`ImportError`).

| Artifact | Size (bytes) | SHA-256 |
|---|---|---|
| `AvaNevis-Setup-3.1.0.dmg` | 994,650,639 | `3e1ea0fadd91bd41a998d58b5c5e34fe75f1342a97f700edc0218b96842f693a` |
| `AvaNevis-Setup-3.1.0.zip` | 960,577,736 | `338a91ee4bb27f01434577d1abd94624fa6c86a2932b1aa6b25014c8bfe6a831` |

### Hardware audio, Speakrs CoreML & live packaged CDP UI acceptance (isolated profile)

- **Packaged hardware capture & recovery:** Mic-only (`MacBook Pro Microphone`, id `1`) recorded `4.01s` (`45,814 B` valid `.opus`); desktop-only (`coreaudio_tap` via packaged Swift helper) recorded `10.09s` (`160,259 B`, `peakLevel: 0.7329`, `0` dropped chunks) + packaged MLX Whisper Small Metal transcription; mixed `mic-and-desktop` recorded `8.10s` (`103,273 B`, `peakLevel: 0.7142`, `0` dropped chunks) + MLX Whisper Small Metal transcription; cancel/discard exited `0` with no `.opus`; `SIGKILL` mid-capture recovered `2.99s` (`35,020 B` playable `.opus`) via `audio.capture_recovery`; `meeting_manager.py scan` exited `0`.
- **Packaged Speakrs CoreML:** `setupDiarizationAddon` reached `ready`; packaged `diarization.guided_transcription --engine speakrs --require-device mps` exited `0` (`device: "coreml"`, `speakerCount: 1`, `segments: 1`, `captionsCount: 1`).
- **Live packaged Electron CDP UI & screenshots (`0` console errors, `0` uncaught exceptions, `0` orphaned processes):**
  - **Settings (`Summaries & Chat`):** `Check this device` reported `48.0 GB total` unified RAM, rendered all `10` cards across `Compact`, `Balanced`, and `High-Capability` with `Ready` badges on `Inkling 2 Mini` and `Bonsai 2.5 27B`; switching models while `Inkling 2 Mini` was loaded displayed `Free memory` and the `"Unload loaded model?"` confirmation modal (`#summary-unload-confirm-title`).
  - **History & Modals:** Verified `Design Review Sync` (2 speakers, audio preview `00:01` toggle to `❚❚ 00:01` + `"Sample"` caption; untagged Prepare summary modal showing 11 summary formats defaulting to `other` plus explicit Chat-only policy notice for Inkling 2 Mini on `darwin-arm64`) and `Orion Pilot Sync` (tagged `Meeting`, Prepare summary defaulting to `meeting` with `interview` override, and **Save transcript as** modal showing `.md`, `.txt`, `.json`, `.srt`, `.vtt` all enabled).
  - **Chat:** `Inkling 2 Mini` Grounded Chat + multi-turn follow-up rendered clickable citation pills in prose (`Orion Pilot Sync · 00:18`, `00:00`, `00:36`) and expandable `Sources` drawer with `Loaded · Inkling 2 Mini` + `Unload` pill; `Bonsai 2.5 27B` **General chat (no recordings)** returned an uncited answer and unloaded cleanly to `unloaded`.
- **Structured JSON, SRT & VTT export (`src/main/file-export-ipc.js`):** Verified `save-transcript-as` `.json` (`schemaVersion: 1`, `format: "avanevis-transcript"`, `includeSpeakers: true/false`, `3` cues, zero `/Users/`, `/tmp/`, or `/private/` host paths), `.srt`, `.vtt` (`<v Speaker 1>`), and post-speaker-rename (`Speaker 1` -> `Avery Lin`) `.json` (`summary.stale: true`) & `.vtt` (`<v Avery Lin>`).

## Windows 11 qualification in progress (2026-11-29)

**Host and scope:** `release/3.2` at `e6f5b5f`, pre-cut app version `3.1.0`; Windows 11 Pro x64 `10.0.26300`, NVIDIA RTX 4070 (12,282 MiB, driver `621.40`), Node `22.15.0`, npm `10.9.2`, repo Python `3.11.9`. These are partial results, not completion of the Windows release gate. The isolated application profile and detailed local logs are under ignored `logs/v3.2-windows-qualification/` on this machine.

- `npm ci` passed; `npm run test:all` exited 0: JavaScript **1,417 passed, 5 skipped**, Python **1,023 passed, 5 skipped**, with JavaScript and Python syntax checks clean. `py -3.11 scripts/agents/validate_setup.py` and Windows build-requirements closure passed. Both npm audits had zero findings; the exact Windows build and Windows Parakeet inventories had zero `pip-audit` findings; both Rust lockfiles passed `cargo audit --deny warnings`; GitHub reported zero open Dependabot alerts. `npm outdated` showed only the previously documented Electron hold. No dependency pins were changed in this session.
- Isolated Electron 45.5.0 → 46.0.0-alpha.11 DPAPI migration, restart, and legacy downgrade read passed. The unsigned `npm run build` exited 0 and produced the pre-cut Windows installer, blockmap and updater metadata; `latest.yml` SHA-512 matched the installer. The unpacked Python reported **3.11.18**, ONNX Runtime **1.31.1**, and CTranslate2 **4.9.1**, with the transcription import enforcing the telemetry opt-out. The full `verify-windows-installer.ps1` refused to run because it requires a disposable GitHub Actions runner: actual install/uninstall and installed-payload verification remain open. The package was not signed.
- Packaged-runtime Whisper Small on the same synthetic fixture produced exactly matching four timestamped segments for CTranslate2 **4.8.5** and **4.9.1**, independently on CPU `int8` and CUDA `float16`. This used the existing local CUDA 12 DLLs for the direct comparison; the separate packaged-app paths below also used CUDA.
- Packaged Windows recorder probes passed desktop-only, mixed, and mic-only stop, plus desktop-only cancel with no output file. An intentionally killed mic-only recorder produced a discoverable capture and recovered a **6.144 s** Opus file. Windows re-enumerated audio devices during the session; a stale selection was rejected by preflight, and a refreshed selection succeeded. The first test harness used device IDs from a different Python environment and failed; the passing runs used IDs enumerated by packaged Python. These checks do not replace extended physical-speaker or unplug acceptance.
- In an explicitly isolated Electron profile, the packaged app imported the synthetic fixture through the native file chooser, set up Speakrs, transcribed with CUDA Whisper, and wrote a completed CUDA Speakrs sidecar. A separate live mic + desktop recording carrying the played fixture completed with CUDA Whisper and Speakrs. The speaker row showed **Sample**, and its preview remained active after 5.5 seconds. A native Structured JSON save dialog produced a parseable export with the transcript and no host paths. Device-fit badges appeared on this RTX 4070.
- **Bonsai 2 9B** and **Bonsai 2.5 27B** installed and passed setup on Windows CUDA using `b12631`. Grounded Chat returned fixture-based answers with timestamp citations; the 9B follow-up carried its context. General Chat with no recordings declined a question about recording contents. The visible unload-before-download prompt released the resident model and its server exited before the next setup. **Qwen3.5 9B** installed and generated an English summary in the untagged recording's selected General (Other) format. These are bounded fixture checks, not a cross-language or model-quality qualification.
- **Gemma 4 E4B** finished its normal Windows setup using the existing `b12606` runtime, but no Chat or `b12631` comparison was run. The session stopped at the user's request. The isolated profile retains installed test models and recordings for continuation.

**At this stopping point:** installer verification, Gemma adoption and further lifecycle checks remained open. The continuation immediately below records subsequent results and current limits. ONNX Runtime `1.32.0` stays held pending its guarded active-ETW check and Linux parity.

### Windows continuation: shared Gemma runtime (2026-11-29)

On the same Windows 11 RTX 4070 host and isolated profile, Gemma 4 E4B and 12B completed native `b12606` versus `b12631` CLI comparisons at **32,768 tokens**, `--fit off`, and CUDA. Both runtimes returned `READY`; `b12631` diagnostics showed CUDA0 allocation of approximately **3,544 MiB** for E4B and **8,015 MiB** for 12B. The pinned `b12631` loopback server answered grounded fixture prompts for each model, and each produced an English fixture summary. These small probes do not qualify additional summary languages or longer-context quality.

Windows Gemma E4B/12B now use the same pinned `b12631` runtime as the other shared models; existing Qwen runtime and summary-language gates remain unchanged. After the change, `npm run test:all` exited 0 (JavaScript **1,417 passed / 5 skipped**, Python **1,023 passed / 5 skipped**, syntax clean), and the unsigned pre-cut `npm run build` exited 0. The rebuilt packaged app recognized both models previously installed under `b12606` as ready with the shared runtime, generated cited grounded Chat answers with each, and unloaded the resident 12B server. Its command line confirmed the `b12631` Windows CUDA runtime and 32k context. Installer metadata SHA-512 matched the rebuilt installer.

A real E4B 32k server launched through the packaged Windows Job Object helper became healthy and registered an active job. Forcibly ending its launcher caused the job probe to report no active processes and the loopback server to stop. In the isolated app, canceling a new Qwen 4B setup stopped the downloader and removed its partial files, leaving the model unconfigured. A separate forced exit of the isolated packaged app during active E4B Chat also left neither its launcher nor server running after three seconds. Other cancellation stages remain unverified.

The first disposable-runner qualification ([run 46318287670](https://github.com/AmirArshad/meeting-transcriber/actions/runs/46318287670)) exposed a frontend test race: a fixed 30 ms delay canceled before the runner had started generation. The test now waits for the generation callback. The focused test and full Windows suite passed, and [run 46319417375](https://github.com/AmirArshad/meeting-transcriber/actions/runs/46319417375) passed all jobs on `2e74bea`, including Windows NSIS install, installed-payload verification and uninstall. That run predates the Gemma runtime change. All jobs passed on runtime-change commit `e479bf4` in [run 46321217467](https://github.com/AmirArshad/meeting-transcriber/actions/runs/46321217467), including the Windows frontend, packaged payload, and NSIS install/uninstall steps and the macOS DMG verification.

**Remaining limits:** Windows 10 and 16–24+ GiB CUDA hosts were not available; Inkling and larger-model native checks, extended physical audio acceptance, and additional summary-language qualification remain open or gated. The package remains unsigned and at pre-cut version `3.1.0`. No release tag or publication has been performed.

## Return-to-PC/Mac Ordered Qualification Runbook

Run the steps below on each target hardware host before cutting `v3.2.0` (while `package.json` stays `3.1.0` for pre-cut verification, then repeat final release-version checks after the authorized bump to `3.2.0`):

### 1. Windows 10/11 x64 (with NVIDIA CUDA GPU)

1. `npm ci && npm run test:all` (must exit `0`, including all Electron `BrowserWindow` suites)
2. `py -3.11 scripts/agents/validate_setup.py` and `py -3.11 scripts/check-build-requirements-closure.py windows`
3. `npm audit --omit=dev && npm audit`
4. Electron `DPAPI` smoke: `node scripts/run-electron-token-migration-smoke.js` (`tests/fixtures/electron/token-migration-smoke.js`)
5. Pre-cut build & installer check: `npm run build` (verifying bundled standalone CPython `3.11.18+20261124`) and `powershell -ExecutionPolicy Bypass -File scripts/verify-windows-installer.ps1`
6. Native hardware / UI acceptance on isolated profile:
   - Recording capture + Whisper transcription (CPU & CUDA) + Speakrs setup & diarization
   - Summaries & Chat on `b12631` CUDA 12.4: `bonsai-2-9b-q2-0`, `bonsai-2.5-27b-q2-0` (32k setup, Chat, English summary, Job Object exit, cancel cleanup), `gemma-4-e4b` / `gemma-4-12b` (for `b12631` adoption decision), and any 16–24+ GiB host models (`ministral-3-14b`, `gemma-4-26b-a4b`, `qwen3.8-27b`, `inkling-2-mini`)
   - Interactive UI: device fit badges, unload-before-download modal, Chat direct fit / follow-ups / granular timestamps / General Chat mode, ≥5 s speaker voice samples + `"Sample"` caption, always-available Summary format dropdown, and **Save transcript as -> Structured JSON (`.json`)** native dialog + payload spot-check (confirm no host paths in exported JSON)
   - Only if qualifying held Python upgrades: `powershell -ExecutionPolicy Bypass -File scripts/qualify-windows-onnx.ps1` (ETW telemetry) and `ctranslate2` CPU/CUDA parity

### 2. macOS arm64 (Apple Silicon, macOS 15+) — Completed on pre-cut `3.1.0` (`2026-11-29`)

1. [x] `npm ci && npm run test:all` (exit `0`, re-run after all edits)
2. [x] `.venv/bin/python scripts/agents/validate_setup.py` and `.venv/bin/python scripts/check-build-requirements-closure.py macos`
3. [x] `npm audit --omit=dev && npm audit` (`0 vulnerabilities`)
4. [x] Electron Keychain smoke: `tests/fixtures/electron/token-migration-smoke.js` (`async-roundtrip`, `async-write`, `restart`)
5. [x] Pre-cut build & verifiers: `RUSTUP_TOOLCHAIN=1.89.0 npm run build:mac` (CPython `3.11.18`), `npm run verify:mac:packaged`, and `npm run verify:mac:installer`
6. [x] Native hardware / UI acceptance on isolated profile:
   - Microphone-only, desktop-only (`coreaudio_tap`), and mixed-source hardware capture + cancel/discard + `SIGKILL` recovery + MLX Whisper Small + Speakrs CoreML
   - Native Metal 32k checks on `b12631` across `inkling-2-mini`, `gemma-4-e4b` & `gemma-4-12b` (promoted `darwin-arm64` to `b12631`), `bonsai-2.5-27b-q2-0` (`9.62 GiB` RSS recorded), `ministral-3-14b`, `gemma-4-26b-a4b`, and `qwen3.8-27b`
   - Interactive UI via CDP: Settings device fit & library, History speakers, Prepare summary format picker, Chat modes/citations/unload, and Structured `.json` + `.srt` + `.vtt` exports
   - ScreenCaptureKit / CoreAudio permission smoke with updated `pyobjc-* 13.1` (`mlx`/`mlx-metal 0.32.5`)
7. [ ] Re-run `npm run build:mac`, `verify:mac:packaged`, and `verify:mac:installer` once `package.json` is bumped to `3.2.0` at release cut.

### 3. Linux x86_64 Desktop (CachyOS / Omarchy with NVIDIA CUDA)

1. `npm ci && npm run test:all` (confirm all JS including the 4 Chromium `BrowserWindow` suites + Python pass after `ff47f8a`, `929b164`, and 2026-11-25 commits)
2. `.venv/bin/python scripts/agents/validate_setup.py` and `.venv/bin/python scripts/check-build-requirements-closure.py linux`
3. `.venv/bin/python scripts/pip_audit_inventory.py` and `cargo audit --deny warnings`
4. `npm run build:linux && npm run verify:linux:packaged` (verifying bundled standalone CPython `3.11.18+20261124`)
5. Native desktop & GPU checks on isolated profile:
   - `bonsai-2.5-27b-q2-0` 32k setup, VRAM floor measurement, Grounded/General Chat, and English summary check on `b12631` CUDA 12.8
   - Interactive desktop acceptance: RTX 4070 `12,282 MiB` device fit + Gemma 4 12B, unload-before-download modal, Chat direct fit / follow-ups / granular timestamps / General Chat guardrails, ≥5 s speaker samples + `"Sample"` caption, always-available Summary format dropdown, and **Structured JSON (`.json`)** save-dialog + payload spot-check
   - Optional 16–24+ GiB host checks for `ministral-3-14b`, `gemma-4-26b-a4b`, `qwen3.8-27b`, `inkling-2-mini` (or record hardware ceilings as accepted limits)
   - Only if qualifying held Python upgrades: `strace --check-network` VAD parity (`onnxruntime`) and `ctranslate2` parity

### 4. Authorized `v3.2.0` Cut Sequence (Completed `2026-11-29`)

1. [x] Update `docs/development/V3_2_QUALIFICATION.md`, `docs/releases/v3.2.0.md` (with final curated `v3.2.0` scope and accepted limits), `docs/initiatives/ROADMAP.md`, and `todo.md`.
2. [x] Bump `package.json` & `package-lock.json` (`3.1.0` -> `3.2.0`) and run `npm run legal:release-assets` (`3.2.0` legal archive).
3. [x] Run final `npm run test:all`, security/closure audits, merge `release/3.2` -> `master` with green CI, and publish release-version (`3.2.0`) installers across Windows, macOS, and Linux via the `v3.2.0` tag workflow.

---

## Release Cut & Final Pre-PR Gate (`v3.2.0`, `2026-11-29`)

### Pre-Release Diff Review & Hardening (`origin/master...release/3.2`)

A final pre-cut review across all changed files in `origin/master...release/3.2` checked performance, concurrency/race conditions, security, and privacy invariants, landing five targeted fixes with regression coverage before cutting `3.2.0`:

1. **Bounded SSE preview extraction during streaming Q&A (`backend/history_qa/qa_runner.py`):** Replaced per-token `"".join(chunks)` + multi-regex `preview_extractor(...)` evaluation inside `call_llama_server` with an accumulated `pending_raw_chars` / `80 ms` cadence gate (plus unconditional final flush at `[DONE]` / stream end), eliminating `O(N^2)` buffer joins and regex passes on long streamed answers.
2. **Materialized CJK `LIKE` fallback CTE (`backend/search/history_index.py`):** Added `MATERIALIZED` to `WITH matched AS MATERIALIZED (...)` on the CJK fallback path when `qa_stopwords` are supplied, matching `run_fts` so SQLite evaluates `matched` once across `ranked` and `recordings`.
3. **Expanded native CLI prompt-delimiter escaping (`backend/history_qa/qa_runner.py`, `tests/python/test_history_qa.py`):** Extended `format_native_chat_prompt` `"gemma"` sanitization (`re.IGNORECASE`) to neutralize Gemma 4 `<|channel>` / `<channel|>`, `<|turn>` / `<turn|>`, and `<|thought>` / `<thought|>` markers alongside `<start_of_turn>` / `<end_of_turn>`, and compiled `"mistral"` `[INST]` / `[/INST]` escaping case-insensitively.
4. **Structured JSON export privacy parity (`src/renderer/subtitle-export-helpers.js`, `tests/js/subtitle-export-helpers.test.js`):** Redacted `summary.speakerNamesHash` to `null` when `includeSpeakers === false` (while preserving `summary.stale` calculation before redaction, matching `speakers.speakerNamesHash: null`) so unsalted speaker-name SHA-256 digests are not emitted when speaker labels are excluded, and applied `stripExportPathFields` recursively to `summary.structured` as defense in depth against accidental `*Path` keys in sidecars.
5. **Fresh device-memory read & unload-modal race guards (`src/main.js`, `src/renderer/app.js`, `tests/js/summary-model-library-renderer.test.js`):** Fixed `getSummaryDeviceMemory({ fresh: true })` so `{ fresh: true }` bypasses the 30-second non-live cache after model unload, prevented concurrent `confirmUnloadSummaryModel` prompts from stacking duplicate `#summary-unload-confirm-title` overlays, and avoided tearing down `#summary-model-library` via `refreshAiAddonSettings()` when a setup/unload/remove confirmation dialog is cancelled so keyboard focus restores cleanly to the invoking control.

### Final Local Windows 11 Pre-PR Gate (`3.2.0`)

Executed on `release/3.2` after bumping `package.json` and `package-lock.json` to `3.2.0`:

| Gate | Command | Result |
|---|---|---|
| Full JS + Python + syntax suite | `npm run test:all` | **PASS** (exit `0`): JS `1,418 passed, 0 failed, 5 skipped` (of `1,423`); Python `1,024 passed, 5 skipped`; JS syntax (`84` files) & Python syntax clean |
| Agent setup validation | `py -3.11 scripts/agents/validate_setup.py` | **PASS** (exit `0`) |
| npm dependency audits | `npm audit --omit=dev` & `npm audit` | **PASS** (`0 vulnerabilities`) |
| Windows build requirements closure | `.venv\Scripts\python.exe scripts/check-build-requirements-closure.py windows` | **PASS** (`ok requirements-windows-build.txt`) |
| Release legal archive staging (`3.2.0`) | `node scripts/stage-release-legal-assets.js` | **PASS** (`ffmpeg-8.1.2.tar.xz` SHA-256 `464beb5e7bf0c311e68b45ae2f04e9cc2af88851abb4082231742a74d97b524c`; `avanevis-legal-3.2.0.zip` `11,723,742` bytes, SHA-256 `17ba160c984be73e857578d64662fa1fb4d7bf23834619bdc4cb311daaca4c15`) |
| Whitespace / conflict check | `git diff --check` | **PASS** (clean) |

### Documented Upstream Holds & Accepted `v3.2.0` Release Limits

- **Upstream holds carried into `v3.2.0`:** Electron `46.0.0-alpha.11` (stable 46.x unpublished), matched FFmpeg `8.1.2`, `onnxruntime 1.31.1`, `speakrs =0.7.0`, unified `llama.cpp b12631` across Windows/macOS/Linux (preserving Linux CUDA 12.8 ELF symbol closure), and `summary-language-v4` (`src/summary-language-policy.js`).
- **Explicitly accepted `v3.2.0` hardware/platform limits (deferred post-`v3.2.0`):**
  - Windows 10 host checks, macOS 15 host checks, and physical Omarchy desktop hardware acceptance (CachyOS RTX 4070, macOS 26.5 M4 Pro, and Windows 11 RTX 4070 gates recorded above).
  - Native 16–24+ GiB Windows/Linux CUDA checks for `ministral-3-14b` (32k), `gemma-4-26b-a4b`, `qwen3.8-27b`, and `inkling-2-mini` (qualified on 24 GB Apple Silicon Metal; gated by runtime VRAM admission on 12 GB GPUs).
  - Remaining Windows interactive permutations (multi-timestamp citations, tagged summary overrides, broader physical capture devices, and per-model mid-stream cancellation sweeps) beyond the recorded packaged & fixture checks.
  - Cross-platform summary-language expansion beyond `summary-language-v4` (Inkling 2 Mini remains Chat-only on Apple Silicon; Bonsai 2 9B, Bonsai 2.5 27B, Gemma 4, and peer models remain Chat-only until per-language structured summary validation completes).
  - Optional Windows Authenticode signing, Apple Developer ID signing/notarization (`vars.REQUIRE_SIGNED_RELEASE` unset/false), and live signed in-place updater verification across Windows NSIS, macOS `.zip`, and Linux `AppImage`.
