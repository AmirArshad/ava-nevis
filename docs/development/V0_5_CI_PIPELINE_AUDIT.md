# AvaNevis v0.5.0 GitHub Actions Pipeline Audit

**Date:** 2026-12-07 *(updated 2026-12-11 for `H-15`)*  
**Repository:** `AmirArshad/ava-nevis`  
**Scope:** Audit and `H-15` optimization record for `.github/workflows/ci.yml`, `.github/workflows/build-release.yml`, test suites (`tests/js/`, `tests/python/`, `package.json`, `scripts/check-js-syntax.js`), and packaging/verification scripts (`build/prepare-resources.js`, `build/parakeet-base-runtime.js`, `src/main/parakeet-runtime.js`, `scripts/verify-macos-packaged-app.sh`).  
**Status:** Slices 3–5 + `H-15` implemented on `release/0.5.0` (Sections 1–5 preserve the 2026-12-07 pre-`H-3`/pre-Slice-4 audit; Section 6 records the 2026-12-11 `H-15` measurements and before/after results).

> **Runner Naming Note:** Section 5 of `docs/superpowers/plans/2026-12-05-v0.5.0-release-and-store-plan.md` refers to `macos-15` in prose, whereas the actual workflows (`.github/workflows/ci.yml` lines 78 and 531; `.github/workflows/build-release.yml` line 70) execute on `macos-26` (Apple Silicon).

---

## 1. Executive Summary

1. **Slice 3 (`5aec498`, merged via `49c5238`) materially improved warm-cache CI times across all platforms**, cutting `Test Python Backend (macOS)` from `10:39` (`639s` in baseline `46867896668`) to `9:04` (`544s` in `47717811778`) and `8:33` (`513s` in `47794423474`), `Test Electron Frontend & Build Smoke` (Windows) from `4:54` (`294s`) to `2:35` (`155s` in `47717811778`), `Test Python Backend and Linux Packaging (Ubuntu)` from `8:39` (`519s`) to `7:13` (`433s` in `47717811778`), and `Security audit (speakrs-cli Cargo.lock)` from `2:11` (`131s`) to `0:17–0:18` (`17–18s`).
2. **Post-Slice-3 `build-release.yml` timings remain unmeasured:** `gh run list --workflow build-release.yml --limit 10` shows `46868336855` (`2026-12-02`, tag `v0.4.1`, commit `a56b37627cb1a735c31982f68d7ee6cb9195bb13`) is still the most recent release workflow run. No post-`a56b376` / post-`5aec498` `build-release.yml` run exists yet, and `46868336855` skipped Apple notarization/stapling (`Skipping macOS DMG notarization and stapling (no notarization credentials configured).`), so both post-Slice-3 release timings and live Developer ID signing / `notarytool` durations remain unmeasured.
3. **macOS remains the CI critical path (`8:33–9:04` warm vs `2:35–3:25` Windows frontend and `7:13–8:18` Linux):**
   - **Packaged macOS app build (`build:mac:dir`):** `3:31–3:50` (`211–230s`) warm in CI (`4:24` / `264s` baseline; `9:16` / `556s` for `build:mac` in baseline Release `46868336855`). Inside this single step:
     - `prepare-resources.js` spends **`~52–62s`** preparing standalone Python `3.13.18`, downloading `macosx_14_0_arm64` wheels into a temp wheelhouse, unpacking **`torch==2.15.0` (`627–639 MB` on disk)** plus 7 transitive packages (`~736–748 MB` total), and immediately deleting all 8 packages.
     - `electron-builder` + `build/mac-sign.js` (`@electron/osx-sign`) spends **`~143.5–150s`** in CI (`216.1s` in baseline Release before DMG/ZIP target generation) copying the `646 MB` Python runtime into `AvaNevis.app`, building `app.asar`, signing every Mach-O binary/extension, refreshing `speakrs-integrity.json`, re-sealing the outer `.app`, and running `codesign --verify --deep --strict`.
   - **Redundant Swift & ad-hoc codesign work:** CI runs `swift build -c release --arch arm64` in Step 10 (`20–22s` even on `swift-helper-*` cache hit because `actions/checkout` updates `main.swift` mtime), and then `prepare-resources.js` runs `swift build -c release --arch arm64` + `--show-bin-path` + `strip` + ad-hoc `codesign` again (`6.41–9.18s`), only for `electron-builder` / `mac-sign.js` to re-sign the binary inside `.app`.
   - **Duplicate `codesign --verify --deep --strict` walks:** `build/mac-sign.js` verifies the bundle once, `scripts/verify-macos-packaged-app.sh` verifies it **twice** (lines 26 and 133), and `scripts/verify-macos-installer.sh` mounts the DMG and runs `verify-macos-packaged-app.sh` again (totaling 5 deep bundle signature walks in a release build).
   - **Unnecessary `pip` / `torch` / Rust toolchain overhead:** `test-backend-macos` installs `torch==2.15.0` (`639 MB`) into the runner Python to run `pytest tests/python`, even though zero Python tests import `torch`; `dtolnay/rust-toolchain` installs `rustfmt, clippy` in every Rust job without ever invoking them; `native/speakrs-cli/Cargo.toml` (`lto = true`, `codegen-units = 1`) forces a `14.65–16s` LTO re-link on macOS even on a `Swatinem/rust-cache` hit (`~300 MB`), and `build-release.yml` missed the Rust cache (`99.19s` cold compile) and lacks `cache: 'pip'` on `setup-python`.
   - **Sequential monolith:** Python unit tests (`1:46–1:48`), Swift, Rust, Node, packaged `.app` build (`3:31–3:50`), `npm run test:js` (`0:45–0:46`), and packaged verification (`0:14–0:15`) all run serially on one `macos-26` runner.

---

## 2. Hosted GitHub Actions Evidence & Run Inventory

### 2.1 Recent Workflow Runs Checked (`AmirArshad/ava-nevis`)

| Workflow | Run ID | Date (UTC) | Ref / Commit | Conclusion | Key Job Durations (Elapsed) |
|---|---|---|---|---|---|
| `CI - Tests & Validation` (`ci.yml`) | `46867896668` | 2026-12-02 | `master` (`a56b376`) | `success` | macOS `10:39`, Linux `8:39`, Win FE `4:54`, Win Py `2:22`, Cargo audit `2:11`, Docs `0:34` |
| `Build & Release Installer` (`build-release.yml`) | `46868336855` | 2026-12-02 | `v0.4.1` (`a56b376`) | `success` | macOS `12:17`, Linux `6:44`, Win `5:35`, Publish `2:05`, Legal `0:25`, Speakrs `0:13` |
| `CI - Tests & Validation` (`ci.yml`) | `47691241825` | 2026-12-06 | `release/0.5.0` (`49c5238`, Slice 3 merge) | `failure` | *(Superseded before fix commits)* |
| `CI - Tests & Validation` (`ci.yml`) | `47698209244` | 2026-12-06 | `release/0.5.0` (`5a482e4`) | `success` | macOS `10:25`, Linux `7:48`, Win FE `3:03`, Win Py `2:17`, Cargo audit `0:25`, Docs `0:31` |
| `CI - Tests & Validation` (`ci.yml`) | `47717811778` | 2026-12-06 | `release/0.5.0` (`d21d428`) | `success` | macOS `9:04`, Linux `7:13`, Win FE `2:35`, Win Py `2:26`, Cargo audit `0:17`, Docs `0:35` |
| `CI - Tests & Validation` (`ci.yml`) | `47794423474` | 2026-12-07 | `release/0.5.0` (`70f9dea`) | `failure` | macOS `8:33`, Linux `8:18`, Win FE `3:25`, Win Py `2:31`, Cargo audit `0:18` (**failed**), Docs `0:34` |

- **Why `47794423474` failed:** 11 of 12 jobs succeeded (including `Test Python Backend (macOS)` in `8:33`). Only `Security audit (speakrs-cli Cargo.lock)` (`job 146544558081`) failed on `serde_json 1.0.154` advisories `RUSTSEC-2026-0649` and `RUSTSEC-2026-0650` (published `2026-12-06`).
- **Release workflow check:** `gh run list --workflow build-release.yml --limit 10` confirms `46868336855` (`2026-12-02`, tag `v0.4.1`, `a56b376`) is the latest `build-release.yml` run. **Post-Slice-3 hosted release timings remain unmeasured.**

### 2.2 Cross-Job CI Comparison (Baseline vs Post-Slice-3)

| Job (`ci.yml`) | Runner | Baseline `46867896668` (`a56b376`) | Post-Slice-3 `47698209244` (`5a482e4`, cache-warm) | Post-Slice-3 `47717811778` (`d21d428`, warm) | Latest `47794423474` (`70f9dea`, warm) | Delta (`47717811778` vs Baseline) |
|---|---|---|---|---|---|---|
| `Test Python Backend (macOS)` | `macos-26` | `10:39` (`639s`) | `10:25` (`625s`) | `9:04` (`544s`) | `8:33` (`513s`) | **`-1:35` (`-95s`)** |
| `Test Python Backend and Linux Packaging (Ubuntu)` | `ubuntu-24.04` | `8:39` (`519s`) | `7:48` (`468s`) | `7:13` (`433s`) | `8:18` (`498s`) | **`-1:26` (`-86s`)** |
| `Test Electron Frontend & Build Smoke` | `windows-latest` | `4:54` (`294s`) | `3:03` (`183s`) | `2:35` (`155s`) | `3:25` (`205s`) | **`-2:19` (`-139s`)** |
| `Test Python Backend (Windows)` | `windows-latest` | `2:22` (`142s`) | `2:17` (`137s`) | `2:26` (`146s`) | `2:31` (`151s`) | `+0:04` (`+4s`) |
| `Security audit (speakrs-cli Cargo.lock)` | `ubuntu-latest` | `2:11` (`131s`) | `0:25` (`25s`) | `0:17` (`17s`) | `0:18` (`18s`, failed) | **`-1:54` (`-114s`)** |
| `Security audit (windows-python)` | `windows-latest` | `0:45` (`45s`) | `0:52` (`52s`) | `0:57` (`57s`) | `0:49` (`49s`) | `+0:12` (`+12s`) |
| `Security audit (macos-python)` | `macos-26` | `0:22` (`22s`) | `0:35` (`35s`) | `0:34` (`34s`) | `0:37` (`37s`) | `+0:12` (`+12s`) |
| `Security audit (linux-python)` | `ubuntu-latest` | `0:20` (`20s`) | `0:29` (`29s`) | `0:26` (`26s`) | `0:24` (`24s`) | `+0:06` (`+6s`) |
| `Security audit (Parakeet locks, bootstrap pip, native catalog)` | `ubuntu-latest` | `0:25` (`25s`) | `0:18` (`18s`) | `0:20` (`20s`) | `0:15` (`15s`) | `-0:05` (`-5s`) |
| `Security audit (npm)` | `ubuntu-latest` | `0:14` (`14s`) | `0:09` (`9s`) | `0:11` (`11s`) | `0:14` (`14s`) | `-0:03` (`-3s`) |
| `Validate Documentation` | `ubuntu-latest` | `0:34` (`34s`) | `0:31` (`31s`) | `0:35` (`35s`) | `0:34` (`34s`) | `+0:01` (`+1s`) |
| *(Retired)* Pyannote closure audits | Win / macOS | `1:12` / `0:33` | *(retired)* | *(retired)* | *(retired)* | *(eliminated)* |

### 2.3 Cache Hit/Miss Evidence (Observed from Logs)

| Cache Surface | `46867896668` (Baseline macOS CI) | `47698209244` (Post-Slice-3 macOS CI) | `47717811778` (Post-Slice-3 macOS CI) | `47794423474` (Latest macOS CI) |
|---|---|---|---|---|
| `setup-python` (`pip`) | **Hit** (`~315 MB` / `330.7 MB` key `2eeafcb...`; still downloaded `mlx`/`mlx-metal` `macosx_26_0` `80.3 MB`) | **Restore-key partial hit** (`~315 MB` from `2eeafcb...`); saved `16d1f7f8...` at job end | **Primary Hit** (`~393 MB` / `412.1 MB`, key `16d1f7f8...`) | **Primary Hit** (`~393 MB` / `412.1 MB`, key `16d1f7f8...`) |
| `swift-helper-*` | *(did not exist)* | **Miss** (key `swift-helper-macOS-ARM64-7f8cd45b...`); built & saved `~37 MB` | **Primary Hit** (`~37 MB` / `38.3 MB`) | **Primary Hit** (`~37 MB` / `38.3 MB`) |
| `Swatinem/rust-cache` | **Hit** (`~277 MB` / `290.7 MB`, key `v0-rust-test-backend-macos-...`) | **Primary Hit** (`~300 MB` / `314.9 MB`, key `5711143c-f8ac5a44`) | **Primary Hit** (`~300 MB` / `314.9 MB`) | **Primary Hit** (`~300 MB` / `314.9 MB`) |
| `speakrs-cpu-smoke-*` | **Hit** (`~29 MB` / `30.4 MB`, key `44997a73...`) | **Miss** (new key `aef8cf27...` after `speakrs-pack-spec` update); saved `~29 MB` | **Primary Hit** (`~29 MB` / `30.4 MB`) | **Primary Hit** (`~29 MB` / `30.4 MB`) |
| `npm` (`setup-node`) | *(cached; not logged as separate size)* | Restored & saved | **Primary Hit** (`~24 MB` / `25.7 MB`) | **Primary Hit** (`~24 MB` / `25.7 MB`) |
| `build-downloads-*` | *(did not exist; downloaded Python + FFmpeg + pip wheel live)* | **Miss** (new key `d98e2deb...`); downloaded Python `20261201`, FFmpeg `n8.1.2-2`, pip `26.3` & saved `~41 MB` | **Primary Hit** (`~41 MB` / `43.4 MB`) | **Primary Hit** (`~41 MB` / `43.4 MB`) |

Cross-platform warm-cache confirmation in `47717811778`:
- **Windows Frontend (`job 146298216255`):** Primary hits on `npm` (`~24 MB`), `Swatinem/rust-cache` (`~445 MB`), `speakrs-cpu-smoke-Windows` (`~29 MB`), and `build-downloads-Windows-X64` (`~153 MB`).
- **Windows Python (`job 146298216415`):** Primary hit on `setup-python-Windows-x64` (`~129 MB`).
- **Linux (`job 146298216492`):** Primary hits on `npm` (`~24 MB`), `setup-python-Linux-x64` (`~175 MB`), `Swatinem/rust-cache` (`~548 MB`), `speakrs-cpu-smoke-Linux` (`~29 MB`), and `build-downloads-Linux-X64` (`~94 MB`).

---

## 3. Deep-Dive macOS Audit

### 3.1 `test-backend-macos` Step-by-Step Timing Comparison (`ci.yml`)

| Step | Baseline `46867896668` (`a56b376`) | Post-Slice-3 `47698209244` (cache-warm) | Post-Slice-3 `47717811778` (warm) | Latest `47794423474` (warm) |
|---|---|---|---|---|
| Set up job + checkout | `0:05` (`5s`) | `0:05` (`5s`) | `0:07` (`7s`) | `0:07` (`7s`) |
| Set up Python 3.13 (`pip` cache) | `0:05` (`5s`) | `0:11` (`11s`) | `0:07` (`7s`) | `0:07` (`7s`) |
| Install Python dependencies | `0:33` (`33s`) | `0:44` (`44s`) | `0:41` (`41s`) | `0:36` (`36s`) |
| Run Python unit tests (`pytest`) | `1:46` (`106s`) | `1:57` (`117s`) | `1:46` (`106s`) | `1:48` (`108s`) |
| Validate Python syntax + PyObjC imports | `0:01` (`1s`) | `0:02` (`2s`) | `0:02` (`2s`) | `0:01` (`1s`) |
| Identify Swift toolchain + Cache Swift helper | *(not present)* | `0:08` (`8s`, miss) | `0:07` (`7s`, hit) | `0:07` (`7s`, hit) |
| Build Swift AudioCaptureHelper | `0:46` (`46s`) | `0:34` (`34s`) | `0:22` (`22s`) | `0:20` (`20s`) |
| *(Retired)* Check code style (`flake8`) | `0:03` (`3s`) | *(removed)* | *(removed)* | *(removed)* |
| Install Rust toolchain (`dtolnay/rust-toolchain`) | `0:10` (`10s`) | `0:12` (`12s`) | `0:08` (`8s`) | `0:09` (`9s`) |
| Cache cargo (`Swatinem/rust-cache`) | `0:08` (`8s`) | `0:15` (`15s`) | `0:06` (`6s`) | `0:08` (`8s`) |
| Confirm Apple Silicon | `0:01` (`1s`) | `0:00` (`0s`) | `0:00` (`0s`) | `0:00` (`0s`) |
| Test `speakrs-cli` (`cargo test --locked`) | `0:13` (`13s`) | `0:12` (`12s`) | `0:08` (`8s`) | `0:06` (`6s`) |
| Build `speakrs-cli` release (`--target aarch64-apple-darwin`) | `0:38` (`38s`) | `0:25` (`25s`) | `0:16` (`16s`) | `0:15` (`15s`) |
| Cache Speakrs CPU smoke artifacts | `0:02` (`2s`) | `0:01` (`1s`) | `0:02` (`2s`) | `0:01` (`1s`) |
| Set up Node.js + `npm ci` | `0:06` (`6s`) | `0:08` (`8s`) | `0:08` (`8s`) | `0:05` (`5s`) |
| Verify product Speakrs rejects CPU/fast modes | `0:01` (`1s`) | `0:00` (`0s`) | `0:00` (`0s`) | `0:00` (`0s`) |
| Build separate Speakrs CPU smoke tool | `0:21` (`21s`) | `0:03` (`3s`) | `0:05` (`5s`) | `0:02` (`2s`) |
| Speakrs CPU-mode inference smoke | `0:01` (`1s`) | `0:04` (`4s`) | `0:01` (`1s`) | `0:01` (`1s`) |
| Cache verified build downloads | *(not present)* | `0:01` (`1s`) | `0:02` (`2s`) | `0:01` (`1s`) |
| **Build packaged macOS app smoke test (`build:mac:dir`)** | **`4:24` (`264s`)** | **`4:05` (`245s`)** | **`3:50` (`230s`)** | **`3:31` (`211s`)** |
| Run frontend regression tests (`npm run test:js`) | `0:40` (`40s`) | `0:39` (`39s`) | `0:45` (`45s`) | `0:46` (`46s`) |
| Verify packaged macOS app smoke checks | `0:24` (`24s`) | `0:13` (`13s`) | `0:14` (`14s`) | `0:15` (`15s`) |
| Post-job cache cleanup + complete | `0:09` (`9s`) | `0:20` (`20s`) | `0:05` (`5s`) | `0:06` (`6s`) |
| **Total Job Duration** | **`10:39` (`639s`)** | **`10:25` (`625s`)** | **`9:04` (`544s`)** | **`8:33` (`513s`)** |

### 3.2 Baseline Release `Build macOS Installer` (`46868336855`, `v0.4.1`) Breakdown

| Step (`build-release.yml` @ `a56b376`) | Duration | Notes from `job 143415715805` Log |
|---|---|---|
| Set up job + checkout + Python 3.13 | `0:05` (`5s`) | No `pip` cache configured on `setup-python` |
| Install Rust toolchain (`1.100.1`, `rustfmt, clippy`) | `0:11` (`11s`) | Includes unused `rustfmt, clippy` components |
| Cache cargo (`Swatinem/rust-cache`) | `0:01` (`1s`) | **Cache miss** on tag build (key scoped to `build-installer` job ID) |
| Verify Swift version + Node setup + `npm ci` | `0:11` (`11s`) | No `swift-helper-*` cache in `a56b376` (added later in Slice 3) |
| **Build installer (macOS) (`npm run build:mac`)** | **`9:16` (`556s`)** | Cold Python/FFmpeg download + cold Swift (`55.4s`) + cold Rust (`99.2s`) + `electron-builder` (`216.1s` app + `~121s` ZIP/DMG/blockmap) |
| Notarize and staple macOS DMG | `0:01` (`1s`) | **Skipped** (`no notarization credentials configured`) |
| Verify packaged macOS app smoke checks | `0:22` (`22s`) | Runs `codesign --verify --deep --strict` twice |
| Verify packaged macOS installer (DMG mount + re-verify) | `0:37` (`37s`) | Attaches DMG read-only and re-runs `verify-macos-packaged-app.sh` |
| Upload installer artifacts (DMG, ZIP, blockmaps, `latest-mac.yml`) | `1:02` (`62s`) | Uploads 5 release assets |
| Post-job cache save + complete | `0:28` (`28s`) | Saved `npm` + `cargo` caches |
| **Total Job Duration** | **`12:17` (`737s`)** | *(Post-Slice-3 release run not yet executed)* |

### 3.3 Sub-Phase Breakdown Inside `npm run build:mac:dir` / `npm run build:mac`

Derived directly from ISO timestamps inside `prepare-resources.js` and `electron-builder` logs:

| Internal Phase | CI `46867896668` (cold downloads) | Release `46868336855` (cold all) | CI `47717811778` (warm caches) | CI `47794423474` (warm caches) |
|---|---|---|---|---|
| Standalone Python download/cache restore + extract (`[1/4]`–`[2/4]`) | `1.79s` | `1.98s` | `0.92s` | `0.82s` |
| Pinned `pip-26.3` wheel install (`[3/4]`) | `1.07s` | `1.08s` | `0.79s` | `0.66s` |
| `pip download --platform macosx_14_0_arm64` into temp wheelhouse | `8.12s` | `12.00s` | `5.57s` | `6.73s` |
| `pip install --no-index` + prune `torch`/`sympy`/etc. + import check (`[4/4]`–`[5/5]`) + `ffmpeg` staging | `42.26s` | `40.44s` | `54.87s` | `44.57s` |
| `buildSwiftHelper()` (`swift build -c release --arch arm64` + `--show-bin-path` + `strip` + `codesign`) | `8.69s` *(warm from Step 8)* | `55.40s` *(cold)* | `9.18s` *(warm from Step 10)* | `6.41s` *(warm from Step 10)* |
| `buildSpeakrsCli()` (`rustup target add` + `cargo build --release` + `strip` + `codesign`) | `1.21s` *(warm from Step 14)* | `99.19s` *(cold)* | `0.89s` *(warm from Step 15)* | `0.98s` *(warm from Step 15)* |
| Legal staging + `check-mac-signing-identity` + Electron zip download/extract | `30.32s` *(incl. Electron zip download)* | `8.11s` | `7.48s` | `6.49s` |
| `electron-builder` packaging + `extraResources` (`646 MB` Python) + `@electron/osx-sign` + `build/mac-sign.js` | `~170s` *(remainder of `264s`)* | `216.11s` *(to target build)* | `~150s` *(remainder of `230s`)* | **`143.50s`** *(exact remainder to `test:js`)* |
| DMG + macOS ZIP + `.blockmap` generation (`build:mac` only) | *(skipped in `--dir`)* | `~121s` *(to `Notarize` step)* | *(skipped in `--dir`)* | *(skipped in `--dir`)* |

### 3.4 Exact Code & Log Causes of Slow Steps

#### A. `build/prepare-resources.js` macOS Python Setup & `setup-python` Cache Interaction
1. **`torch==2.15.0` (`~639 MB`) + 7 transitive packages (`~97–109 MB`) are unpacked and immediately deleted on every build:**
   - `requirements-macos-build.txt` pins `torch==2.15.0` (`138.6 MB` wheel), `sympy==1.14.0` (`6.3 MB`), `networkx==3.7` (`2.1 MB`), `setuptools==84.2.1` (`876 kB`), `mpmath==1.3.0`, `Jinja2==3.1.6`, and `MarkupSafe==3.0.4` because `mlx-whisper==0.4.3` declares `torch` in its wheel `Requires-Dist` metadata (even though MLX inference never imports `torch`).
   - `prepare-resources.js` (`lines 1439–1462`) runs `pip download` into a temporary wheelhouse and `pip install --no-index --find-links`, which extracts **`~736–748 MB`** of removable packages (`torch` `627–639 MB`, `sympy` `72 MB`, `networkx` `18 MB`, `setuptools` `7 MB`, `mpmath` `5 MB`, `torchgen` `4 MB`, `Jinja2` `2 MB`, `MarkupSafe` `1 MB` observed in `47717811778` and `47794423474` logs) into `build/resources/python`, then immediately `rmSync`s them (`44–55s` spent on `pip install` + prune).
2. **`setup-python` pip cache vs `prepare-resources.js`:**
   - In `ci.yml`, `prepare-resources.js` **does** read `actions/setup-python`'s `~/Library/Caches/pip` (`Using cached ...` observed in `47717811778` and `47794423474`). However, `ci.yml` Step 4 (`Install dependencies`) runs on the `macos-26` host Python without `--platform`, caching `mlx_metal-...-macosx_26_0_arm64.whl` (`80.3 MB`), whereas `prepare-resources.js` requires `macosx_14_0_arm64` (`45.8 MB`). Because `actions/setup-python` never re-saves on a primary key hit, `macosx_14_0_arm64` wheels are only captured when a cache miss runs through to post-job save (`47698209244`).
   - Worse, **`build-release.yml` lines 94–97 omits `cache: 'pip'` completely**, forcing `prepare-resources.js` to download all 52 wheels cold from PyPI on every release run (`46868336855`).
   - Also in `ci.yml` `test-backend-macos` Step 4 (`0:36–0:44`), `pip install -r requirements-macos.txt -r requirements-dev.txt -c requirements-macos-build.txt` installs `torch==2.15.0` into the hosted runner Python even though zero tests in `tests/` import `torch` (verified via `rg`: only `tests/python/test_macos_bundle_trims.py` asserts `'import torch' not in source`), and runs `python -m pip install --upgrade pip` on every job.
3. **Coarse resource invalidation & no CI cache for prepared Python:**
   - `ensureFreshResourceManifest()` (`build/prepare-resources.js` lines 389–402, 615–632) calls `invalidateStaleResources()`, which wipes `PYTHON_DIR`, `FFMPEG_DIR`, and `BIN_DIR` together whenever *any* input changes — even editing a Rust or Swift source file forces a full Python rebuild locally. In CI, `build/resources/python` is never cached across runs (`~53s` per run).

#### B. `electron-builder`, `build/mac-sign.js`, and Double/Quintuple Signature Verification
1. **`~143.5–150s` inside `electron-builder` (`build:mac:dir`) / `216.1s` (`build:mac`):**
   - `AvaNevis.app` measures **`958 MB`** (`47717811778`, `47794423474`), of which `Contents/Resources/python` is **`646 MB`** (`ffmpeg` is `33 MB`). Even with ad-hoc `identity: "-"`, `electron-builder` copies the entire `646 MB` Python tree, packs `app.asar`, invokes `build/mac-sign.js` (`@electron/osx-sign` walking and signing every `.dylib`/`.so`/Mach-O inside Python + Electron frameworks), runs `refreshMacOSSpeakrsIntegrity`, re-seals the outer `.app`, and runs `codesign --verify --deep --strict --verbose=2`.
   - In `build-release.yml` (`46868336855`), `package.json` `build.mac.target` produces both `.zip` + `.zip.blockmap` and `.dmg` + `.dmg.blockmap` (adding `~121s` on top of `.app` packaging, plus `1:02` artifact upload).
2. **Repeated `codesign --verify --deep --strict` passes:**
   - `build/mac-sign.js` line 145 runs `codesign --verify --deep --strict --verbose=2`.
   - `scripts/verify-macos-packaged-app.sh` runs `codesign --verify --deep --strict --verbose=2 "$APP_PATH"` at line 26 **and again** at line 133 (`0:13–0:22` per script run).
   - `scripts/verify-macos-installer.sh` (line 38) mounts the DMG read-only and executes `verify-macos-packaged-app.sh` **again** (`0:37` in `46868336855`), resulting in 5 deep signature walks per release build.

#### C. Swift `AudioCaptureHelper` Double Build & Checkout Mtime Invalidation
- `swift/AudioCaptureHelper/Package.swift` has zero external SwiftPM dependencies (1 source file `Sources/main.swift` linked against system frameworks).
- Yet `Build Swift AudioCaptureHelper` in `ci.yml` (`lines 156–182`) still takes **`20–22s`** even when `swift-helper-*` (`~37 MB`) hits cache: `actions/checkout` writes `Sources/main.swift` with a fresh timestamp, forcing `swift build -c release --arch arm64` to recompile `main.swift` (`5.67s` observed in `47794423474`) and run SwiftPM checks/linking.
- Then `prepare-resources.js` (`buildSwiftHelper()`, lines 1303–1391) runs `swift build -c release --arch arm64` + `--show-bin-path` + `strip` + `codesign` **a second time** (`6.41–9.18s`), and `buildSpeakrsCli()` runs `codesign` too — even though `electron-builder` / `mac-sign.js` re-signs both binaries immediately afterward.

#### D. Rust / Cargo (`dtolnay/rust-toolchain`, LTO Re-links, and Release Cache Miss)
- `ci.yml` (lines 190, 296, 447) and `build-release.yml` (line 105) all pass `components: rustfmt, clippy` to `dtolnay/rust-toolchain` (`8–14s` step cost), even though neither workflow runs `cargo fmt` or `cargo clippy` (`rg "clippy|rustfmt" .github/` confirms zero uses).
- `native/speakrs-cli/Cargo.toml` sets `lto = true` and `codegen-units = 1` (`lines 30–33`). Because `actions/checkout` updates `src/main.rs` mtime, even on a full `Swatinem/rust-cache` hit (`~300 MB` macOS, `~445 MB` Windows, `~548 MB` Linux), Cargo recompiles `speakrs-cli` and performs full fat LTO linking (`14.65–16s` on macOS, `21–30s` on Windows, `15–18s` on Linux). `cargo test --locked` also compiles the unoptimized debug test target (`6–10s`), and `speakrs-cpu-smoke` builds a separate binary (`2–5s`).
- In `build-release.yml` (`46868336855`), `Swatinem/rust-cache` missed (`1s`) because its default `add-job-id-key: true` creates a release-job-specific key (`v0-rust-build-installer-...`) that cannot reuse CI's `v0-rust-test-backend-macos-...` cache, causing a **`99.19s`** cold `speakrs-cli` compile inside `prepare-resources.js`.

#### E. Monolith Serialization & Cross-Platform Bottlenecks (Windows / Linux / Audits)
- **macOS monolith (`test-backend-macos`):** Runs `pytest tests/python` (`1:46–1:48`, `1009 passed, 14 skipped`, single-process without `-n auto`), Swift, Rust, Node, `build:mac:dir`, `npm run test:js` (`0:45–0:46`, `1509 passed`), and packaged verification serially (`8:33–9:04`). Note that `npm run test:js` (`node --test`) does not depend on the packaged `.app` (except `AVANEVIS_TEST_FFMPEG` pointing to `build/resources/ffmpeg/ffmpeg` — and `ffmpeg` is already cached in `.cache/build-downloads`!).
- **Linux (`test-packaging-linux`, `7:13–8:18` post-Slice-3):**
  - `Build Linux unpacked, AppImage, pacman, and deb packages` takes **`3:45–4:55`** (`225–295s`), generating all 3 formats (`AppImage`, `pacman`, `deb`) sequentially on every push/PR.
  - `xvfb-run -a npm run test:all` takes **`1:22–1:31`** (`82–91s`). Note accurately: `test-packaging-linux` is the *only* CI job executing Python unit tests on Linux (`1015 passed, 8 skipped in 65.57s`), so `test:python` is not duplicated elsewhere; however, `npm run test:all` also re-runs `test:syntax` and `test:js` (~`16–25s` remainder) after Windows and macOS already ran them.
- **`security-audit` runner allocation (`ci.yml` lines 515–599):** `macos-python` runs on `macos-26` (`0:34–0:37`) and `windows-python` runs on `windows-latest` (`0:49–0:57`). `scripts/check-build-requirements-closure.py` explicitly supports cross-host resolution from Linux (lines 6–7, 89–95), though `python -m pip_audit -r requirements-<target>-build.txt` on `pip-audit 2.10.1` would need validation if moved to `ubuntu-latest` because `pip-audit` resolves requirements via `pip` on the host.
- **Unconditional `pip install --upgrade pip`:** Runs on every `test-backend-windows`, `test-backend-macos`, and `test-packaging-linux` execution even when `pip 26.3` is already satisfied.

---

## 4. Concrete Speed-Up Opportunities (Zero Gate Weakening)

All savings below are **estimates derived from directly observed step and sub-step durations** in `46867896668`, `46868336855`, `47698209244`, `47717811778`, and `47794423474`.

| Rank | Bottleneck & Observed Cost | Exact Workflow / Script Location | Proposed Optimization | Estimated Saving *(estimated from observed costs)* | Gate-Preservation Proof | Risk / Effort |
|---|---|---|---|---|---|---|
| **1** | **macOS `prepare-resources.js` unpacks & deletes `torch` (`627–639 MB`) + 7 deps (`~736–748 MB`) every run, and `build/resources/python` is uncached in CI; `build-release.yml` lacks `cache: 'pip'`**<br>Observed: `~53–62s` Python prep in CI (`47717811778`/`47794423474`), plus cold PyPI download in release `46868336855` | `build/prepare-resources.js` (`lines 1409–1465`); `.github/workflows/ci.yml` (`lines 86–100`, `245–260`); `.github/workflows/build-release.yml` (`lines 94–97`) | **(a)** Add `cache: 'pip'` to `build-release.yml` `setup-python` (keyed on `requirements-*-build.txt`). **(b)** In `prepare-resources.js` on macOS, install the verified `requirements-macos-build.txt` runtime subset without unpacking `MACOS_RUNTIME_REMOVABLE_PACKAGES` (install `mlx-whisper==0.4.3` with `--no-deps` alongside the closed pin list from `requirements-macos-build.txt`, keeping `check-build-requirements-closure.py macos` as the authoritative closure gate), eliminating `~740 MB` of APFS write+delete. **(c)** Optionally cache `build/resources/python` in CI/release keyed on `requirements-macos-build.txt` + `build/download-manifest.js` (`pythonMac`/`pipWheel`) + `build/extract-python-archive.py`, and decouple `ensureFreshResourceManifest()` invalidation per subdirectory (`PYTHON_DIR` vs `BIN_DIR` vs `FFMPEG_DIR`). | **`~30–50s`** on macOS CI & release (when installing without `torch` unpack, or **`~50s`** on prepared-Python cache hit) | `check-build-requirements-closure.py macos` and `pip_audit` still audit the full `requirements-macos-build.txt` closure; `assertMacOSPythonRuntimeImports`, `verify-macos-packaged-app.sh` (verifying `no bundled torch` + MLX imports), and `test_macos_bundle_trims.py` all continue to run unchanged. | Medium / Medium *(requires updating `build-resource-manifest.test.js` if manifest/install args change)* |
| **2** | **macOS `test-backend-macos` monolith runs Python tests (`1:46–1:48`) + native builds + `build:mac:dir` (`3:31–3:50`) + `test:js` (`0:45–0:46`) sequentially on one runner** | `.github/workflows/ci.yml` (`lines 75–271`) | Split `test-backend-macos` into parallel `macos-26` jobs (or split Python unit tests + JS unit tests away from the native build + `build:mac:dir` packaging job): Job A runs `pytest tests/python` + `check_python_syntax.py` + PyObjC imports + `npm run test:js` (using cached `ffmpeg` from `build-downloads-*` instead of building `.app`); Job B runs Swift + Rust/Speakrs + `build:mac:dir` + `verify-macos-packaged-app.sh`. | **`~2:30–3:00`** wall-clock off critical path *(moves `1:48` pytest + `0:46` `test:js` off the packaging critical path; total macOS CI wall-clock drops from `~8:33–9:04` to `~5:30–6:00`)* | Every single test (`1,009` pytest, `1,509` `node --test`, syntax check, PyObjC imports, Speakrs CPU smoke, `build:mac:dir`, `verify-macos-packaged-app.sh`) still runs on `macos-26` (`arm64`) as required CI checks. | Low–Medium / Medium *(note: consumes 2 concurrent `macos-26` runners per CI push instead of 1)* |
| **3** | **macOS Swift `AudioCaptureHelper` built twice & checkout mtime invalidates `.build` cache** (`20–22s` warm + `6.4–9.2s` in `prepare-resources.js`; `55.4s` cold in release) | `.github/workflows/ci.yml` (`lines 150–182`), `.github/workflows/build-release.yml` (`lines 128–133`), `build/prepare-resources.js` (`lines 1303–1391`) | **(a)** Skip redundant ad-hoc `codesign` inside `buildSwiftHelper()` / `buildSpeakrsCli()` when running under `electron-builder` (or keep `swift build` once: if `.build/arm64-apple-macosx/release/audiocapture-helper` was already built in CI Step 10, pass an opt-in prebuilt flag or let `prepare-resources.js` own the single `swift build` + `strip` check and verify the stripped binary directly). **(b)** Restore source mtimes (or hash-based skip when `swift-helper-*` cache hits cleanly without source changes) so SwiftPM does not recompile `main.swift` (`5.67s`) on every cache hit. | **`~15–22s`** on macOS CI; **`~45s`** on release when `swift-helper-*` cache hits (already added in Slice 3) | Swift source + toolchain fingerprint key (`swift-helper-*`) guarantees rebuild on any Swift source or Xcode/SDK change; `verify-macos-packaged-app.sh` still executes `audiocapture-helper --help` and verifies `codesign` + `com.apple.security.inherit`. | Low / Low–Medium |
| **4** | **`install dependencies` (`test-backend-macos` Step 4) installs `torch==2.15.0` (`~639 MB`) into runner Python & runs `pip install --upgrade pip` on all 3 OSes** (`36–44s` macOS, `23–26s` Win, `10–11s` Linux) | `.github/workflows/ci.yml` (`lines 50–54`, `96–101`, `466–471`) | **(a)** Drop `python -m pip install --upgrade pip` (use the runner's `pip` or pass `--disable-pip-version-check`). **(b)** On macOS `test-backend-macos`, omit `torch` (and its unused transitive-only deps) from test-env install via a runtime constraints/test install or `--no-deps` for `mlx-whisper` (since zero `tests/python` tests import `torch`). | **`~15–25s`** on macOS CI; **`~2–4s`** on Windows/Linux CI | All `1,009` macOS Python tests pass without `torch` (verified zero `import torch` in `tests/`); `requirements-*-build.txt` closure and `pip-audit` remain untouched. | Low / Low |
| **5** | **`verify-macos-packaged-app.sh` runs `codesign --verify --deep --strict` twice per call (and twice in Release)** | `scripts/verify-macos-packaged-app.sh` (`lines 26, 133`); `build/mac-sign.js` (`line 145`); `scripts/verify-macos-installer.sh` (`line 38`) | In `verify-macos-packaged-app.sh`, run `codesign --verify --deep --strict` **once at the end** (after the Python + FFmpeg smoke checks, proving both validity and non-mutation of sealed resources in a single pass), instead of at line 26 AND line 133. | **`~4–8s`** on macOS CI; **`~8–15s`** on macOS Release | A post-smoke `codesign --verify --deep --strict --verbose=2 "$APP_PATH"` strictly subsumes the pre-smoke check (any pre-existing or smoke-induced seal corruption fails it). | Very Low / Very Low |
| **6** | **`pytest` (`1:46–1:48` macOS, `1:26–1:37` Windows, `1:05` Linux) runs single-threaded** | `package.json` (`test:python`), `.github/workflows/ci.yml` (`lines 56, 103`), `requirements-dev.txt` | Add `pytest-xdist` to `requirements-dev.txt` and run `pytest -n auto` (with `--dist worksteal` or `loadscope` where tests share fixtures/tmpdirs). | **`~35–55s`** on macOS & Windows Python test steps *(estimated 40–55% reduction on multi-vCPU runners)* | Runs the exact same `tests/python` test suite with identical assertions; requires verifying all tests are worker-isolated (`tmp_path` / isolated `userData`). | Medium / Low *(verify no shared-port/file race in `tests/python`)* |
| **7** | **Rust toolchain installs unused `rustfmt, clippy`, `build-release.yml` misses Rust cache, and `speakrs-cli` runs `lto = true` on every CI build** | `.github/workflows/ci.yml` (`lines 186–199, 292–305, 443–456`); `.github/workflows/build-release.yml` (`lines 101–116`); `native/speakrs-cli/Cargo.toml` (`lines 30–33`) | **(a)** Remove unused `components: rustfmt, clippy` from `dtolnay/rust-toolchain` in `ci.yml` and `build-release.yml`. **(b)** Set `shared-key: "speakrs"` (or `prefix-key`) on `Swatinem/rust-cache` so `build-release.yml` reuses CI's compiled `target/` artifacts rather than compiling `speakrs-cli` cold (`99.19s` in `46868336855`). **(c)** Consider `lto = "thin"` (or `CARGO_PROFILE_RELEASE_LTO=thin` only if benchmarked acceptable on binary size/perf) — keep `lto = true` for `build-release.yml` if binary size matters. | **`~3–8s`** per job from dropping unused components; **`~70–85s`** on `build-release.yml` when `rust-cache` shares CI cache | Zero test or artifact behavior changes from (a) and (b) (`cargo build --release --locked` output is identical; `verify-speakrs-packaging.js` + `speakrs-integrity.json` still verify exact binary). | Very Low for (a)/(b) / Very Low |
| **8** | **`test-packaging-linux` builds all 3 Linux formats (`3:45–4:55`) and re-runs `test:js` + `test:syntax` inside `npm run test:all`** | `.github/workflows/ci.yml` (`lines 502–513`) | **(a)** Keep `AppImage`, `pacman`, and `deb` verification on `push` to `release/*`/`main` and `workflow_dispatch`, or run `test:python` + `test:python-syntax` + Linux-specific JS tests rather than duplicating all 1,509 cross-platform `node --test` cases if already covered in `test-frontend`/`test-backend-macos` — **only if** Linux-specific JS tests (e.g. `linux-packaging`, `safeStorage`) remain explicitly executed under `xvfb-run`. *(Note: `AppImage`+`pacman`+`deb` build+verify is an explicit Linux Core Beta gate, so keep all 3 targets in `build-release.yml` and `release/*` pushes.)* | **`~15–25s`** if trimming non-Linux JS tests, or **`~1:30–2:30`** on PRs if `pacman`/`deb` packaging is deferred to `push`/`release/*` (not recommended if PRs modify Linux packaging) | Keeping all 3 targets on `release/*` and `build-release.yml` plus Linux-specific `xvfb-run` tests preserves every Linux Core Beta gate; however, skipping `pacman`/`deb` on PRs changes PR signal timing, so treat as optional. | Medium (policy trade-off) / Low |

---

## 5. Recommended Execution Order

1. **Quick, zero-risk wins first (Rank 5 + Rank 7a/7b + Rank 4a):**
   - Deduplicate the double `codesign --verify --deep --strict` call in `scripts/verify-macos-packaged-app.sh`.
   - Remove unused `components: rustfmt, clippy` from `dtolnay/rust-toolchain`, add `cache: 'pip'` to `build-release.yml`, and share `Swatinem/rust-cache` across CI and `build-release.yml`.
   - Drop redundant `python -m pip install --upgrade pip` in CI backend jobs.
2. **High-leverage macOS Python & monolith wins next (Rank 1 + Rank 2 + Rank 3 + Rank 4b):**
   - Stop unpacking and deleting `~740 MB` of `torch` + transitive packages in `prepare-resources.js` (`macos`) and `test-backend-macos`, while keeping `check-build-requirements-closure.py macos` and `pip-audit` covering the full `requirements-macos-build.txt` closure.
   - Split `test-backend-macos` into parallel `macos-26` test vs packaging jobs (or cache `build/resources/python` cleanly with per-directory manifest invalidation) and eliminate the double `swift build` + double ad-hoc `codesign`.
3. **Verify post-change release timings:** Trigger a `workflow_dispatch` dry-run of `build-release.yml` (and later a credentialed signing/notarization run) so post-Slice-3 release timings are measured directly rather than inferred from `46868336855`.

---

## 6. `H-15` Measurement & Optimization Pass (2026-12-11, `release/0.5.0`)

Pulled forward with maintainer authorization after macOS `H-9` local and hosted signing/notarization qualification (`48817820269`). Sections 1–5 above reflect the pre-`H-3` / pre-Slice-4 state; by `806fa73`, `package-macos` was already split from `test-backend-macos`, `torch`/`mlx-whisper` had left in `H-3`, `rustfmt`/`clippy` had been removed, `Swatinem/rust-cache` shared key `"speakrs"` and `build-release.yml` `pip` cache were in place, and `verify-macos-packaged-app.sh` already ran one `codesign --verify --deep --strict` pass.

### 6.1 Pre-`H-15` Hosted Baselines (`release/0.5.0`)

Weighted billed minutes use standard GitHub Actions runner multipliers (`Linux 1×`, `Windows 2×`, `macOS 10×`, rounding each non-skipped job up to whole minutes).

#### A. Latest Full Green `ci.yml` Run (`48670599862`, `e5be523`, 2026-12-10) & Latest Push (`48825793913`, `806fa73`, 2026-12-11)

| Job (`ci.yml`) | Runner (Mult.) | `48670599862` Run (Queue) | `48670599862` Billed (Raw / Weighted) | `48825793913` Run (Queue) | Key Measured Step Bottlenecks |
|---|---|---|---|---|---|
| `Test Python Backend and Linux Packaging (Ubuntu)` | `ubuntu-24.04` (`1×`) | `366s` (`2s`) | `7m` / `7w` | `322s` (`5s`) | `Build Linux ...` `128–172s`, `test:all` `77s`, `apt-get` `16–27s`, `cargo` `30–33s` |
| `Test Python Backend (macOS)` | `macos-26` (`10×`) | `238s` (`608s`) | `4m` / `40w` | `207s` (`304s`) | `pytest` `118s`, `test:js` `48–59s` |
| `Build & Verify Packaged App (macOS)` | `macos-26` (`10×`) | `208s` (`613s`) | `4m` / `40w` | *(cancelled at `129s`, queue `605s`)* | `build:mac:dir` `106s` (`prepare-resources` `22s`, signing `69s`), `cargo` `24s` |
| `Test Electron Frontend & Build Smoke` | `windows-latest` (`2×`) | `241s` (`3s`) | `5m` / `10w` | `208s` (`4s`) | `cargo` `45–46s`, `build:dir` `37–40s`, `test:js` `33–35s`, duplicate `npm audit` |
| `Test Python Backend (Windows)` | `windows-latest` (`2×`) | `136s` (`4s`) | `3m` / `6w` | `148s` (`4s`) | `pytest` `77–99s`, ONNX 1.31.1/HF VAD qualification `6–8s` |
| `Security audit (macos-python)` | `macos-26` (`10×`) | `34s` (`608s`) | `1m` / `10w` | `28s` (`304s`) | Consumed 3rd `macos-26` slot & `10w` billed |
| `Security audit (windows-python)` | `windows-latest` (`2×`) | `37s` (`3s`) | `1m` / `2w` | `62s` (`4s`) | Separate Windows runner for pin audit |
| `Security audit (linux-python)` | `ubuntu-latest` (`1×`) | `17s` (`3s`) | `1m` / `1w` | `22s` (`4s`) | Closure + `pip-audit` |
| `Security audit (npm)` | `ubuntu-latest` (`1×`) | `28s` (`3s`) | `1m` / `1w` | `14s` (`5s`) | `npm ci` + `npm audit` |
| `Security audit (Parakeet locks, bootstrap pip, native catalog)` | `ubuntu-latest` (`1×`) | `21s` (`3s`) | `1m` / `1w` | `17s` (`4s`) | Missing `parakeet-linux-cpu` & `parakeet-windows-cpu` |
| `Security audit (speakrs-cli Cargo.lock)` | `ubuntu-latest` (`1×`) | `18s` (`3s`) | `1m` / `1w` | `17s` (`4s`) | Cached `cargo-audit 0.22.2` |
| `Validate Documentation` | `ubuntu-latest` (`1×`) | `38s` (`3s`) | `1m` / `1w` | `33s` (`5s`) | Markdownlint + link check |
| **Total (`12` jobs)** | — | **Wall `847s` (`14m07s`)** | **`30m` raw / `120w` weighted** | *(cancelled)* | *`48670599862` was a docs-only commit that still burned `120w`!* |

#### B. Post-`H-3`/`H-8` Hosted `build-release.yml` Runs (`48387994217` & `48817820269`)

| Job (`build-release.yml`, `workflow_dispatch`) | Runner (Mult.) | `48387994217` (`84a4907`, 2026-12-09) | `48817820269` (`42ac71c`, `H-9`, 2026-12-11) | `48817820269` Billed (Raw / Weighted) | Notes |
|---|---|---:|---:|---|---|
| `Stage and verify release legal assets` | `ubuntu-24.04` (`1×`) | `21s` | `26s` | `1m` / `1w` | Parallel with Speakrs check |
| `Verify Speakrs release artifact checksums` | `ubuntu-latest` (`1×`) | `13s` | `36s` | `1m` / `1w` | Fail-fast gate before `build-installer` |
| `Build Windows Installer` | `windows-latest` (`2×`) | `251s` | `224s` | `4m` / `8w` | `Build installer (Windows)` `120s` |
| `Build Linux Installer` | `ubuntu-24.04` (`1×`) | `396s` | `324s` | `6m` / `6w` | `Build installers (Linux)` `243s` (`AppImage`+`pacman`+`deb`) |
| `Build macOS Installer` | `macos-26` (`10×`) | `1500s` (`25m00s`) | `1639s` (`27m19s`) | `28m` / `280w` | `prepare-resources` `42s`; `@electron/osx-sign` + `.app` notarization `895s`; ZIP/DMG/blockmap `88s`; DMG `notarytool`+staple `452s`; verifiers `11s`+`33s`; upload `43s` |
| **Total (`5` jobs, `publish-release` skipped)** | — | **Wall `1521s` (`25m21s`)** | **Wall `1682s` (`28m02s`)** | **`40m` raw / `296w` weighted** | Both `.app` (Squirrel.Mac `.zip`) and `.dmg` (Gatekeeper) notarizations preserved untouched |

### 6.2 Implemented `H-15` Optimizations

1. **CI pipeline (`.github/workflows/ci.yml`):**
   - Added fail-open `changes` job (`ubuntu-latest`) with four outputs:
     - `docs_only=true` only when every changed file in a `push`/`pull_request` matches `^(docs/.*\.md|README\.md|todo\.md|\.github/markdown-link-config\.json)$` (excluding `docs/development/LOCAL_AI_MODEL_CATALOG.md`, `.github/FUNDING.yml`, `THIRD_PARTY_NOTICES.md`, `AGENTS.md`, tests, and code). Docs-only pushes run `changes` + `validate-docs` (`2w` billed) instead of all heavy OS jobs (`120w`). Also scoped `concurrency.cancel-in-progress` to `pull_request` only so a subsequent docs or non-packaging push cannot cancel an in-progress code/packaging branch run.
     - `macos_packaging`, `windows_packaging`, and `linux_packaging` (`true` on `workflow_dispatch`, fail-open cases, shared packaging/native/dependency/legal/workflow changes, or that OS's native/requirements/verifier files) — so routine `src/` / `backend/` / `tests/` pushes run full Python + JS test suites across Windows, macOS, and Linux (staging cached `ffmpeg` where packaging is skipped) without compiling Rust/Swift or building installers (`1` `macos-26` runner instead of `3`, and Linux/Windows test runs drop from `~4–6 min` to `~1 min`).
   - Consolidated `security-audit` Python build-pin audits (`windows`, `macos`, `linux`) onto a single `ubuntu-latest` job (`python-build-pins`) running `scripts/check-build-requirements-closure.py windows macos linux` and strict `scripts/pip_audit_inventory.py` across all three files — eliminating 1 `macos-26` runner (`10w` + queue contention: `3 → 2` concurrent macOS jobs) and 1 `windows-latest` runner (`2w`) while keeping native-host marker closure checks in `test-backend-windows` and `test-backend-macos`.
   - Expanded `optional-runtime-audit` to audit all five Parakeet wheel locks (`parakeet-linux-cpu`, `parakeet-linux-cuda`, `parakeet-macos-metal`, `parakeet-windows-cpu`, `parakeet-windows-cuda`) plus `bootstrap`, with fail-closed drift detection against `scripts/extract-dependency-inventory.js --list`.
   - Removed duplicate `npm audit --audit-level=high` from `test-frontend` (already enforced by `security-audit (npm)`).
   - Moved one-off ONNX Runtime 1.32.0 vs 1.31.1 qualification steps (`scripts/qualify-windows-onnx.ps1` and `scripts/qualify-onnx-vad.py` + `strace`) to `workflow_dispatch` with `qualify_installers=true` (and local scripts, documented in `docs/development/TESTING.md`).
   - Passed `AVANEVIS_SKIP_SPEAKRS_BUILD=1` to `prepare-resources.js` in `package-macos`, `test-frontend`, and `test-packaging-linux` where `cargo build --release --locked --target <triple>` just ran (still copies, strips, signs, verifies arch, stages WAV, and regenerates `speakrs-integrity.json` fail-closed).
2. **Local + CI test speed (`package.json`, `scripts/run-js-tests.js`, `scripts/check-js-syntax.js`, `tests/python/`):**
   - Replaced bare `node --test` discovery with `scripts/run-js-tests.js` (explicitly collecting `tests/js/**/*.test.js` in Node for cross-platform Node 24/26 compatibility, preserving CLI flags and explicit file/directory arguments, and stopping `node --test` from walking `logs/`, `build/resources/`, `dist/`, `.venv/`, or untracked scripts such as `logs/h9-live.QcnkXB/native-test.mjs`).
   - Parallelized `scripts/check-js-syntax.js` across a bounded async `execFile` pool (`node --check`, concurrency ≤ 8).
   - Replaced pure `time.sleep` waits and byte-by-byte loop overhead in slow Python tests (`tests/python/test_linux_recorder.py`, `test_capture_spool_task8_review.py`, `test_history_qa.py`, `test_track_spool.py`, `test_summary_llama_runtime.py`, `test_meeting_manager.py`) with event/counter synchronization, `poll_interval=0.01` on test `ThreadingHTTPServer`s, bulk + exact-boundary chunks, and `time.sleep` monkeypatches — preserving 100% of assertions (`974 passed, 5 skipped`).
3. **Local + CI build & verify speed (`src/main/parakeet-runtime.js`, `build/parakeet-base-runtime.js`, `build/prepare-resources.js`):**
   - Parallelized `verifyRuntimeHashes` with a bounded worker pool (`fs.promises.readFile` for files `≤ 4 MiB` with `AbortSignal` support; streaming fallback for `> 4 MiB` or mocked `fsModule`), and removed duplicate `verifyRuntimeTree` passes in `build/parakeet-base-runtime.js` — cutting `6,717`-file macOS Parakeet base verification from `16.89s` to `0.58s` (`29.1×` faster) and speeding up in-app Parakeet runtime setup/repair verification too.
   - Added targeted per-directory resource-manifest invalidation (`getChangedResourceDirectories`, fail-closed to all three directories on unknown keys or manifest version/platform changes) and opt-in `AVANEVIS_SKIP_SPEAKRS_BUILD=1` while preserving the `prepare-resources` invariant that `buildSpeakrsCli()` always runs.
4. **App startup/runtime crossover — macOS packaged unchecked-hash Python bytecode (`build/prepare-resources.js`, `scripts/verify-macos-packaged-app.sh`):**
   - Extended Linux `L-2b`'s deterministic CPython 3.13 unchecked-hash bytecode reconciliation (`build/compile-python-bytecode.py`) to macOS (`applyMacOSPythonBytecode`, `1,684/1,684` sources compiled with `0` failures; `0 written, 1,684 unchanged` on re-runs) before `@electron/osx-sign` seals `AvaNevis.app`.
   - Added static + `importlib.util.source_hash` verification under `PYTHONDONTWRITEBYTECODE=1` to `scripts/verify-macos-packaged-app.sh` prior to `codesign --verify --deep --strict`.

### 6.3 Measured Local Before/After Results (Apple Silicon macOS `arm64`)

| Surface / Command | Before (`806fa73`) | After (`H-15`) | Delta / Speedup |
|---|---:|---:|---:|
| **`npm run test:all`** | `81.81s` | **`35.15s`** | **`-46.66s` (`-57.0%`, `2.33×`)** |
| └ `npm run test:syntax` (`97` files under `src/`) | `3.49s` | **`~0.6s`** | **`~5.8×`** |
| └ `npm run test:js` (`1,677 passed, 7 skipped` via `scripts/run-js-tests.js`) | `25.11s` | **`12.11s`** | **`-13.00s` (`-51.8%`, `2.07×`)** |
| └ `npm run test:python` (`974 passed, 5 skipped`) | `49.71s` | **`20.59s`** | **`-29.12s` (`-58.6%`, `2.41×`)** |
| **`npm run build:mac:dir`** (warm local) | `65.46s` | **`47.38s`** | **`-18.08s` (`-27.6%`)** |
| └ `prepare-resources.js` total (warm) | `18.38s` | **`3.57s`** | **`-14.81s` (`5.15×`)** |
| └ Parakeet base runtime verify (`6,717` files) | `16.89s` | **`0.58s`** | **`-16.31s` (`29.1×`)** |
| └ macOS unchecked-hash bytecode reconcile (`1,684` `.py`) | *(not run)* | `2.61s` (`0` written warm) | Deterministic & idempotent |
| **`npm run verify:mac:packaged`** (includes `1,684` `.pyc` hash check) | `16.92s` *(cold page cache)* | **`6.12s`** *(warm after build)* | Verified green (`codesign --deep --strict` OK) |
| **Packaged macOS Python import** (`sqlite3, json, ssl`, 7-run median) | `65.0 ms` | **`22.9 ms`** | **`-42.1 ms` (`2.84×`)** |
| **Packaged macOS Python import** (`meeting_manager`, 7-run median) | `180.9 ms` | **`55.7 ms`** | **`-125.2 ms` (`3.25×`)** |
| **Packaged macOS Python import** (`numpy, soxr, huggingface_hub, sounddevice, transcription.captions`) | `276.9 ms` | **`67.0 ms`** | **`-209.9 ms` (`4.13×`)** |
| **Packaged macOS Python stale `.pyc` messages** (`-B -s -v` probe) | `161` stale (`1` `.pyc` load) | **`0` stale (`328` `.pyc` hits)** | `0` stale (`982M` `.app`, `+16M` APFS / `+7.7 MB` logical `.pyc`) |

### 6.4 Post-`H-15` Hosted CI Results

Two packaging-touching pushes on `release/0.5.0` exercised the full 11-job matrix:

- **Run [`48837113678`](https://github.com/AmirArshad/ava-nevis/actions/runs/48837113678) (`dd990d5`):** `8/11` jobs passed in **`298s` (`4m58s`) total wall**, including `Build & Verify Packaged App (macOS)` (`249s` with the new `1,684`-file unchecked-hash `.pyc` source-hash verification and `codesign --verify --deep --strict`), `Test Python Backend (Windows)` (`86s`), and all 4 security audits. The 3 JS-test jobs hit a Node `v24.22.3` bare-directory `node --test tests/js` CLI mismatch (local host ran Node `v26.15.0`), fixed immediately in `1a9aa89` via `scripts/run-js-tests.js`.
- **Run [`48839058782`](https://github.com/AmirArshad/ava-nevis/actions/runs/48839058782) (`1a9aa89`):** All `9/9` non-macOS jobs passed green (Windows frontend + packaging smoke, Windows Python, Linux backend + 3-format packaging, all 4 security audits, docs, and `changes`). Both `macos-26` jobs were cancelled by GitHub Actions runner-pool capacity exhaustion after `900s` in queue (`"The job was not acquired by Runner of type hosted even after multiple attempts"` / `"Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times"`), and the failed-job rerun was cancelled by maintainer authorization rather than waiting on GitHub's `macos-26` backlog. That incident directly validates `H-15`'s reduction of concurrent `macos-26` slots from `3` to `1` on routine code pushes and `0` on docs-only pushes.

#### A. Measured Per-Job Hosted CI Before vs After (Full Packaging Push)

| Job (`ci.yml`) | Runner (Mult.) | Baseline `48670599862` | Post-`H-15` Measured (`48839058782` / `48837113678`) | Key Measured Step Deltas |
|---|---|---:|---:|---|
| `Detect Changed Surfaces` | `ubuntu-latest` (`1×`) | *(new)* | **`5s`** (`1w`) | Classifies `docs_only` + per-OS `*_packaging` |
| `Validate Documentation` | `ubuntu-latest` (`1×`) | `38s` (`1w`) | **`32–34s`** (`1w`) | Unchanged full lint + link check |
| `Security audit (python-build-pins)` | `ubuntu-latest` (`1×`) | `34s` macOS (`10w`) + `37s` Win (`2w`) + `17s` Linux (`1w`) = **`13w`** | **`17–21s` (`1w`)** | **`-12w` (`-92%`)** & `-1` `macos-26` slot; all 3 OS closures + `pip-audit` |
| `Security audit (npm)` | `ubuntu-latest` (`1×`) | `28s` (`1w`) | **`10–13s`** (`1w`) | `npm audit` (`--audit-level=high`, full tree) |
| `Security audit (speakrs-cli Cargo.lock)` | `ubuntu-latest` (`1×`) | `18s` (`1w`) | **`17–18s`** (`1w`) | Both Speakrs `Cargo.lock` files |
| `Security audit (Parakeet locks, bootstrap pip, native catalog)` | `ubuntu-latest` (`1×`) | `21s` (`1w`, 3 locks) | **`13–15s`** (`1w`, **5 locks + drift guard**) | Added `parakeet-linux-cpu` & `parakeet-windows-cpu` |
| `Test Python Backend (Windows)` | `windows-latest` (`2×`) | `136s` (`3m` / `6w`) | **`82s` (`2m` / `4w`)** | `pytest`: `77–99s` → **`45s`** (`-42%` to `-55%`) |
| `Test Electron Frontend & Build Smoke` *(with packaging)* | `windows-latest` (`2×`) | `241s` (`5m` / `10w`) | **`181s` (`4m` / `8w`)** | `build:dir` `37–40s` → **`33s`**, `test:js` `33–35s` → **`25s`**, no duplicate `npm audit` |
| `Test Python Backend and Linux Packaging (Ubuntu)` *(with packaging)* | `ubuntu-24.04` (`1×`) | `366s` (`7m` / `7w`) | **`422s`** (`8m` / `8w`; `test:all` **`47s`**) | `xvfb-run npm run test:all`: `77–91s` → **`47s`** (`-39%` to `-48%`); Linux installer compression varies `169–252s` on hosted CPU |
| `Test Python Backend (macOS)` | `macos-26` (`10×`) | `238s` (`4m` / `40w`) | `139s`* (`48837113678`: `pytest` **`70s`**, `ffmpeg` stage **`1s`**) | `pytest`: `118s` → **`70s`** (`-41%`); full `test:js` on macOS pending next non-exhausted `macos-26` slot (expected `~170–185s`, `3–4m`) |
| `Build & Verify Packaged App (macOS)` *(packaging pushes only)* | `macos-26` (`10×`) | `208s` (`4m` / `40w`) | **`249s` (`5m` / `50w`, `48837113678`)** | Includes new `1,684`-file unchecked-hash `.pyc` compile + hash verification (`verify:mac:packaged` `17s`) |

#### B. Projected Push Profiles (Measured vs Derived Billed Minutes)

| Push Type | Concurrent `macos-26` Jobs | Baseline (`48670599862`) | Post-`H-15` | Weighted Minute Savings |
|---|---:|---:|---:|---:|
| **Docs-only push** (`docs/**/*.md`, `README.md`, `todo.md`) | `3` → **`0`** | `120w` (`847s` wall) | **`2w`** (`~40s` wall; derived, verified by real-diff `ci-workflow.test.js`, awaiting first hosted docs-only run ID) | **`-118w` (`-98.3%`)** |
| **Routine code push** (`src/`, `backend/`, `tests/`; `*_packaging=false`) | `3` → **`1`** | `120w` (`847s` wall) | **`~48–58w` (derived)** *(skips `package-macos` `50w`, Windows Rust+`build:dir` `~105s`, Linux `apt`+Rust+3-format build `~270–330s`)* | **`-62w` to `-72w` (`-52%` to `-60%`)** |
| **Full 3-OS packaging push** (`package.json`, `build/`, native, workflows) | `3` → **`2`** | `120w` | **`~105–115w` (measured + macOS estimate)** | **`-5w` to `-15w`**, `-1` macOS slot, plus stronger 5-lock audit & macOS `.pyc` verification |
