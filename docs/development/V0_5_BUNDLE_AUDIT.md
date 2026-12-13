# AvaNevis v0.5.0 Bundle & Installer Size Audit (Workstream E)

> **Audit Scope & Method:** Measurement pass on `release/0.5.0` (`package.json` version `0.4.1` prior to the `v0.5.0` version cut). Every byte count, file count, and SHA-256 digest below was measured directly from `dist/` and `build/resources/` on Linux x86_64 and Apple Silicon macOS `arm64`, measured from SHA-256-verified pinned Windows/upstream archives, or explicitly cited from [V0_5_QUALIFICATION.md](V0_5_QUALIFICATION.md) and [V0_4_QUALIFICATION.md](V0_4_QUALIFICATION.md).

---

## 1. Cross-Platform Artifact Summary

### 1.1 Platform Installer & Package Overview

| Platform & Channel | Artifact / Target | Exact Size (Bytes) | Human Size | SHA-256 / Entry Count | Evidence Source |
|---|---|---:|---|---|---|
| **Linux Direct (`AppImage`)** | `dist/AvaNevis-Setup-0.4.1.AppImage` | `393,175,710` | `374.96 MiB` (`393.18 MB`) | `42c047e6d2113bcecf1604f2c126d7797647e43b5f16e44aaecff0359ea35743` | Measured (`dist/`) |
| **Linux Direct (`pacman`)** | `dist/AvaNevis-Setup-0.4.1.pkg.tar.zst` | `355,224,991` | `338.77 MiB` (`355.22 MB`) | `5efa87843554a9fe20c884155ea06f14d5d7c55b66a62ecdf8aad6186ac7fa76` | Measured (`dist/`) |
| **Linux Direct (`deb`)** | `dist/AvaNevis-Setup-0.4.1.deb` | `292,294,576` | `278.75 MiB` (`292.29 MB`) | `146c0535d71a6cbd329f613288e5119fd79931c1f2b9c5aed9a3a8cee258a005` | Measured (`dist/`) |
| **Linux Updater Metadata** | `dist/latest-linux.yml` | `698` | `698 B` | `993a2d4be4f5453689f6e50a21be7b653d58dcadef73109e3572816a8e32f760` | Measured (`dist/`) |
| **Linux Unpacked Tree** | `dist/linux-unpacked/` | `1,155,472,617` | `1,101.94 MiB` (`1,155.47 MB`) | `9,229` regular files, `1,048` symlinks, `779` dirs | Measured (`dist/`) |
| **Windows Direct (`NSIS`, post-`L-3`/`H-3`/`H-14`, `2026-12-13`)** | `dist/AvaNevis-Setup-0.4.1.exe` | `203,681,045` | `194.25 MiB` (`203.68 MB`) | `a518fb9b208cc57c316d981ea7ba356222354628c7db274337cc43a5c123100f` (`-25.17%` vs `272,188,943` B baseline) | Measured (`dist/`, Win 11 x64) |
| **Windows Store (`MSIX`, post-`L-3`/`H-3`/`H-14`, `2026-12-13`)** | `dist/msix/AvaNevis-Store-0.4.1-x64.msix` *(S1-A CUDA 13.5, `--test-identity`)* | `690,537,855` | `658.55 MiB` (`690.54 MB`) | `72b129215be0c7dbaab125adcd4fe3eb1babd88d7547068b5cbfc5495780318c` (`5,353` zip entries; `-22.52%` vs `891,271,536` B baseline) | Measured (`dist/msix/`, Win 11 x64) |
| **macOS Direct (`DMG`, post-Pyannote `v0.5.0`)** | `dist/AvaNevis-Setup-0.4.1.dmg` | `946,805,263` | `902.94 MiB` (`946.81 MB`) | `9972a7caa01d8343600a6a47f30a1d40e01c0a6643e682e3b09173e4808e3ae5` | Measured (`dist/`, macOS `arm64`) |
| **macOS Direct (`ZIP`, Squirrel.Mac)** | `dist/AvaNevis-Setup-0.4.1.zip` | `919,313,319` | `876.73 MiB` (`919.31 MB`) | `b3e04b94c963362c03dddd44b9e8bb697f8a9f9199383947a21c9a96b10f8471` | Measured (`dist/`, macOS `arm64`) |
| **macOS Updater Metadata** | `dist/latest-mac.yml` | `500` | `500 B` | `aa1a46aea8b5ffd3ff227c05de0167926bc1317d8b58f6fd98238a4ae742b9cf` | Measured (`dist/`, macOS `arm64`) |
| **macOS App Bundle (`.app`)** | `dist/mac-arm64/AvaNevis.app` | `915,963,825` | `873.53 MiB` (`915.96 MB`) | `9,426` regular files, `23` symlinks, `1,033` dirs | Measured (`dist/`, macOS `arm64`) |

---

### 1.2 Linux Unpacked Tree Breakdown (`dist/linux-unpacked/`)

Total `dist/linux-unpacked/`: **`1,155,472,617` bytes** (`9,229` regular files, `1,048` symlinks, `779` directories).  
Prepared `build/resources/` before packing: **`850,631,721` bytes** (`9,098` regular files, `1,048` symlinks).

#### A. Top-Level `dist/linux-unpacked/` & Electron Runtime (`293,151,355` B across `23` files)

| Entry | Exact Bytes | Share of Unpacked | Count |
|---|---:|---:|---|
| `resources/` | `862,321,262` | `74.63%` | `9,206` files, `1,048` symlinks |
| `avanevis` (Electron binary) | `248,560,968` | `21.51%` | `1` file |
| `resources.pak` | `13,289,880` | `1.15%` | `1` file |
| `icudtl.dat` | `10,686,384` | `0.92%` | `1` file |
| `LICENSES.chromium.html` | `5,813,468` | `0.50%` | `1` file |
| `libvk_swiftshader.so` | `4,272,504` | `0.37%` | `1` file |
| `libffmpeg.so` | `2,821,696` | `0.24%` | `1` file |
| `libvulkan.so.1` | `2,529,984` | `0.22%` | `1` file |
| `chrome_crashpad_handler` | `1,748,760` | `0.15%` | `1` file |
| `locales/` | `881,670` | `0.08%` | `8` files |
| `chrome_200_percent.pak` | `873,850` | `0.08%` | `1` file |
| `v8_context_snapshot.bin` | `736,456` | `0.06%` | `1` file |
| `chrome_100_percent.pak` | `543,756` | `0.05%` | `1` file |
| `snapshot_blob.bin` | `359,672` | `0.03%` | `1` file |
| `chrome-sandbox` | `31,104` | `<0.01%` | `1` file |
| `LICENSE.electron.txt` | `1,096` | `<0.01%` | `1` file |
| `vk_swiftshader_icd.json` | `107` | `<0.01%` | `1` file |

#### B. `dist/linux-unpacked/resources/` Breakdown (`862,321,262` B)

| Resource Subtree | Exact Bytes | Share of `resources/` | File / Symlink Count | Notes |
|---|---:|---:|---|---|
| `resources/python/` | `712,050,984` | `82.57%` | `9,081` files, `1,048` symlinks | Bundled CPython `3.13.18` + `site-packages` (details below) |
| `resources/bin/` | `90,214,151` | `10.46%` | `3` files | `speakrs-cli` (`89,758,568` B stripped PIE ELF), `speakrs-two-speaker-16k.wav` (`455,230` B), `speakrs-integrity.json` (`353` B) |
| `resources/ffmpeg/` | `48,299,480` | `5.60%` | `1` file | Static stripped `ffmpeg` (`n8.1.2-2` x64 ELF) |
| `resources/app.asar` | `9,980,399` | `1.16%` | `1` archive (`417` inner files) | App JS/HTML/CSS, `node_modules`, `build/parakeet/*.lock.json`, `legal/` |
| `resources/backend/` | `1,322,304` | `0.15%` | `94` files | Python backend (`audio/` `464,115` B, `transcription/` `222,063` B, `summaries/` `165,044` B, `history_qa/` `120,724` B, `meeting_manager.py` `80,497` B, `search/` `72,460` B, `diarization/` `64,101` B, `meetings/` `55,402` B, plus `3` `test_*.py` files totaling `24,855` B) |
| `resources/icon.ico` | `361,102` | `0.04%` | `1` file | App icon |
| `resources/legal/` | `71,646` | `0.01%` | `13` files | `THIRD_PARTY_NOTICES.md`, `FFMPEG-COMPLIANCE.json`, `PYTHON-BUNDLED-PACKAGES.md`, `speakrs-model-pack/` |
| Tray icons & manifests | `21,196` | `<0.01%` | `12` files | `iconTrayLinux*.png` (`15,823` B), `requirements-linux*.txt` (`2,216` B), `recording-overlay.png` (`737` B), `iconTemplate*`/`iconRecording*` (`2,078` B), `apparmor-profile` (`229` B), `app-update.yml` (`110` B), `package-type` (`3` B) |

#### C. `resources/app.asar` Internal Breakdown (`9,871,159` B raw across `417` files via `@electron/asar`)

| Path inside `app.asar` | Raw Bytes | Files | Details |
|---|---:|---:|---|
| `node_modules/` | `4,461,422` | `306` | `dompurify` (`1,574,178` B, `22` files), `js-yaml` (`951,248` B, `35` files), `marked` (`608,922` B, `10` files), `electron-updater` (`554,673` B, `66` files), `builder-util-runtime` (`170,683` B, `30` files), `argparse` (`162,580` B, `5` files), `adm-zip` (`137,560` B, `18` files), remaining `13` transitive modules (`301,578` B) |
| `build/` | `2,724,291` | `3` | `build/parakeet/macos-metal.lock.json` (`1,387,438` B), `windows-cuda.lock.json` (`674,897` B), `linux-cuda.lock.json` (`661,956` B) |
| `src/` | `2,614,723` | `96` | Main, preload, renderer, and AI add-on JS/HTML/CSS |
| `legal/` | `56,564` | `10` | License & compliance texts |
| `THIRD_PARTY_NOTICES.md` | `13,317` | `1` | Third-party notices |
| `package.json` | `842` | `1` | App manifest |

#### D. `resources/python/` Internal Breakdown (`712,050,984` B; `9,081` files, `1,048` symlinks)

- **Top-level layout:**
  - `lib/`: `626,678,054` B (`6,958` files, `3` symlinks)
  - `bin/`: `81,315,996` B (`25` files, `5` symlinks) — `bin/python3.13` alone is **`81,307,760` B** (`with debug_info, not stripped`)
  - `share/`: `2,226,608` B (`1,834` files, `1,040` symlinks — `terminfo` database)
  - `include/`: `1,830,326` B (`264` files — CPython headers)
- **Inside `python/lib/`:**
  - `lib/libpython3.13.so.1.0`: **`147,144,400` B** (`with debug_info, not stripped`)
  - `lib/python3.13/` excluding `site-packages` (stdlib): `19,690,664` B (`851` files) — largest dirs: `lib-dynload/` (`3,157,169` B), `__pycache__/` (`2,781,225` B), `encodings/` (`1,476,503` B), `idlelib/` (`1,156,339` B), `email/` (`614,935` B), `pydoc_data/` (`579,685` B), `asyncio/` (`524,813` B), `logging/` (`396,177` B), `http/` (`393,672` B)
  - Tcl/Tk libraries in `lib/` (`libtcl9tk9.0.so` `3,139,248` B, `libtcl9.0.so` `2,359,720` B, `tcl9.0/` `1,878,024` B, `tk9.0/` `817,569` B, `itcl4.3.8/` `344,469` B, `tcl9/` `339,894` B, `thread3.0.6/` `130,235` B): `9,009,159` B (`196` files)
  - `lib/libpython3.so`: `10,785` B; `lib/pkgconfig/`: `610` B (`2` files, `2` symlinks)
- **Inside `python/lib/python3.13/site-packages/` (`450,822,436` B, `5,907` files; `pip` and `ensurepip` absent):**
  - `av.libs/`: `105,379,294` B (`30` files) — bundled shared libs for PyAV (`libx265` `20,686,929` B, `libavcodec` `19,090,977` B, `libSvtAv1Enc` `7,559,161` B, `libxcb*` across 4 X11 libs totaling `25,197,748` B, `libavfilter` `5,474,729` B, `libavformat` `2,988,857` B, etc.)
  - `ctranslate2.libs/`: `86,656,610` B (`2` files) — `libctranslate2` (`84,541,753` B) + `libgomp` (`2,114,857` B)
  - `onnxruntime/`: `79,890,746` B (`624` files) — `capi/` (`71,688,315` B: `onnxruntime_pybind11_state` `36,644,168` B + `libonnxruntime.so.1.32.0` `34,824,680` B + `libonnxruntime_providers_shared.so` `14,632` B), `transformers/` (`4,847,664` B, `314` files), `quantization/` (`1,694,426` B, `118` files), `tools/` (`1,244,988` B, `157` files)
  - `numpy/`: `40,574,229` B (`1,309` files) + `numpy.libs/`: `23,848,649` B (`1` file)
  - `av/`: `32,374,215` B (`279` files)
  - `tokenizers/`: `11,609,229` B (`43` files)
  - `hf_xet/`: `11,426,144` B (`3` files)
  - `pygments/`: `8,494,046` B (`686` files)
  - `huggingface_hub/`: `6,633,084` B (`373` files)
  - `setuptools/`: `5,841,100` B (`566` files; `+59,808` B `.dist-info`)
  - `pydantic_core/`: `5,447,628` B (`8` files) + `pydantic/`: `3,782,705` B (`214` files)
  - `yaml/`: `3,264,172` B (`35` files)
  - `ctranslate2/`: `2,693,361` B (`55` files)
  - `rich/`: `2,561,156` B (`201` files); `google/`: `2,413,664` B (`117` files); `fsspec/`: `1,809,538` B (`116` files); `faster_whisper/`: `1,482,647` B (`19` files); `filelock/`: `1,440,724` B (`141` files); `anyio/`: `1,304,440` B (`93` files); `packaging/`: `1,050,674` B (`45` files); `typer/`: `974,981` B (`72` files); `click/`: `951,933` B (`35` files); `cffi/`: `809,869` B (`44` files)
- **Cross-cutting overhead inside Linux `resources/python/`:**
  - `__pycache__/` bytecode across `python/`: **`43,933,778` B** (`2,532` files)
  - `site-packages` `test`/`tests`/`testing` directories: **`15,337,852` B**

#### E. Flatpak Staging Implications (`Phase 5B` of [v0.5.0 Plan](../superpowers/plans/2026-12-05-v0.5.0-release-and-store-plan.md))

1. **BaseApp & SDK Deduplication (`~293.15 MB` uncompressed):** Using the Freedesktop SDK + `org.electronjs.Electron2.BaseApp` moves the Chromium/Electron runtime (`avanevis`, `resources.pak`, `icudtl.dat`, SwiftShader/Vulkan, `locales/`, `v8_context_snapshot.bin` = `293,151,355` B in `dist/linux-unpacked/`) out of the app-specific Flatpak OSTree layer into the shared runtime/BaseApp.
2. **FFmpeg Extension (`48.30 MB` saved):** Phase 5B specifies `org.freedesktop.Platform.ffmpeg-full` (or pinned source build) in place of the bundled `resources/ffmpeg/ffmpeg` (`48,299,480` B) binary.
3. **Offline Build vs Runtime Weight Downloads (`FLATPAK_ID` store mode):** Setting `distributionMode = 'store'` when `FLATPAK_ID` is present sets `allowsRuntimeCodeDownload = false` and `allowsSelfUpdate = false`. All npm dependencies (`flatpak-node-generator`), Python 3.13 + wheels (`flatpak-pip-generator`, Pyannote absent), and Rust crates (`flatpak-cargo-generator`) must be pinned offline at build time, while model weights (Whisper, Speakrs `67f963b`, Parakeet `.onnx`, `.gguf`) download at runtime via `--share=network` into XDG persistent storage.
4. **Non-NVIDIA Runtime Bundling vs GPU Sandbox Gate (`LNX-3`):** Under no-runtime-code-download rules, enabling Parakeet and Summaries & Chat (`llama.cpp`) inside Flatpak requires bundling the non-NVIDIA Python Parakeet runtime (`~327.7 MB` estimated in the v0.5.0 plan) and trimmed `llama.cpp` binaries (`~150–305 MB` Linux CUDA builds without `cudart`) inside `/app`, unless `LNX-3` sandbox testing proves host NVIDIA CUDA/cuDNN cannot be reached reliably from inside the Flatpak sandbox (in which case GPU add-on behavior is documented/gated honestly at `LNX-3`).

#### F. Linux Promoted Safe Trims Applied (`L-2`, 2026-12-10)

`build/prepare-resources.js` now applies the promoted Linux trims through `build/linux-python-trim.js` on every Linux prepare, for freshly staged and already prepared trees alike. `scripts/verify-linux-packaging.js` checks the same policy in the unpacked tree and in every Linux installer layout. The prepared-resource manifest gains a Linux-only `linuxPythonTrim` input, so a trim policy change re-stages Python.

**Baselines.** The `2026-12-07` `dist/linux-unpacked/` was measured before rebuilding: `1,156,077,263` B (`9,261` files, `1,048` symlinks). That is `604,646` B more than §1.2, because earlier verifier runs launched the packaged Python without `PYTHONDONTWRITEBYTECODE=1` and wrote bytecode into the package; the verifier now sets the variable and fails if the probe writes any. That tree also predates `a69ba17`, which moved to python-build-standalone `20261208` and new requirement pins. The same-input "before" figures below come from the `npm run build:linux:dir` trim log of the freshly staged `20261208` tree, before any trim ran. Byte counts are apparent sizes (files plus symlink lengths).

| Trim (Linux `resources/python/`) | Before, same inputs (B) | After (B) | Saved (B) | 2026-12-07 dist before (B) |
|---|---:|---:|---:|---:|
| `strip --strip-debug lib/libpython3.13.so.1.0` (`.symtab` and `.dynsym` kept) | `95,423,728` | `11,447,248` | `83,976,480` | `147,144,400` |
| `strip --strip-debug bin/python3.13` (`.symtab` and `.dynsym` kept) | `50,350,080` | `13,743,400` | `36,606,680` | `81,307,760` |
| `__pycache__/` outside pruned trees — **rejected and kept** (lead review, see below) | `24,974,504` | `24,974,504` | `0` | `33,547,762` |
| `site-packages` `tests/` (16 dirs: `numpy/**/tests`, `fsspec`, `certifi`, `pulsectl`; nested bytecode included) | `15,069,861` | `0` | `15,069,861` | `15,069,861` |
| `setuptools` + `setuptools-84.2.1.dist-info` + `_distutils_hack` + `distutils-precedence.pth` | `5,918,979` | `0` | `5,918,979` | `5,918,993` |
| Tcl/Tk libraries (`libtcl9.0.so`, `libtcl9tk9.0.so`, `tcl9.0`, `tk9.0`, `tcl9`, `itcl4.3.8`, `thread3.0.6`) | `10,536,485` | `0` | `10,536,485` | `9,009,159` |
| `tkinter`, `idlelib`, `turtledemo`, `turtle.py`, `pydoc_data`, `venv` | `2,295,948` | `0` | `2,295,948` | `2,295,948` |
| `lib-dynload/_tkinter.cpython-313-x86_64-linux-gnu.so` | `568,297` | `0` | `568,297` | `621,545` |
| `share/terminfo` + `share/man` | `2,236,296` | `0` | `2,236,296` | `2,236,296` |
| `include/` (CPython headers) | `1,830,326` | `0` | `1,830,326` | `1,830,326` |
| `bin/idle3*`, `bin/pydoc3*`, `bin/python3*-config` launchers | `3,659` | `0` | `3,659` | `3,659` |
| `lib/pkgconfig/` | `644` | `0` | `644` | `644` |
| **Total trimmed** (excluding the rejected bytecode row) | **`184,234,303`** (affected entries) | **`25,190,648`** | **`159,043,655`** | — |

| Tree | Before, same inputs (B) | After (B) | Saved | 2026-12-07 dist before (B) |
|---|---:|---:|---:|---:|
| `dist/linux-unpacked/` | `1,101,651,867` (derived: after + saved) | **`942,608,212`** (`4,084` files, `3` symlinks, `461` dirs) | `159,043,655` B (`14.44%`) | `1,156,077,263` (`−213,469,051` B, `−18.46%`) |
| `dist/linux-unpacked/resources/python/` | `658,072,232` (derived) | **`499,028,577`** (`3,947` files, `3` symlinks) | `159,043,655` B | `712,655,630` |
| Prepared `build/resources/` | `796,662,042` (derived) | `637,618,387` | `159,043,655` B | `850,631,721` (§1.2) |
| AppImage / `pacman` / `deb` installers | Not built on the same inputs | See §1.2 G (`L-4`, includes `L-2b`) | — | §1.1 |

**`__pycache__` prune rejected (lead review, 2026-12-10).** The first `L-2` commit pruned bytecode, which saved `24,974,504` B, about 2.7% of the tree. The lead measured the cost with the packaged interpreter: 7-run medians, packaged env, warm page cache, and a `PYTHONPYCACHEPREFIX` scratch cache standing in for bytecode. `import sqlite3, json, ssl` took `0.046 s` without bytecode and `0.013 s` with it; `import faster_whisper, numpy, onnxruntime, av` took `0.357 s` and `0.120 s`. Packaged runs spawn Python per call with `PYTHONDONTWRITEBYTECODE=1`, so pruning would add about `35 ms` to every light backend call and about `240 ms` to every model spawn, and it failed the Section 6.5 startup check. Stdlib and site-packages bytecode now stays; bytecode inside pruned trees (tests, `setuptools`, `tkinter`, and so on) goes with them. The verifier required shipped `json`, `subprocess` and `numpy` bytecode (replaced by full coverage and hash checks in `L-2b`, below) and fails if its own probe adds or rewrites any `.pyc`.

**Finding for the lead: shipped bytecode is stale in the packaged tree, so the runtime does not use it (fixed in `L-2b`, below).** The standalone archive ships no `.pyc` files. `prepare-resources` writes them when it runs pip: 164 of 530 stdlib modules (only those pip imports; frozen modules such as `os` never get one) and all 1,222 site-packages modules. All 1,386 headers are timestamp-based. In `build/resources/python` all 1,386 match their source. In `dist/linux-unpacked`, 1,364 are stale and only 22 match. electron-builder's `extraResources` copy rewrites source mtimes to the copy time (`1796920382`, 2026-12-10 16:33 UTC), while the headers keep the staged mtimes, for example `1704067200` (the archive's 2024-01-01) for stdlib files. Sizes still match. With the packaged env, `python -v` importing `sqlite3, json, ssl, faster_whisper, numpy, onnxruntime, av, ctranslate2, huggingface_hub, soxr` used 2 `.pyc` files, logged 248 "bytecode is stale" messages, and compiled 282 modules from source. 7-run medians, with "hidden" meaning bytecode is hidden behind an empty `PYTHONPYCACHEPREFIX` (it stayed empty):

| Import (packaged env) | `dist/linux-unpacked`, bytecode shipped | Same, hidden | `build/resources`, bytecode valid | Same, hidden |
|---|---:|---:|---:|---:|
| `sqlite3, json, ssl` | `0.059 s` | `0.047 s` | `0.013 s` | `0.046 s` |
| `faster_whisper, numpy, onnxruntime, av` | `0.367 s` | `0.367 s` | `0.160 s` | `0.364 s` |

So today the shipped bytecode only takes space. The startup benefit that justified keeping it appears only once the `.pyc` files survive packaging. Candidates: `compileall --invalidation-mode unchecked-hash` at prepare time, or preserving mtimes through packaging. AppImage, `pacman` and `deb` payloads are built from the same copied tree and were not measured; verify in `L-4`. Fixed in `L-2b` below.

**`L-2b` fix: unchecked-hash bytecode (2026-12-10, Workstream B).** After the `L-2` trims, Linux `prepare-resources` now runs `build/compile-python-bytecode.py` with the bundled interpreter through `build/linux-python-bytecode.js`. It compiles every `.py` under `lib/python3.13` (stdlib and site-packages) at optimization level 0 into unchecked-hash `.pyc` files, the same format as `compileall --invalidation-mode unchecked-hash`. These headers carry a source hash instead of an mtime, so the electron-builder copy cannot make them stale. The step runs on every prepare, fresh or already prepared. It rewrites only files whose bytes differ and deletes every other `__pycache__` entry, so a stale or pre-`L-2b` tree is upgraded. The output is deterministic: `co_filename` is relative to the Python root, `PYTHONHASHSEED=0` is set, and the compiler imports its own stdlib from source behind an empty `pycache_prefix`. A re-run of `prepare-build` wrote `0` of `1,752` files, and the prepared Python tree (contents and mtimes) and resource manifest stayed byte-identical. Compile-failure policy: a source that does not compile ships without a `.pyc` only if it is listed with a reason in `LINUX_PYTHON_BYTECODE_COMPILE_FAILURE_ALLOWLIST`. Any other failure fails the build. On the `20261208` inputs, all `1,752` sources compile, so the allowlist is empty. `backend/` still ships no bytecode. Windows and macOS keep pip's timestamp bytecode. Whether their packaging also makes it stale is unmeasured and is a follow-up for those hosts.

The verifier now requires every shipped `.pyc` under `python/` to be `__pycache__/<stem>.cpython-313.pyc` beside its source, with the CPython 3.13 magic and unchecked-hash flags (`0b01`). Orphan, sourceless, optimized or other-tag files fail, and so does any stdlib or site-packages source without bytecode. The runtime probe then re-hashes all `1,752` sources with the packaged interpreter (`importlib.util.source_hash`, `PYTHONDONTWRITEBYTECODE=1`) and compares each hash with the one embedded in its `.pyc`. On a scratch copy of `linux-unpacked`, an appended line in `json/encoder.py` failed with a hash mismatch, and a timestamp `.pyc` for `json/decoder.py` failed the flags check.

| Linux `resources/python/` bytecode | `L-2` (`942,608,212` B tree) | `L-2b` | Delta |
|---|---:|---:|---:|
| `.pyc` files (stdlib + site-packages) | `1,386` (`164` + `1,222`), timestamp | `1,752` (`530` + `1,222`), unchecked-hash | `+366` |
| `.pyc` bytes | `24,974,504` | `30,433,389` | `+5,458,885` |
| Stale in `dist/linux-unpacked` | `1,364` | `0` | — |
| `dist/linux-unpacked/` total | `942,608,212` (`4,084` files, `3` symlinks, `461` dirs) | **`948,067,097`** (`4,450` files, `3` symlinks, `480` dirs) | `+5,458,885` B (`+0.58%`) |
| `dist/linux-unpacked/resources/python/` | `499,028,577` | `504,487,462` | `+5,458,885` B |
| Prepared `build/resources/` | `637,618,387` | `643,077,272` | `+5,458,885` B |

Packaged env (`AVANEVIS_PACKAGED=1`, `PYTHONNOUSERSITE=1`, `PYTHONDONTWRITEBYTECODE=1`, `-s`, warm page cache). "Before" is the `L-2` `linux-unpacked`, re-measured in the same session before the rebuild; it matches the lead's numbers above. With `python -v`, importing `sqlite3, json, ssl, faster_whisper, numpy, onnxruntime, av, ctranslate2, huggingface_hub, soxr` went from `2` modules loaded from `.pyc`, `248` "bytecode is stale" messages and `282` source compiles to `284` from `.pyc`, `0` stale and `0` source compiles. 7-run medians of a fresh interpreter per run:

| Import (packaged `linux-unpacked`) | `L-2` before | `L-2b` after | Saved |
|---|---:|---:|---:|
| `sqlite3, json, ssl` | `0.046 s` | **`0.013 s`** | `33 ms` |
| `faster_whisper, numpy, onnxruntime, av` | `0.366 s` | **`0.123 s`** | `243 ms` |
| `meeting_manager` (backend on `PYTHONPATH`, backend still from source) | `0.140 s` | **`0.040 s`** | `100 ms` |
| `pass` (interpreter floor) | `0.007 s` | `0.005 s` | — |

**Runtime evidence (`L-2b`, CachyOS x86_64):** `verify:linux:packaged -- --unpacked` passed twice, and `verify-speakrs-packaging.js --packaged` passed. The packaged interpreter imported the `L-2` module list, including `sqlite3` with FTS5, and `70` Linux backend modules with no failures. It ran a cached `faster-whisper` `tiny` CPU `int8` transcription with VAD on `speakrs-two-speaker-16k.wav`, offline (`HF_HUB_OFFLINE=1`, no downloads). The run added or rewrote no `.pyc` (`1,752` before and after, same sizes and mtimes). AppImage, `pacman` and `deb` payloads and the app-level performance rerun were pending `L-4`; both are done (§1.2 G and [V0_5_PERFORMANCE_BASELINE.md](V0_5_PERFORMANCE_BASELINE.md) §11).

**Unimplemented Workstream B candidate:** shipping bytecode for `backend/` (which has never shipped any) measured `0.141 s` → `0.030 s` on `import meeting_manager` in the lead's run. With `L-2b` stdlib/site-packages bytecode in place, the same import is now `0.040 s` with backend from source, so the remaining backend-only gain is about `10 ms` per spawn. The verifier still forbids backend bytecode.

**Kept deliberately:** `numpy/testing` (public API), `unittest`, `pydoc.py`, `curses`, `lib/python3.13/config-3.13-*` (`272,216` B; `sysconfig` metadata), the remaining console-script launchers, and all Decision **E1** candidates (`av.libs/`, `onnxruntime/{transformers,quantization,tools}`). No backend, Parakeet ONNX, Speakrs or `llama.cpp` path imports `setuptools`, `pkg_resources`, `distutils`, `tkinter`, `venv`, `pydoc_data` or any `tests` package. `cffi` uses `setuptools`/`distutils` only to compile extensions, and `soundcard` loads PulseAudio through `ffi.dlopen`. The remaining `pkg_resources`, `tkinter` and `venv` imports sit in unused benchmark, `tqdm.tk` and `hf extensions` CLI modules.

**Runtime evidence (`2026-12-10`, CachyOS x86_64):** `verify:linux:packaged -- --unpacked` passed twice; the second run confirms the probe added or rewrote no bytecode. `verify-speakrs-packaging.js --packaged` passed. The packaged interpreter, with user site and bytecode writes disabled, imported `faster_whisper`, `ctranslate2`, `onnxruntime`, `av`, `numpy`, `sqlite3` (FTS5), `ssl`, `ctypes`, `filelock`, `huggingface_hub`, `pulsectl`, `soundcard`, `soxr`, `tokenizers` and `numpy.testing`, plus 68 Linux backend modules. It also ran a cached `faster-whisper` `tiny` CPU `int8` transcription with VAD on `speakrs-two-speaker-16k.wav`. The smoke wrote no bytecode, and `verify:linux:packaged` passed twice on the follow-up build too. The full cold-start and RTF rerun ran in `L-4` (see [V0_5_PERFORMANCE_BASELINE.md](V0_5_PERFORMANCE_BASELINE.md) §11).

#### G. Linux Integrated Installer Sizes (`L-4`, 2026-12-10)

One `npm run build:linux` on `release/0.5.0` at `f25d831` (Electron `46.0.0-beta.2`, python-build-standalone `3.13.18+20261208`, `L-2` trims and `L-2b` unchecked-hash bytecode). Exact bytes measured from `dist/`; tree sizes are apparent sizes (files plus symlink lengths), as above.

**Label for the comparison:** the "before" column is the `2026-12-07` build in §1.1 (`70f9dea`, Electron `46.0.0-alpha.15`, python-build-standalone `20261201` with older requirement pins). The Python archive pin, requirement pins and Electron pin all changed between the two builds, so the deltas mix the trims and bytecode with those input changes. They are not a same-input measure of the trims; §1.2 F holds that figure for `linux-unpacked`. No pre-trim installer was built on the `20261208` inputs.

| Artifact | `2026-12-07` before (B) | `L-4` after (B) | Delta (B) | Delta | `L-4` SHA-256 |
|---|---:|---:|---:|---:|---|
| `dist/AvaNevis-Setup-0.4.1.AppImage` | `393,175,710` | **`334,617,418`** (`319.12 MiB`) | `−58,558,292` | `−14.89%` | `15ed4c5aea525705e1650cc12c91f60d6b717622b41bd9490bff8444f49834ea` |
| `dist/AvaNevis-Setup-0.4.1.pkg.tar.zst` | `355,224,991` | **`306,928,914`** (`292.71 MiB`) | `−48,296,077` | `−13.60%` | `ca979ce3e12597c627ba4414170be319076f2268b1f80fb78661c952d9894661` |
| `dist/AvaNevis-Setup-0.4.1.deb` | `292,294,576` | **`253,017,140`** (`241.30 MiB`) | `−39,277,436` | `−13.44%` | `370618c957a45594cbdfbb69e0fa0f251e7fdd530d4f91dbeb28e8a447aa5f73` |
| `dist/latest-linux.yml` | `698` | `698` | `0` | — | `26421431c6757d2dba531e4192b4cfca613a36ca178c048756dfc4f8990ad32c` |
| `dist/linux-unpacked/` | `1,155,472,617` (§1.2) | **`948,067,329`** (`4,452` files, `3` symlinks, `479` dirs) | `−207,405,288` | `−17.95%` | — |
| `dist/linux-unpacked/resources/python/` | `712,050,984` (§1.2 D) | `504,487,462` (`4,313` files, `3` symlinks) | `−207,563,522` | `−29.15%` | — |

`resources/python/` is byte-for-byte the `L-2b` figure (`504,487,462` B). The whole tree is `232` B larger than the `L-2b` record (`948,067,097` B), outside `resources/python/`; `L-3` (Windows/Store code, tests and docs) landed in between, and the difference was not attributed further.

**Bytecode in every installer payload.** The AppImage (`--appimage-extract`), `pacman` (`tar --zstd -x`) and `deb` (`dpkg-deb -x`) payloads were extracted to a scratch area. A checker run with each payload's own interpreter (`-I -B`) found, in every format and in `linux-unpacked`: `1,752` `.pyc` files for `1,752` stdlib and site-packages sources, all CPython 3.13 magic with unchecked-hash flags, `1,752` embedded source hashes equal to `importlib.util.source_hash` of the shipped source, `0` orphans, `0` sources without bytecode, and all `1,752` files byte-identical to `linux-unpacked`. Details are in [V0_5_QUALIFICATION.md](V0_5_QUALIFICATION.md) (Linux `L-4` section).

#### H. Whisper Packages Removed (`H-3`, 2026-12-10)

H-3 dropped `faster-whisper` and `ctranslate2` from the Linux and Windows pins, and `mlx-whisper` and the torch install-and-prune step from macOS. `av` and `tokenizers` were only in the closure through `faster-whisper`, so they left with it. One `npm run build:linux:dir` on the H-3 tree re-staged Python from scratch (`Runtime inputs changed`), then `verify:linux:packaged -- --unpacked` passed (`exit=0`). The verifier now also checks the bundled Parakeet base runtime against its lock (`59` files) and rejects `faster_whisper`, `ctranslate2` or `mlx_whisper` in the packaged Python. Only the unpacked tree was built, so installer bytes are not re-measured here.

**Before** is the `dist/linux-unpacked/` left by the last pre-H-3 `build:linux:dir`, measured before rebuilding. It was built on 2026-12-10 at 20:18 UTC from the H-1/H-2 code, with the bundled Parakeet base runtime. Its `resources/python/` matches the `L-4` figure byte for byte. Sizes are apparent sizes, as above.

| Tree | Before (B) | After `H-3` (B) | Delta (B) | Delta |
|---|---:|---:|---:|---:|
| `dist/linux-unpacked/` | `955,094,501` (`4,509` files, `3` symlinks, `490` dirs) | **`714,433,698`** (`4,037` files, `3` symlinks, `433` dirs) | `−240,660,803` | `−25.20%` |
| `dist/linux-unpacked/resources/python/` | `504,487,462` (`4,313` files) | **`264,039,508`** (`3,844` files) | `−240,447,954` | `−47.66%` |
| `dist/linux-unpacked/resources/runtimes/` (Parakeet base) | `7,014,532` | `7,014,532` | `0` | — |

Site-packages directories that were removed, measured in the before tree:

| Directory | Bytes |
|---|---:|
| `av.libs/` + `av/` + `av-18.1.1.dist-info/` | `137,802,327` |
| `ctranslate2.libs/` + `ctranslate2/` + `ctranslate2-4.9.2.dist-info/` | `89,368,190` |
| `tokenizers/` + `tokenizers-0.23.3.dist-info/` | `11,773,704` |
| `faster_whisper/` + `faster_whisper-1.2.1.dist-info/` | `1,501,922` |
| **Total** | **`240,446,143`** |

The other `1,811` B of the Python delta and the `212,849` B outside `resources/python/` (app code and tests changed in the same slice) were not attributed further. `scipy` was never in the Linux or Windows closure. On macOS it now ships only inside the MLX Parakeet runtime lock, not in the main bundle. macOS and Windows bundle sizes were not re-measured on this host.

#### I. Parakeet GPU Runtime Moved to CUDA 13 (`H-5`, 2026-12-10)

H-5 changes only the setup-time Parakeet CUDA locks. Nothing NVIDIA is bundled, so installers do not change: the H-5 `build:linux:dir` tree is `714,420,976` B, which is `−12,722` B against H-3 (app code and tests only). The table compares the pre-H-5 CUDA 12 locks (`e5be523`) with the CUDA 13 locks. Lock figures sum `sizeBytes` over wheels and `extractedFiles`. "Measured" figures are the installed generation directory in a disposable packaged profile on the RTX 4070 host, including `install.json` and `device.json`.

| Item | CUDA 12 (B) | CUDA 13 (B) | Delta (B) | Delta |
|---|---:|---:|---:|---:|
| Linux lock wheel downloads (`17` wheels both) | `2,081,399,060` | `1,589,187,401` | `−492,211,659` | `−23.65%` |
| Linux lock extracted runtime | `3,449,368,707` | `2,621,318,689` | `−828,050,018` | `−24.01%` |
| Linux installed generation (measured; CUDA 12 from L-5) | `3,449,668,480` | `2,621,617,015` | `−828,051,465` | `−24.00%` |
| Linux full GPU setup download (wheels + fp32 model + VAD) | `4,633,672,303` | `4,141,460,644` | `−492,211,659` | `−10.62%` |
| Windows lock wheel downloads (`18` wheels both) | `1,952,791,038` | `1,351,659,673` | `−601,131,365` | `−30.78%` |
| Windows lock extracted runtime (not installed on hardware) | `3,058,970,517` | `2,053,514,478` | `−1,005,456,039` | `−32.87%` |

#### J. Summaries & Chat Runtime Moved to CUDA 13.5 (`H-6`, 2026-12-11)

H-6 makes the pinned `llama.cpp b13023` CUDA 13.5 runtime the default on Windows and Linux; nothing NVIDIA is bundled in direct installers (`dist/linux-unpacked` is `714,459,593` B, `+38,617` B vs H-5 from app code/tests only). Legacy CUDA 12 entries (`b13023` CUDA 12, `b9173`/`v0.3.0`, `b12631`) stay only for existing-install continuity until Repair. The table compares the pre-H-6 `b13023` CUDA 12 default with the `b13023` CUDA 13.5 default (`src/ai-addon-state.js`). The Linux CUDA 13.5 installed directory was measured directly in the H-6 RTX 4070 packaged smoke (`914,616,342` B across `55` files, matching the sum of pinned `expandedBytes` to the byte); Windows figures are from the pinned archives (not installed on a Windows host here).

| Item | CUDA 12 (`b13023`) (B) | CUDA 13.5 (`b13023`) (B) | Delta (B) | Delta |
|---|---:|---:|---:|---:|
| Linux runtime archive downloads (`2` `.tar.gz` archives) | `824,320,967` | `677,951,134` | `−146,369,833` | `−17.76%` |
| Linux installed runtime (`llama-cpp-b13023-linux-x64-cuda-*`, measured for 13.5) | `1,162,600,942` | `914,616,342` | `−247,984,600` | `−21.33%` |
| Windows runtime archive downloads (`2` `.zip` archives) | `767,268,722` | `661,284,547` | `−105,984,175` | `−13.81%` |
| Windows extracted runtime (pinned `expandedBytes`, not installed on hardware) | `1,451,482,909` | `847,978,093` | `−603,504,816` | `−41.58%` |
| Windows Store MSIX trimmed `llama.cpp` (`27` files, Decision `S1-A`, §2) | `863,480,093` *(uncomp)* / `378,895,180` *(ZIP L6)* | `279,247,645` *(uncomp)* / `229,904,160` *(ZIP L6)* | `−584,232,448` *(uncomp)* / `−148,991,020` *(ZIP L6)* | `−67.66%` *(uncomp)* / `−39.32%` *(ZIP L6)* |

#### K. Full Linux Installers Post-`H-3`/`H-14` (`H-9`, 2026-12-11)

One `npm run build:linux` on `release/0.5.0` at `48ec4d4` (Electron `46.0.0-beta.2`, python-build-standalone `3.13.18+20261208`, `L-2`/`L-2b` trims & unchecked-hash bytecode, `H-1` bundled Parakeet base runtime, `H-3` Whisper removal, `H-4`–`H-8`, `H-12`–`H-14`, `H-16`). Exact bytes measured from `dist/`; tree sizes are apparent sizes (files plus symlink lengths). `npm run verify:linux:packaged -- --unpacked --appimage --pacman --deb`, `node scripts/verify-speakrs-packaging.js --packaged` & `--check-product-modes`, and non-FUSE2 `AppImage --appimage-help` all exited `0`.

| Artifact | `L-4` (`f25d831`, with Whisper) (B) | `H-9` (`48ec4d4`, Parakeet-only) (B) | Delta vs `L-4` | Delta vs `2026-12-07` (§1.1) | `H-9` SHA-256 |
|---|---:|---:|---:|---:|---|
| `dist/AvaNevis-Setup-0.4.1.AppImage` | `334,617,418` | **`267,882,779`** (`255.47 MiB`) | `−66,734,639` (`−19.94%`) | `−125,292,931` (`−31.87%`) | `e941fd73b828fabf364b9d52f7e9219ecd775bd9f9f77a1f981f523d7e26855f` |
| `dist/AvaNevis-Setup-0.4.1.pkg.tar.zst` | `306,928,914` | **`247,316,445`** (`235.86 MiB`) | `−59,612,469` (`−19.42%`) | `−107,908,546` (`−30.38%`) | `e6121f52b79b4d2decd2b08db3d907530abfd916d435a44311cbca967ae26eab` |
| `dist/AvaNevis-Setup-0.4.1.deb` | `253,017,140` | **`202,973,060`** (`193.57 MiB`) | `−50,044,080` (`−19.78%`) | `−89,321,516` (`−30.56%`) | `97462fbe53b57c30383e05c8b8bb69f303870c2aed5c2c1c3c3f9ac4c4fb3267` |
| `dist/latest-linux.yml` | `698` | `698` | `0` | `0` | `cf111bd535c02d66424d8494a96218934a801094870f73ae27da4010c54ae6b5` |
| `dist/linux-unpacked/` | `948,067,329` | **`714,477,448`** (`681.38 MiB`; `4,038` files, `3` symlinks, `432` dirs) | `−233,589,881` (`−24.64%`) | `−440,995,169` (`−38.17%`) | — |
| `dist/linux-unpacked/resources/python/` | `504,487,462` | **`264,039,508`** (`251.81 MiB`; `3,844` files, `3` symlinks, `405` dirs) | `−240,447,954` (`−47.66%`) | `−448,011,476` (`−62.92%`) | — |
| `dist/linux-unpacked/resources/runtimes/` | `0` *(absent)* | **`7,014,532`** (`6.69 MiB`; `59` files, Parakeet CPU base) | `+7,014,532` | `+7,014,532` | — |
| `dist/linux-unpacked/resources/app.asar` | `9,980,399` *(§1.2 B)* | **`10,241,715`** (`9.77 MiB`) | — | `+261,316` | — |
| `dist/linux-unpacked/resources/bin/speakrs-cli` | `89,758,568` *(§1.2 B)* | **`89,758,408`** (`85.60 MiB`) | — | `−160` | `9de7e140db9caa33e109e4d794b2f75151da86a4151678a3fcaeea69718980be` |

#### L. Final Linux Installers Post-`beta.3` / `H-15` / `H-17` / `H-18` / `7d9c695` / `b55a373` / `43c689d` (`H-9`, 2026-12-13)

One `npm run build:linux` (`51 s`) on `release/0.5.0` at `c30c93f` (Electron `46.0.0-beta.3`, python-build-standalone `3.13.18+20261208`, updated Python pins & Speakrs `Cargo.lock` from `43c689d`, `L-2`/`L-2b` trims & `1,640` unchecked-hash `.pyc` files totaling `29,077,110` B, `H-1` bundled Parakeet CPU base runtime, `H-17` live source mute, `H-18` multi-shard Qwen4, `7d9c695` runtime optimizations, and `b55a373`/`5467cc9` UX polish). Regular-file byte sums measured from `dist/`; `npm run verify:linux:packaged -- --unpacked --appimage --pacman --deb`, `node scripts/verify-speakrs-packaging.js` (catalog, `--packaged`, `--check-product-modes`), and non-FUSE2 static-PIE `AppImage --appimage-help` all exited `0`.

| Artifact | Prior `H-9` (`48ec4d4`, `beta.2`) (B) | Final `H-9` (`c30c93f`, `beta.3`) (B) | Delta vs `48ec4d4` | Final `H-9` SHA-256 |
|---|---:|---:|---:|---|
| `dist/AvaNevis-Setup-0.4.1.AppImage` | `267,882,779` | **`268,050,018`** (`255.63 MiB`) | `+167,239` (`+0.06%`) | `81def802692a1ee227b849a0a8420ef24881e27dfe4ff49950812cbc22f13371` |
| `dist/AvaNevis-Setup-0.4.1.pkg.tar.zst` | `247,316,445` | **`247,566,778`** (`236.10 MiB`) | `+250,333` (`+0.10%`) | `8d6a963c2618e0647edce6cacbf0cb53a11bf6c214f8ff9ff499e645476287b7` |
| `dist/AvaNevis-Setup-0.4.1.deb` | `202,973,060` | **`203,061,224`** (`193.65 MiB`) | `+88,164` (`+0.04%`) | `e6e8014c36d3f4c6b5b81a3b00e314207cee4688d5817d79de3b20e8de83f0dd` |
| `dist/latest-linux.yml` | `698` | `698` | `0` | `ded47bf76f19f94928478b8d2522ca47182b344a2eed7dfb953dde403e027b7b` |
| `dist/linux-unpacked/` | `714,477,448` | **`715,102,949`** (`681.98 MiB`; `4,042` regular files) | `+625,501` (`+0.09%`) | — |
| `dist/linux-unpacked/resources/python/` | `264,039,508` | **`264,156,716`** (`251.92 MiB`; `3,847` regular files, `1,640` `.pyc`) | `+117,208` (`+0.04%`) | — |
| `dist/linux-unpacked/resources/runtimes/parakeet-base/` | `7,014,532` | **`7,014,532`** (`6.69 MiB`; `59` regular files) | `0` | — |
| `dist/linux-unpacked/resources/bin/speakrs-cli` | `89,758,408` | **`89,758,696`** (`85.60 MiB`) | `+288` | `0d605a7fbab5c46dbb651d5f45b64267ee84cfc61bb1c65696f83b4fbe74814f` |

---

### 1.3 Windows Direct NSIS & Store MSIX Staging

#### A. Verified Windows Host Measurements (Cited from [V0_5_QUALIFICATION.md](V0_5_QUALIFICATION.md))

- **Direct NSIS installer (`dist/AvaNevis-Setup-0.4.1.exe`):** `272,188,943` B (SHA-256 `7f64d6a3e46d33e52b0b1721037f9b71d4c5c0f41166ac41a559d5280e7ba55c`).
- **Store MSIX (`dist/msix/AvaNevis-Store-0.4.1-x64.msix`, `--test-identity`, S1-A CUDA 13.5):** `891,271,536` B / `11,656` zip entries (SHA-256 `2d192a6957fe31e91e050ab959ffdac301674d401f801808eae686488b0e60e1`).
- **Bundled `speakrs-cli.exe`:** `90,031,616` B (SHA-256 `f4f32624c7cbb1e7cff2e2e9b94fde73c19cc55196a6722838cc27324d91b4fb`); `speakrs-two-speaker-16k.wav`: `455,230` B.
- **Direct NSIS `ctranslate2/cudnn64_9.dll`:** `266,288` B (SHA-256 `9edbcdff73b0af070eb160b2ce66e59feca04aa017351d8eedcc5e8e149967d2`; retained in Direct NSIS, pruned in Store MSIX by `scripts/build-msix.js`).
- **Staged Store Parakeet non-NVIDIA runtime:** `487,046,730` B / `3,181` files.
- **Staged Store trimmed `llama.cpp b13023` CUDA 13.5:** `279,247,645` B / `27` files.

#### B. Pinned `pythonWin` & `ffmpegWin` Archive Inspection (`build/download-manifest.js`)

Both archives were downloaded to a temporary audit directory, verified against `build/download-manifest.js` SHA-256 pins, inspected, and deleted after measurement:

1. **`pythonWin` (`cpython-3.13.18+20261201-x86_64-pc-windows-msvc-install_only.tar.gz`):**
   - Archive size: **`48,616,498` B** | Verified SHA-256: `f8d22ea1ca7274e0f48910911c0082b5b0562b1dd254d1aafa56887a2b4eee10`
   - Total raw extracted tree: **`153,353,676` B** across **`3,427` files**
   - Top-level breakdown: `DLLs/` (`78,890,832` B, `74` files), `Lib/` (`38,047,675` B, `1,805` files), `python313.pdb` (`19,296,256` B), `tcl/` (`6,925,566` B, `1,270` files), `python313.dll` (`6,158,336` B), `include/` (`1,793,800` B, `264` files), `libs/` (`563,604` B, `2` files), `pythonw.pdb` (`561,152` B), `python.pdb` (`552,960` B), `python3.pdb` (`126,976` B), `vcruntime140.dll` (`124,544` B), `python.exe` (`91,648` B), `pythonw.exe` (`90,112` B), `python3.dll` (`58,368` B), `vcruntime140_1.dll` (`49,792` B), `LICENSE.txt` (`22,055` B).
   - **Pre-build pruning already performed by `build/prepare-resources.js`:** `Lib/test`, `Lib/idlelib`, `Lib/turtledemo` (`1,219,590` B, `112` files) + `Lib/ensurepip` (`1,960,101` B, `4` files) + `Lib/site-packages/pip*` (`11,668,186` B, `957` files) = **`14,847,877` B** (`1,073` files) removed before installing `requirements-windows-build.txt`. Remaining post-prune base Python (prior to `requirements-windows-build.txt`): **`138,505,799` B** (`2,354` files).
   - **Major unpruned overhead inside `pythonWin`:**
     - **`.pdb` debug symbol files (`41` files total):** **`89,542,656` B** (`58.39%` of raw `pythonWin`, `64.65%` of post-prune base Python) — led by `DLLs/libcrypto-3-x64.pdb` (`22,704,128` B), `python313.pdb` (`19,296,256` B), `DLLs/libssl-3-x64.pdb` (`5,320,704` B), `DLLs/sqlite3.pdb` (`5,296,128` B), `Lib/venv/scripts/nt/venvwlauncher.pdb` (`3,960,832` B), `Lib/venv/scripts/nt/venvlauncher.pdb` (`3,944,448` B), `DLLs/_testcapi.pdb` (`1,839,104` B), `DLLs/_decimal.pdb` (`1,642,496` B), `DLLs/_lzma.pdb` (`1,478,656` B), `DLLs/_ssl.pdb` (`1,355,776` B), `DLLs/_ctypes.pdb` (`1,273,856` B), `DLLs/pyexpat.pdb` (`1,273,856` B).
     - **`tcl/` + `tk86t.dll` + `tcl86t.dll` + `_tkinter.pyd` + `Lib/tkinter` + `Lib/turtle.py` + `Lib/idlelib`:** `13,111,425` B (`1,314` files) total in archive (`11,955,086` B remaining after `idlelib` is pruned).
     - **`Lib/venv/` (excluding the 2 `.pdb` files above):** `524,730` B (`10` files, including `venvlauncher.exe` and `venvwlauncher.exe`).
     - **`include/` + `libs/` + `Lib/pydoc_data/` + `Lib/__pycache__/`:** `1,793,800` + `563,604` + `579,685` + `2,612,498` = `5,549,587` B.

2. **`ffmpegWin` (`ffmpeg-8.1.2-essentials_build.zip`):**
   - Archive size: **`109,728,040` B** | Verified SHA-256: `db580001caa24ac104c8cb856cd113a87b0a443f7bdf47d8c12b1d740584a2ec`
   - Full archive uncompressed: `318,594,126` B (`45` files).
   - **Staged subset (`build/prepare-resources.js`):** copies only `bin/ffmpeg.exe` (**`101,897,728` B** uncompressed; `35,710,575` B deflate-compressed in upstream zip) and `LICENSE` (`35,147` B); `ffplay.exe` (`103,382,528` B), `ffprobe.exe` (`101,692,928` B), `doc/`, and `presets/` are already discarded during resource preparation.

#### C. Parakeet Non-NVIDIA Windows Wheels (`build/parakeet/windows-cuda.lock.json`)

Per `build/parakeet/windows-cuda.lock.json` (`18` wheels total: `7` `nvidia-*` CUDA/cuDNN wheels excluded for Store bundling, `11` non-NVIDIA wheels retained under `resources/runtimes/parakeet/`):

| # | Wheel Filename | `.whl` Compressed (B) | Extracted Uncompressed (B) | Files | Verified SHA-256 |
|---:|---|---:|---:|---:|---|
| 1 | `onnxruntime_gpu-1.23.2-cp313-cp313-win_amd64.whl` | `244,507,535` | `406,205,176` | `323` | `7f1b3f49e5e126b99e23ec86b4203db41c2a911f6165f7624f2bc8267aaca767` |
| 2 | `numpy-2.5.5-cp313-cp313-win_amd64.whl` | `12,573,354` | `41,953,406` | `945` | `e0608d1585557b68dcb6a70a41654f7536567960afad79d91752d2863b242b68` |
| 3 | `sympy-1.14.0-py3-none-any.whl` | `6,299,353` | `26,841,861` | `1,570` | `e091cc3e99d2141a0ba2847328f5479b05d94a6635cb96148ccb3f34671bd8f5` |
| 4 | `onnx_asr-0.12.0-py3-none-any.whl` | `3,980,006` | `7,014,532` | `59` | `5e7ceca454609819ea7833f61e2302e0c8f6ece4f8a78b66c5daba53cb51de4a` |
| 5 | `mpmath-1.3.0-py3-none-any.whl` | `536,198` | `1,950,197` | `92` | `a0b2b9fe80bbcd81a6647ff13108738cfb482d481d826cc0e02f5b35e5c88d2c` |
| 6 | `protobuf-7.36.2-cp310-abi3-win_amd64.whl` | `456,514` | `1,711,365` | `63` | `a300819d441e078a5608c0d3c709796bb548136058fda017ae51d425b44fd353` |
| 7 | `packaging-26.4-py3-none-any.whl` | `140,049` | `533,676` | `29` | `81383611a09c1bc0b08b76e0fd5829d7c6824c65b27a6aee339da133f4233ea2` |
| 8 | `pyreadline3-3.5.4-py3-none-any.whl` | `83,178` | `298,826` | `50` | `eaf8e6cc3c49bcccf145fc6067ba8643d1df34d604a1ec0eccbf7a18e6d3fae6` |
| 9 | `humanfriendly-10.0-py2.py3-none-any.whl` | `86,794` | `298,660` | `22` | `1697e1a8a8f550fd43c2865cd84542fc175a61dcb779b6fee18cf6b6ccba1477` |
| 10 | `coloredlogs-15.0.1-py2.py3-none-any.whl` | `46,018` | `151,043` | `14` | `612ee75c546f53e92e70049c9dbfcc18c935a2b9a53b66085ce9ef6a6e5c0934` |
| 11 | `flatbuffers-25.12.19-py2.py3-none-any.whl` | `26,661` | `87,988` | `14` | `7634f50c427838bb021c2d66a3d1168e9d199b0607e6329399f04846d42e20b4` |
| **Total** | **11 non-NVIDIA wheels** | **`268,735,660`** | **`487,046,730`** | **`3,181`** | Exact match to `V0_5_QUALIFICATION.md` (`487,046,730` B / `3,181` files) |

**Internal Subtree Audit & Runtime Import Classification (`backend/transcription/parakeet_*.py` & `onnx_asr`):**

`backend/transcription/parakeet_transcriber.py`, `parakeet_onnx.py`, and `parakeet_bootstrap.py` import only `onnxruntime`, `onnx_asr`, and `numpy`, using `CUDAExecutionProvider` exclusively (`onnx_asr.load_vad('silero', providers=['CUDAExecutionProvider'])` and `onnx_asr.load_model('nemo-parakeet-tdt-0.6b-v2', providers=['CUDAExecutionProvider'])`). Inspecting every `.py` file inside `onnx_asr-0.12.0` and core `onnxruntime/*.py` shows:

| Package / Subtree | Uncompressed (B) | Wheel Deflate (B) | Files | Classification | Rationale from Actual Imports |
|---|---:|---:|---:|---|---|
| `onnxruntime/capi/onnxruntime_providers_cuda.dll` | `366,219,320` | `230,701,447` | `1` | **Required (GPU)** | Provides `CUDAExecutionProvider` (90.16% of `onnxruntime-gpu`); links user CUDA 12 + cuDNN 9 at runtime |
| `onnxruntime/capi/onnxruntime_pybind11_state.pyd` | `19,462,216` | `6,807,863` | `1` | **Required** | Core Python C++ binding imported by `onnxruntime.capi._pybind_state` |
| `onnxruntime/capi/onnxruntime.dll` | `15,551,008` | `5,744,434` | `1` | **Required** | Core ONNX Runtime engine |
| `onnxruntime/capi/onnxruntime_providers_shared.dll` | `22,088` | `12,553` | `1` | **Required (GPU)** | Shared provider interface used by `onnxruntime_providers_cuda.dll` |
| `onnxruntime/capi/onnxruntime_providers_tensorrt.dll` | `849,976` | `323,340` | `1` | **Potentially Trimmable** | Only referenced by `TensorrtExecutionProvider` in `onnxruntime_inference_collection.py`; AvaNevis never enables TensorRT |
| `onnxruntime/transformers/` | `2,380,914` | `504,929` | `156` | **Potentially Trimmable** | Only referenced lazily at `onnxruntime/__init__.py:246` inside `get_device_info` (`try/except`) |
| `onnxruntime/quantization/` | `741,456` | `163,918` | `58` | **Potentially Trimmable** | Zero imports from `onnxruntime/__init__.py`, `onnxruntime/capi/`, or `onnx_asr` |
| `onnxruntime/tools/` | `499,408` | `114,672` | `79` | **Potentially Trimmable** | Zero imports from `onnxruntime/__init__.py`, `onnxruntime/capi/`, or `onnx_asr` |
| `onnxruntime` tests / `.h` / `.hpp` / `.pyi` / `.lib` / `.pdb` | `0` | `0` | `0` | *(Already absent)* | Not shipped in `onnxruntime_gpu-1.23.2` wheel |
| `sympy/` + `mpmath/` | `28,792,058` | `6,835,551` *(whl)* | `1,662` | **Potentially Trimmable** *(verify metadata)* | Declared in `onnxruntime_gpu` `Requires-Dist` for ONNX `training`/`dynamo` export; zero runtime imports in core `onnxruntime/*.py` or `onnx_asr`. Note `sympy/tests` (`9,716,717` B, `690` files) + `mpmath/tests` (`435,217` B, `36` files) alone are `10,151,934` B |
| `coloredlogs` + `humanfriendly` + `pyreadline3` | `748,529` | `215,990` *(whl)* | `86` | **Potentially Trimmable** *(verify metadata)* | Zero imports in core `onnxruntime/*.py` or `onnx_asr` |
| `numpy/tests/` | `7,208,922` | — | `505` | **Trimmable (Dead test suite)** | Unit tests only; never imported at runtime |
| `numpy` headers/stubs/docs (`.h`/`.hpp`/`.pxd`/`.pyi`/`.lib`/`.a`/`.md`/`.rst`) | `2,939,605` | — | `341` | **Trimmable (Build/type metadata)** | C-API headers/stubs (`numpy/__init__.pyi` `293,248` B, `numpy/typing/` `731,419` B, etc.) |
| `numpy` runtime (`numpy.libs/` `21,164,624` B + `numpy/_core` + `numpy/lib`, etc.) | `~31,804,879` | — | `99`+ | **Required** | Required by `onnx_asr` and `onnxruntime` |
| `onnx_asr/preprocessors/` (`34` files) | `6,890,974` | — | `34` | **Partially Trimmable** | Bundles `.onnx` graphs for `kaldi` (`1,236,996` B), `whisper` (`1,636,551` B), `gigaam` (`1,252,404` B), `wespeaker` (`89,222` B), and resamplers alongside `nemo128`/`nemo80` (`2,559,528` B) |

*(Note: Store-mode `verifyBundledParakeetRuntimeDir` checks non-symlink containment and `cp313` ABI rather than `windows-cuda.lock.json` file-by-file inventory, so any Store-only build-time pruning of `resources/runtimes/parakeet` would be isolated from direct-mode `verifyRuntimeTree`.)*

---

#### D. `llama.cpp b13023` Windows CUDA `13.5` vs `12.4` Full File & Trimming Audit

Both official `ggml-org/llama.cpp` `b13023` archives (`53` files each) were downloaded, SHA-256 verified against `src/ai-addon-state.js`, and every file inspected:

- **`llama-b13023-bin-win-cuda-13.5-x64.zip`:** `234,970,348` B archive (SHA-256 `ecf64a108432d582b4a448455a3e26db29e05a31391337c9b7c094dfa00f48cf`), `293,111,581` B uncompressed (`53` files).
- **`llama-b13023-bin-win-cuda-12.4-x64.zip`:** `375,825,095` B archive (SHA-256 `78a501b5dd5603aaa9228e50e91d18124e1ddd4f66525d9f7743e22cba670296`), `877,344,029` B uncompressed (`53` files).

**Exact 27-File Store Trimming Set (Measured Across Both Archives):**

| # | File | CUDA 13.5 Uncomp (B) | CUDA 12.4 Uncomp (B) | Upstream ZIP Comp (B) | SHA-256 Match Across `13.5` & `12.4`? |
|---:|---|---:|---:|---:|---|
| 1 | `ggml-cuda.dll` | `225,788,928` | `810,021,376` | `208,554,933` (`13.5`) / `349,409,680` (`12.4`) | **No** (`c61f5056b62e...` vs `b7e1e3eb7b6f...`) |
| 2 | `llama-server-impl.dll` | `10,164,224` | `10,164,224` | `5,339,466` | **Yes** (`ab921d68a2a8...`) |
| 3 | `llama-common.dll` | `8,869,888` | `8,869,888` | `2,946,123` | **Yes** (`2962508fc866...`) |
| 4 | `llama.dll` | `4,301,824` | `4,301,824` | `1,622,425` | **Yes** (`fb9f369a1bcc...`) |
| 5 | `llama-cli-impl.dll` | `3,458,048` | `3,458,048` | `1,371,469` | **Yes** (`3054a500d3db...`) |
| 6 | `mtmd.dll` | `3,096,064` | `3,096,064` | `1,060,567` | **Yes** (`4c76d5e8d22f...`) |
| 7 | `ggml-cpu-sapphirerapids.dll` | `2,004,480` | `2,004,480` | `728,032` | **Yes** (`614b5b9cde77...`) |
| 8 | `ggml-cpu-cannonlake.dll` | `1,747,456` | `1,747,456` | `648,316` | **Yes** (`82f185836726...`) |
| 9 | `ggml-cpu-skylakex.dll` | `1,738,752` | `1,738,752` | `644,074` | **Yes** (`ed324b4d28c7...`) |
| 10 | `ggml-cpu-zen4.dll` | `1,734,656` | `1,734,656` | `645,372` | **Yes** (`f3c6418cbad2...`) |
| 11 | `ggml-cpu-cooperlake.dll` | `1,725,952` | `1,725,952` | `640,615` | **Yes** (`bcd423bd7ac3...`) |
| 12 | `ggml-cpu-icelake.dll` | `1,724,928` | `1,724,928` | `642,313` | **Yes** (`c54c63fdf2cc...`) |
| 13 | `ggml-cpu-cascadelake.dll` | `1,716,736` | `1,716,736` | `637,885` | **Yes** (`568642a6f897...`) |
| 14 | `ggml-cpu-haswell.dll` | `1,518,080` | `1,518,080` | `581,073` | **Yes** (`628c377f96f6...`) |
| 15 | `ggml-cpu-alderlake.dll` | `1,511,936` | `1,511,936` | `579,048` | **Yes** (`7ff0f622aec2...`) |
| 16 | `ggml-cpu-ivybridge.dll` | `1,383,936` | `1,383,936` | `506,426` | **Yes** (`cb1a287fd9d9...`) |
| 17 | `ggml-cpu-piledriver.dll` | `1,378,816` | `1,378,816` | `505,055` | **Yes** (`cdd9fc132df2...`) |
| 18 | `ggml-cpu-sandybridge.dll` | `1,355,264` | `1,355,264` | `500,447` | **Yes** (`ba9cbacb755e...`) |
| 19 | `ggml-cpu-sse42.dll` | `977,408` | `977,408` | `377,472` | **Yes** (`4892d919d1b6...`) |
| 20 | `ggml-cpu-x64.dll` | `970,240` | `970,240` | `369,562` | **Yes** (`213bcf70e7b5...`) |
| 21 | `ggml-base.dll` | `856,064` | `856,064` | `339,104` | **Yes** (`136cd43f8699...`) |
| 22 | `libomp.dll` | `856,064` | `856,064` | `385,498` | **Yes** (`1e4222f195d8...`) |
| 23 | `ggml-rpc.dll` | `249,344` | `249,344` | `98,032` | **Yes** (`f08788327613...`) |
| 24 | `ggml.dll` | `78,848` | `78,848` | `31,417` | **Yes** (`00683cb1893c...`) |
| 25 | `LICENSE-LLVM-OpenMP` | `19,741` | `19,741` | `5,962` | **Yes** (`fdad1758a9e1...`) |
| 26 | `llama-server.exe` | `10,240` | `10,240` | `3,807` | **Yes** (`fb6373f102b4...`) |
| 27 | `llama-cli.exe` | `9,728` | `9,728` | `3,793` | **Yes** (`521d61344338...`) |
| — | **26 shared non-CUDA files subtotal** | **`53,458,717`** | **`53,458,717`** | **`21,213,353`** | **`26/26` byte-identical** *(incl. `14` `ggml-cpu-*.dll` = `21,488,640` B)* |
| — | **Store 27-file total** | **`279,247,645`** | **`863,480,093`** | **`229,768,286` (`13.5`) / `370,623,033` (`12.4`)** | Exact match to `V0_5_QUALIFICATION.md` (`279,247,645` B for `13.5`) |

- **Pruned 26 files (`13,863,936` B uncompressed / `5,193,296` B upstream ZIP compressed in both archives, byte-identical across both):** `llama-connect.exe` (`11,804,160` B), `llama-bench-impl.dll` (`408,576` B), `llama-imatrix.exe` (`256,512` B), `llama-perplexity-impl.dll` (`198,656` B), `llama-quantize-impl.dll` (`166,912` B), `llama-completion-impl.dll` (`142,848` B), `ggml-rpc-server.exe` (`121,344` B), `llama.exe` (`105,984` B), `llama-mtmd-cli.exe` (`98,304` B), `llama-batched-bench-impl.dll` (`62,976` B), `llama-gguf-split.exe` (`61,952` B), `llama-tokenize.exe` (`60,416` B), `llama-mtmd-debug.exe` (`57,344` B), `llama-tts.exe` (`49,664` B), `llama-fit-params-impl.dll` (`48,640` B), `llama-results.exe` (`48,128` B), `llama-gemma3-cli.exe` / `llama-llava-cli.exe` / `llama-minicpmv-cli.exe` / `llama-qwen2vl-cli.exe` (`27,648` B each), and `6` thin `.exe` wrappers (`9,728–10,240` B each).

#### E. Windows & Store Promoted Safe Trims (`L-3`, Verified on Windows `2026-12-13`)

**Status: verified on Windows 11 x64 (`b83d04a`, `2026-12-13`, post-`H-3`/`H-14`/`43c689d`).** Direct NSIS, Store MSIX (`S1-A` CUDA 13.5, `--test-identity`), idempotent repeat `prepare-build` (`0` repeat removals, `resource-manifest.json` SHA-256 unchanged), `verify-windows-python-trim.js` (`--prepared` & unpacked), `verify-parakeet-base-runtime.js` (`59/59` files), `verify-speakrs-packaging.js --packaged`, `npm run verify:msix` (`--unpacked` & `--msix`), packaged Python import/`.pyc` staleness probe (`0` stale, `146/146` `.pyc` loaded), and Direct + Store Parakeet v3 runtime smokes all passed ([V0_5_QUALIFICATION.md](V0_5_QUALIFICATION.md#windows-x64-final-qualification--h-9-2026-12-13)).

**Measured Windows host post-`L-3`/`H-3`/`H-14` artifacts (`2026-12-13`, `b83d04a`):**
- **First-stage `L-3` Python trim (`67` paths, `120,422,475` B / `114.84 MiB`):** `39` `*.pdb` (`81,735,680` B), `16` site-packages `tests/` (`15,244,828` B), `6` stdlib GUI/dev trees (`10,673,253` B), `1` Tcl/Tk script library (`6,925,566` B), `3` Tk/Tcl DLLs/extensions (`3,485,744` B), `2` CPython headers/import libs (`2,357,404` B). Repeat `prepare-build` logged `0` repeat removals.
- **Direct unpacked (`dist/win-unpacked/`):** **`716,959,862` B** (`683.75 MiB`, `3,582` files; `resources/` `374,153,220` B: `python/` `162,308,729` B, `ffmpeg/` `101,897,728` B, `bin/` `90,487,711` B, `app.asar` `10,595,362` B, `runtimes/` `7,014,532` B / `59` files, `backend/` `1,251,600` B).
- **Direct NSIS (`dist/AvaNevis-Setup-0.4.1.exe`):** **`203,681,045` B** (`194.25 MiB`, SHA-256 `a518fb9b208cc57c316d981ea7ba356222354628c7db274337cc43a5c123100f`) — **`-68,507,898` B (`-25.17%`)** vs §1.3 A `272,188,943` B.
- **Store `parakeetTrim` (`301` paths, `20,332,461` B):** `79` test dirs (`17,093,590` B), `1` TensorRT DLL (`910,648` B), `221` headers/stubs/libs (`2,328,223` B).
- **Store unpacked (`dist/msix/win-unpacked/`):** **`1,287,003,050` B** (`5,300` files); **Store MSIX (`dist/msix/AvaNevis-Store-0.4.1-x64.msix`):** **`690,537,855` B** (`658.55 MiB`, `5,353` zip entries, SHA-256 `72b129215be0c7dbaab125adcd4fe3eb1babd88d7547068b5cbfc5495780318c`) — **`-200,733,681` B (`-22.52%`)** vs §1.3 A `891,271,536` B.

Earlier pre-Windows-run `fb75d55` audited estimates for reference:

Windows `prepare-resources` now applies `build/windows-python-trim.js` (on top of the case-insensitive rule engine `build/windows-trim-engine.js`) to `build/resources/python` on every prepare, after the pip install and for already prepared trees too, so a stale pre-trim tree is upgraded and a re-run removes nothing. This replaces the earlier fresh-stage-only `Lib/test`/`Lib/idlelib`/`Lib/turtledemo` prune. Matching ignores case and accepts `\` or `/`, as NTFS does. A Windows-only `windowsPythonTrim` resource-manifest input fingerprints the engine and policy, so a policy change re-stages Windows Python; the Linux manifest is unchanged (no Linux re-stage). `build/after-pack.js` fails any Windows NSIS or MSIX pack whose `resources/python` still has a pruned path or misses a required runtime file, `scripts/verify-windows-python-trim.js` checks `dist/win-unpacked` in CI, and `scripts/verify-msix-packaging.js` checks both `--unpacked` and `--msix`.

| Trim (NSIS + MSIX unless noted) | Audited size (B) | Notes |
|---|---:|---|
| `*.pdb` debug symbols, any depth (41 files) | `89,542,656` | `Lib/venv/scripts/nt/venv*launcher.pdb` (`7,905,280` B) is removed with `Lib/venv` and logged under that rule |
| `tcl/`, `DLLs/tcl86t.dll`, `DLLs/tk86t.dll`, `DLLs/_tkinter.pyd`, `Lib/tkinter`, `Lib/turtle.py` | `11,955,086` | Post-`idlelib` figure; Tcl 9 names (`tcl90.dll`, `tcl9tk90.dll`) are matched too |
| `Lib/venv` (non-PDB) | `524,730` | Includes `venvlauncher.exe` / `venvwlauncher.exe` |
| `include/`, `libs/`, `Lib/pydoc_data` | `2,937,089` | Every dependency installs with `--only-binary=:all:` |
| **Stdlib GUI/dev subtotal** | **`15,416,905`** | Matches §3 rank 9 |
| site-packages `tests/` (`numpy/**/tests`, `colorama/tests`, `fsspec/tests`, …) and `setuptools` + `setuptools-*.dist-info` + `_distutils_hack` + `distutils-precedence.pth` (+ `pkg_resources` if present) | not audited for Windows | Linux equivalents were `15,069,861` B and `5,918,979` B (§1.2 F) |
| **Store only:** Parakeet `tests/` at any depth (`numpy` `7,208,922` B, `sympy` + `mpmath` `10,151,934` B) | `17,360,856` | Applied to the staged copy in `scripts/build-msix.js`; the operator's `--parakeet-dir` is untouched |
| **Store only:** Parakeet `.h`/`.hpp`/`.pxd`/`.pyi`/`.lib`/`.a` | up to `2,939,605` | The audited figure also counts `.md`/`.rst`, which stay |
| **Store only:** `onnxruntime/capi/onnxruntime_providers_tensorrt.dll` | `849,976` | |
| **Store Parakeet subtotal** | **up to `21,150,437`** | §3 rank 8's `14.62` MB also counted `onnxruntime/{transformers,quantization,tools}` (kept, E1) |

**Proof notes.** No `backend/`, `src/` or Parakeet module imports `tkinter`, `idlelib`, `turtle`, `pydoc_data`, `venv`, `test`, `setuptools`, `pkg_resources` or `distutils`, and nothing in `src/` reads `tcl/`, `include/`, `libs/` or `.pdb` files. The pinned `win_amd64` wheels whose Python code differs from Linux (`onnxruntime 1.32.0`, `av`, `soxr`, `pyaudiowpatch`, `colorama`, `tokenizers`, `hf-xet`, `truststore`) were unpacked and grepped: the only `setuptools`/`pkg_resources`/`tkinter` imports are in unused `onnxruntime/transformers/models/*/benchmark_all.py`. `ctranslate2`'s Windows branch uses `importlib.resources`, not `pkg_resources`. Parakeet's private Windows launcher needs only `DLLs/_ctypes.pyd` (kept and now a required path). `parakeet_onnx.py` builds every ONNX Runtime session with exactly one provider (`CUDAExecutionProvider` or `CPUExecutionProvider`), asserts it and disables fallback, so the TensorRT provider DLL is never requested; the `onnxruntime` Python layer references TensorRT only when that provider is passed in.

**Kept, with reasons:** `__pycache__` bytecode (pruning it slowed every Linux spawn, L-2 review; no Windows recompile is added, and Windows staleness is unmeasured), `Lib/unittest`, `Lib/pydoc.py`, `Lib/curses` (stdlib modules other stdlib code can import), `DLLs/_test*.pyd` / `xxlimited*.pyd` (not audited for L-3), `Scripts/` launchers (no audit evidence), `numpy/testing` (public API), Decision **E1** candidates (`sympy`, `mpmath`, `coloredlogs`, `humanfriendly`, `pyreadline3`, `ggml-cpu-*.dll`, `av.libs`), `onnxruntime/{transformers,quantization,tools}`, `onnx_asr` preprocessors, and package docs.

**Store `app.asar` `build/parakeet/*.lock.json` (`2,724,291` B) kept.** Store mode reads them: `src/main/transcription-engine-resolver.js` and `src/main/parakeet-setup.js` call `catalog.getAdapterSpec()` → `loadLock()` (`src/main/transcription-engine-catalog.js`) for every Parakeet resolve, with no distribution-mode branch, to get the model revision and repository, `runtimeLockId` and execution precision. On `win32` only `windows-cuda.lock.json` and `windows-cpu.lock.json` are loaded, so dropping the three non-Windows locks (`2,060,973` B on today's files) from the Store asar alone would be provable, but it needs a Store-only `files` override and was not done in `L-3`.

---

### 1.4 macOS Apple Silicon (`.app` & `.dmg`) Breakdown (`dist/mac-arm64/AvaNevis.app`)

Measured directly on Apple Silicon macOS (`arm64`, ad-hoc signed with `identity: "-"` and `notarize: false`, `package.json` `compression: "store"`):

- **Baseline comparison vs `v0.3.2` (`946 MB` `.dmg`):**
  - `dist/AvaNevis-Setup-0.4.1.dmg`: **`946,805,263` bytes** (`902.94 MiB` / `946.81 MB`, SHA-256 `9972a7caa01d8343600a6a47f30a1d40e01c0a6643e682e3b09173e4808e3ae5`) — essentially flat (`+0.81 MB` decimal vs the `946 MB` `v0.3.2` baseline) because `v0.3.2` already kept Pyannote out of the macOS DMG (it was an on-demand add-on) while `package.json` uses `compression: "store"` and Electron `46.0.0-beta.1` + `mlx`/`llvmlite`/`scipy`/`numba` dominate the bundle.
  - `dist/AvaNevis-Setup-0.4.1.zip`: **`919,313,319` bytes** (`876.73 MiB` / `919.31 MB`, SHA-256 `b3e04b94c963362c03dddd44b9e8bb697f8a9f9199383947a21c9a96b10f8471`).
  - `dist/mac-arm64/AvaNevis.app`: **`915,963,825` bytes** logical (`873.53 MiB` / `915.96 MB` across `9,426` regular files, `23` symlinks, `1,033` dirs; `du -sh` reports `929M` on APFS and `894M` on HFS+ inside the mounted DMG).
  - Confirmed **zero `pyannote`**, **zero `pip`**, **zero `ensurepip`**, and **zero `torch`** in `Contents/Resources/python/`.

| `AvaNevis.app` Subtree | Exact Bytes | Share of `.app` | Count / Key Contents |
|---|---:|---:|---|
| `Contents/Resources/python/` | `588,149,085` | `64.21%` | `9,234` files, `9` symlinks — CPython `3.13.18` + `site-packages` (`mlx` `183,773,950` B, `llvmlite` `130,571,470` B, `scipy` `98,266,589` B, `numpy` `32,707,093` B, `numba` `27,716,933` B, `hf_xet` `7,705,623` B, `huggingface_hub` `6,800,746` B, `tiktoken` `3,006,101` B, `objc` `2,871,809` B, `Quartz` `2,245,421` B, `AppKit` `2,171,287` B, `_sounddevice_data` `2,094,208` B, `mlx_whisper` `1,936,370` B) |
| `Contents/Frameworks/` | `268,287,064` | `29.29%` | `72` files, `14` symlinks — Electron `46.0.0-beta.1` Framework, Helper apps, Squirrel/ReactiveObjC/Mantle |
| `Contents/Resources/ffmpeg/` | `34,650,512` | `3.78%` | `1` file — `ffmpeg` `n8.1.2` `arm64` (SHA-256 `d5b36a35d77e228392f93f6f4945ce0dcd996eb632567d4450835bf56485676b`) |
| `Contents/Resources/app.asar` | `10,295,326` | `1.12%` | `1` archive — App JS/HTML/CSS, `node_modules`, `build/parakeet/*.lock.json`, `legal/` |
| `Contents/Resources/LICENSES.chromium.html` | `5,828,899` | `0.64%` | `1` file |
| `Contents/_CodeSignature/` | `3,303,922` | `0.36%` | `1` file (`CodeResources`) |
| `Contents/Resources/bin/` | `2,042,657` | `0.22%` | `4` files — `speakrs-cli` (`1,391,648` B, CoreML `arm64`, SHA-256 `71da632680c0fe7037c14c504067f6ce6231875dd504f298ec42917eab01f3e4`), `speakrs-two-speaker-16k.wav` (`455,230` B), `audiocapture-helper` (`195,424` B, SHA-256 `e1263640b47855a864d581df79962c3b1788cbcb51cca3014ec9fc2aa62a1067`), `speakrs-integrity.json` (`355` B) |
| `Contents/Resources/icon.icns` + icons/legal/backend/plist/MacOS | `3,406,360` | `0.37%` | `icon.icns` (`1,623,030` B), `backend/` (`1,271,425` B, `85` files), `icon.ico` (`361,102` B), `legal/` (`71,784` B, `13` files), `MacOS/AvaNevis` (`54,928` B), tray icons & metadata |

#### H-9 macOS bundle after H-3 and H-14 (2026-12-11)

The ad-hoc arm64 build on `release/0.5.0` at `9070fdc` used AvaNevis `0.4.1` and Electron `46.0.0-beta.3`. The unpacked app and the app in the read-only DMG had identical regular-file byte totals and entry counts. App totals sum logical sizes of regular files, excluding symlinks, directories and filesystem overhead.

| Artifact | H-9 bytes | Change from the December 9 build above | Count or SHA-256 |
|---|---:|---:|---|
| `dist/mac-arm64/AvaNevis.app` | `958,072,530` | `+42,108,705` | `11,186` regular files, `23` symlinks, `1,285` subdirectories |
| `dist/AvaNevis-Setup-0.4.1.dmg` | `993,323,535` | `+46,518,272` | `db870d52eaaecf00945b8ef470ff5c137ed19290cbbfdf99161fe2dd8570f25b` |

| App subtree | Regular-file bytes | Regular files |
|---|---:|---:|
| `Contents/Resources/runtimes/parakeet-base/` | `493,441,437` | `6,717` |
| `Contents/Frameworks/` | `268,552,946` | `72` |
| `Contents/Resources/python/` | `135,179,185` | `4,281` |
| `Contents/Resources/ffmpeg/` | `34,650,512` | `1` |
| `Contents/Resources/app.asar` | `10,242,648` | `1` |
| `Contents/Resources/bin/` | `2,042,657` | `4` |
| `Contents/Resources/backend/` | `1,185,746` | `81` |

**Python bytecode.** In each payload, the bundled CPython `3.13.18` tree shipped `1,225` timestamp-based `.pyc` files totaling `28,694,733` bytes. Comparing each header against its source found `1,201` stale entries due to mtime mismatches and `24` matching entries. Every source existed and every source size matched. The bundled Parakeet base runtime and backend each contained zero `.pyc` files.

Using each payload's interpreter with `AVANEVIS_PACKAGED=1`, `PYTHONNOUSERSITE=1`, `PYTHONDONTWRITEBYTECODE=1`, and `PYTHONPATH` pointing at its bundled backend, `python3 -B -s -v -c 'import sqlite3, json, ssl, ctypes, numpy, huggingface_hub, soxr, sounddevice, transcription.captions'` exited `0`. Each probe logged `161` stale-bytecode messages, `1` code object loaded from `.pyc`, and `165` code objects loaded from `.py`. See [macOS H-9 qualification](V0_5_QUALIFICATION.md#macos-apple-silicon-local-qualification--h-9-2026-12-11) for the packaging gates.

#### Post-`0d236d1` macOS bundle (`H-15` unchecked-hash bytecode + `parakeet-mlx 0.8.1` + `M-1` Repair fixes, 2026-12-12)

Measured on Apple Silicon macOS (`arm64`, ad-hoc signed with `identity: "-"` and `notarize: false`, Electron `46.0.0-beta.3`, CPython `3.13.18`) from `npm run build:mac` (`108 s`, `exit=0`; `verify:mac:packaged`, `verify:mac:installer`, and `verify-speakrs-packaging.js --packaged` all `exit=0`). App totals sum logical sizes of regular files, excluding symlinks, directories, and filesystem overhead.

| Artifact | `M-1` Final Bytes | Human Size | Delta vs `H-9` (`9070fdc`, Dec 11) | Count or SHA-256 |
|---|---:|---|---:|---|
| `dist/mac-arm64/AvaNevis.app` | `966,097,330` | `921.34 MiB` (`966.10 MB`) | `+8,024,800` (`+0.84%`) | `11,646` regular files, `23` symlinks, `1,308` dirs *(pre-fix `0d236d1`: `966,084,541` B)* |
| `dist/AvaNevis-Setup-0.4.1.dmg` | `1,002,469,785` | `956.03 MiB` (`1,002.47 MB`) | `+9,146,250` (`+0.92%`) | `27a62eb6eef7eb1a6d88bd10866f9a0e494d8df04429641eab0af281cfeeb2e6` *(pre-fix `0d236d1`: `1,002,453,401` B)* |
| `dist/AvaNevis-Setup-0.4.1.zip` | `971,232,966` | `926.24 MiB` (`971.23 MB`) | — | `653e0c8464ee7800d0ec357ec6880490e4fa0d25e71ee55d4e66548aa86b9f86` |
| `dist/latest-mac.yml` | `501` | `501 B` | — | `c3c57da07de4af203ecdf673909e398bfa9c1d0da56c3cb63368281294c5acab` |

| App subtree (`M-1` final) | Regular-file bytes | Regular files | Notes |
|---|---:|---:|---|
| `Contents/Resources/runtimes/parakeet-base/` | `493,441,432` | `6,717` | `parakeet-mlx-metal-v1` (`parakeet-mlx 0.8.1`, lock `f80912e2...`, `6,493` full-hashed + `224` signed Mach-O) |
| `Contents/Frameworks/` | `268,552,946` | `72` | Electron `46.0.0-beta.3` Framework, Helpers, Squirrel |
| `Contents/Resources/python/` | `142,895,008` | `4,740` | `+7,715,823` B vs `9070fdc` from `H-15` full `1,684` unchecked-hash `.pyc` coverage (`0` stale) |
| `Contents/Resources/ffmpeg/` | `34,650,512` | `1` | Static `ffmpeg n8.1.2` `arm64` |
| `Contents/Resources/app.asar` | `10,358,889` | `1` | `+116,241` B vs `9070fdc` (`781e9ac`–`0d236d1` + `M-1` fixes & remediation) |
| `Contents/_CodeSignature/` | `4,971,556` | `1` | `CodeResources` (larger with `1,684` `.pyc` entries) |
| `Contents/Resources/bin/` | `2,042,657` | `4` | `speakrs-cli`, `speakrs-two-speaker-16k.wav`, `audiocapture-helper`, `speakrs-integrity.json` |
| `Contents/Resources/backend/` | `1,219,249` | `82` | Python backend (`0` `.pyc` files) |

---

## 2. Decision S1 Byte-Cost Matrix (`llama.cpp` CUDA-Major MSIX Bundling)

All compression numbers below were measured directly on the actual extracted `b13023` binaries using `zlib` deflate level 6 (`wbits=-15`, matching standard ZIP / MSIX `makeappx` compression) plus exact ZIP header framing (`30 + nameLen` local + `46 + nameLen` central dir + `22` EOCD):

| Option | Layout | Files | Uncompressed (B / MiB / MB) | Raw Deflate L6 (B / MiB) | ZIP L6 w/ Headers (B / MiB) | Upstream ZIP Comp Sum (B) | Est. MSIX Total Delta vs `S1-A` (`891.27 MB` baseline) |
|---|---|---:|---:|---:|---:|---:|---:|
| **S1-A** | Single-major CUDA `13.5` | `27` | `279,247,645` (`266.31 MiB` / `279.25 MB`) | `229,901,134` (`219.25 MiB`) | `229,904,160` (`219.25 MiB`) | `229,768,286` | `0 B` (**`891.27 MB` measured MSIX**) |
| **S1-B** | Single-major CUDA `12.4` | `27` | `863,480,093` (`823.48 MiB` / `863.48 MB`) | `378,892,154` (`361.34 MiB`) | `378,895,180` (`361.34 MiB`) | `370,623,033` | **`+148.99 MB` (`+142.09 MiB`)** -> `~1.04 GB` MSIX (`+584.23 MB` unpacked) |
| **S1-C(i)** | Dual separate dirs (`cuda12/` + `cuda13/`) | `54` | `1,142,727,738` (`1,089.79 MiB` / `1,142.73 MB`) | `608,793,288` (`580.59 MiB`) | `608,800,074` (`580.60 MiB`) | `600,391,319` | **`+378.90 MB` (`+361.34 MiB`)** -> `~1.27 GB` MSIX (`+863.48 MB` unpacked) |
| **S1-C(ii)** | Shared `26` non-CUDA DLLs + dual `ggml-cuda.dll` | `28` | `1,089,269,021` (`1,038.81 MiB` / `1,089.27 MB`) | `587,618,740` (`560.40 MiB`) | `587,621,896` (`560.40 MiB`) | `579,177,966` | **`+357.72 MB` (`+341.15 MiB`)** -> `~1.25 GB` MSIX (`+810.02 MB` unpacked) |

*(Note: `ggml-cuda.dll` for CUDA 12.4 is `810,021,376` B uncompressed but compresses by `55.84%` to `357,717,606` B at deflate L6, whereas CUDA 13.5 `ggml-cuda.dll` is `225,788,928` B uncompressed and compresses by `7.56%` to `208,726,586` B at deflate L6.)*

### Operational Trade-Offs for Maintainer Decision `S1`

1. **Package Size Headroom:** Microsoft Store MSIX allows up to `25 GB`. Even the largest dual option (**S1-C(i)** at `~1.27 GB` MSIX) sits at ~5% of the package ceiling, and **S1-C(ii)** saves only `21.18 MB` compressed (`53.46 MB` uncompressed) compared to **S1-C(i)** because the `26` shared files (`53,458,717` B uncompressed) deflate to just `21,174,548` B (`raw_deflate_L6`).
2. **CUDA Toolkit Compatibility & First-Time User Friction:**
   - **S1-A (CUDA 13.5 only):** Matches users installing the current NVIDIA CUDA 13.5 Toolkit for `llama.cpp` + driver-only Speakrs, but fails closed (`MISSING_CUDA_TOOLKIT`) on machines with CUDA 12.x Toolkit installed (including users who already installed CUDA 12.x + cuDNN 9 to satisfy Store Whisper GPU and Store Parakeet GPU!).
   - **S1-B (CUDA 12.4 only):** Unifies all three Store GPU features (`llama.cpp`, Whisper CUDA via `ctranslate2`, Parakeet GPU via `onnxruntime-gpu`) around a single **CUDA 12 Toolkit** install, at a `+148.99 MB` MSIX download cost (`+584.23 MB` disk unpacked) — at the expense of users who already installed CUDA 13.x Toolkit.
   - **S1-C(i) vs S1-C(ii) (Dual CUDA 12.4 + 13.5):** Eliminates the Toolkit-major mismatch across both CUDA 12 and CUDA 13 user bases (`~1.25–1.27 GB` MSIX total). **S1-C(i)** keeps `resolveLlamaServerBinary` and `scripts/build-msix.js` clean (two independent subdirectories `cuda12/` and `cuda13/` with zero cross-directory DLL search complexity, and safe even if a future `llama.cpp` release changes any of the 26 core DLLs between CUDA 12 and 13 builds). **S1-C(ii)** saves `21.18 MB` compressed today because all 26 non-CUDA files have identical SHA-256s in `b13023`, but requires explicit `SetDllDirectory` / `PATH` ordering so `ggml.dll` loads the intended `cuda12\ggml-cuda.dll` or `cuda13\ggml-cuda.dll` and breaks the current `verifyStagedLlamaCppRuntimeDir` / `system-cuda-worker.js` single-dir assumption.

---

## 3. Ranked Optimization Candidate Table

Policy classification distinguishes **Store Policy 10.2.2 / Apple Guideline 2.5.2**:
- **ILLEGAL in Store builds:** Runtime downloads of executable code, DLLs, `.pyd`/`.so` extensions, or Python packages after install.
- **LEGAL:** Build-time pruning of unused debug symbols, test suites, headers, unused tools/libraries, or Flatpak runtime-extension deduplication.
- **Direct-only on-demand download:** Retaining large optional runtimes as explicit user-triggered downloads in `direct` builds (`NSIS`, `DMG`, `AppImage`/`pacman`/`deb`).

| Rank | Component | Target Channel(s) | Current Size (Bytes / MB) | Potential Saving (Bytes / MB) | Policy 10.2.2 / Guideline 2.5.2 Legality | Risk Level | `v0.5.0` Disposition |
|---:|---|---|---:|---:|---|---|---|
| **1** | Unstripped Linux CPython ELF (`libpython3.13.so.1.0` `147,144,400` B + `bin/python3.13` `81,307,760` B, `with debug_info, not stripped`) | Linux Direct & Flatpak | `228,452,160` B (`228.45 MB`) | `120,583,160` B on the `20261208` tree (§1.2 F) | **LEGAL** (build-time symbol stripping) | **Low** | **Implemented in `v0.5.0` (`L-2`, §1.2 F)** |
| **2** | Windows standalone Python `.pdb` debug symbols (`41` files across `pythonWin`, incl. `libcrypto-3-x64.pdb` `22.70 MB`, `python313.pdb` `19.30 MB`, `venv*launcher.pdb` `7.91 MB`) | Windows Direct NSIS & Store MSIX | `89,542,656` B (`89.54 MB` uncomp) | `89,542,656` B (`89.54 MB` uncomp) | **LEGAL** (build-time dead debug-file pruning) | **Low** | **Implemented in `v0.5.0` (`L-3`, unverified on Windows; §1.3 E)** |
| **3** | Linux `av.libs/` bundled PyAV video/X11 codecs (`libx265` `20.69 MB`, `libxcb*` `25.20 MB`, `libSvtAv1Enc` `7.56 MB`, `libavcodec`/`filter`/`format` `27.55 MB`) | Linux Direct & Flatpak | `105,379,294` B (`105.38 MB`) | `105,379,294` B (`137,802,327` B incl. `av/`) | **LEGAL** (removed when Whisper left the closure) | **Low** | **Removed in `v0.5.0` (`H-3`, §1.2 H)** |
| **4** | Linux `resources/ffmpeg/ffmpeg` (`48,299,480` B) replaced by `org.freedesktop.Platform.ffmpeg-full` | Linux Flathub (`Flatpak`) only | `48,299,480` B (`48.30 MB`) | `48,299,480` B (`48.30 MB`) | **LEGAL** (standard Flathub shared runtime extension) | **Low** | **Scheduled in `v0.5.0` Wave 3 Phase 5B** |
| **5** | Linux `resources/python/__pycache__/` (`2,532` `.pyc` files) & Windows `Lib/__pycache__/` (`81` files; plus `site-packages` `.pyc` if generated) | Linux Direct/Flatpak & Windows NSIS/MSIX | `43,933,778` B Linux + `2,612,498` B Win base (`46,546,276` B) | `46,546,276` B (`46.55 MB` uncomp) | **LEGAL** (build-time bytecode pruning; `PYTHONDONTWRITEBYTECODE=1` already used) | **Low** (minor cold-start trade-off on Linux) | **Rejected: Linux after measurement (`L-2` review: +35 ms per light call, +240 ms per model spawn; bytecode kept, §1.2 F); Windows keeps bytecode too (`L-3`, §1.3 E)** |
| **6** | Parakeet Store dead Python dependencies (`sympy` `26.84 MB`, `mpmath` `1.95 MB`, `coloredlogs` `0.15 MB`, `humanfriendly` `0.30 MB`, `pyreadline3` `0.30 MB`) | Windows Store MSIX (and Direct CUDA locks) | `29,540,587` B Win / `29,241,761` B Linux (`19,388,653` B Win MSIX after `L-3` test trim) | `~19.39 MB` uncomp (`~5.1 MB` deflate L6 in MSIX) | **LEGAL** (build-time unused-package pruning; **ILLEGAL** to download at runtime) | **Medium** (upstream `onnxruntime-gpu` `Requires-Dist` closure) | **Audited in `H-13` (§4.3): Keep in Direct CUDA locks; Defer Store-only pruning to `v0.6.0`** |
| **7** | `llama.cpp` `ggml-cpu-*.dll` / `libggml-cpu-*.so` ISA variants (`14` files, keeping `x64` + `sse42` or `haswell`) | Windows Store MSIX & Direct (`win32`/`linux`) | `21,488,640` B Win (`7,990,522` B deflate L6) / `21,173,368` B Linux | Up to `~19.54 MB` uncomp (`~7.2 MB` deflate L6 in MSIX) | **LEGAL** (build-time backend pruning) | **Medium** (degrades host-side AVX2/AVX-512 throughput) | **Audited in `H-13` (§4.3): Keep all `14` ISA variants (zero-speed-regression rule)** |
| **8** | Parakeet Store test suites, C/type headers, & non-inference `onnxruntime` modules (`numpy/tests` `7.21 MB`, `numpy` headers/stubs `2.94 MB`, `onnxruntime/{transformers,quantization,tools}` `3.62 MB`, `onnxruntime_providers_tensorrt.dll` `0.85 MB`, plus `sympy`/`mpmath` tests `10.15 MB` if not dropped in #6) | Windows Store MSIX | `14,620,281` B *(excl. sympy/mpmath tests)* / `24,772,215` B *(incl.)* | `14.62–24.77 MB` uncomp | **LEGAL** (build-time dead-code/test pruning) | **Low** (`tests/`, `quantization/`, `tools/`, `tensorrt` DLL) to **Medium** (`transformers/machine_info`) | **Test suites, headers/stubs/link libs and TensorRT DLL implemented (`L-3`, Store staging only, unverified on Windows; §1.3 E); `onnxruntime/{transformers,quantization,tools}` kept (E1)** |
| **9** | Windows & Linux `python` Tcl/Tk/IDLE/turtle/headers/libs/venv (`tcl/tk/tkinter/turtle` `11.96 MB` post-`idlelib` Win + `9.01 MB` + `1.16 MB` `idlelib` Linux; `include/` `1.79 MB` Win + `1.83 MB` Linux; `libs/` `0.56 MB` Win; `pydoc_data` `0.58 MB` Win + `0.58 MB` Linux; non-PDB `venv` `0.52 MB` Win; `share/` terminfo `2.23 MB` Linux) | Windows & Linux | `15,416,905` B Win + `14,802,117` B Linux | `~15.42 MB` Win / `~14.80 MB` Linux uncomp | **LEGAL** (build-time stdlib/UI-toolkit pruning) | **Low** (verify no `pydoc`/`venv`/`tkinter` imports in `backend/`) | **Linux implemented (`L-2`, `17,471,655` B, §1.2 F); Windows implemented (`L-3`, `15,416,905` B audited, unverified on Windows; §1.3 E)** |
| **10** | Linux `site-packages` `tests/` (`15,337,852` B), `setuptools` (`5,900,908` B), and `app.asar` `build/parakeet/*.lock.json` (`2,724,291` B in Store builds) | Linux & Store builds | `23,963,051` B (`23.96 MB`) | `21.24 MB` Linux + `2.72 MB` Store `app.asar` | **LEGAL** (build-time pruning; direct builds still need `*.lock.json`) | **Low** | **Linux `tests/` + `setuptools` implemented (`L-2`, `20,988,840` B, §1.2 F); Windows `tests/` + `setuptools` implemented (`L-3`, unverified); Store `*.lock.json` kept — Store runtime reads them (§1.3 E)** |
| **11** | Parakeet `onnxruntime_providers_cuda.dll` (`366,219,320` B uncomp / `230,701,447` B deflate) & trimmed `llama.cpp` (`279.25–863.48 MB` uncomp) | Direct vs Store MSIX / MAS / Flatpak | `645.47–1,229.70 MB` uncomp | `0 B` in Store; already `0 B` bundled in Direct | **ILLEGAL** to download at runtime in Store MSIX / MAS / Flatpak (Policy 10.2.2 / Guideline 2.5.2); **Direct-only on-demand download** | **N/A** (policy boundary) | **Keep bundled in Store; keep on-demand in Direct (`v0.5.0`)** |

---

## 4. Reuse-First Dependency Audit (`H-13`, 2026-12-11)

> **Rule (Plan Section 11):** Inventory every runtime, package, and tool AvaNevis ships or downloads across all platforms (`win32/x64`, `linux/x64`, `darwin/arm64`) and channels (`direct`, `store`). Consolidate only where it is provably safe, costs no speed, memory, or accuracy, and preserves every lock, verifier, and single-CUDA-source-per-process invariant.

### 4.1 Complete Per-Platform & Per-Channel Inventory

| Category | Component | Platforms & Channels | Bundled vs On-Demand | Measured Size (Before `H-13`) | Overlap / Reuse Status | `H-13` Verdict & Delta |
|---|---|---|---|---:|---|---|
| **Bundled Python** | Standalone CPython `3.13.18+20261208` + `requirements-*-build.txt` (`24` Win / `26` Linux / `34` macOS exact pins) | All 3 OSes (`direct` + `store`) | Bundled (`resources/python/`) | Linux `264,039,508` B (`3,844` files); Win/macOS pending `H-9` post-`H-3`/`L-3` re-measure | Shared across all backend subprocesses, Silero VAD, and Parakeet CPU `int8` (`--bundled-site-packages`). `pip`, `setuptools`, `tests/`, Tcl/Tk, headers, and Whisper/Pyannote packages already removed (`L-2`/`L-3`/`H-3`). | **Keep (`0 B` delta)** — closure verified (`check-build-requirements-closure.py linux` ok); cross-OS pin parity enforced by `cross-platform-version-parity.test.js`. |
| **Parakeet Base Runtime** | `runtimes/parakeet-base/<adapter>/<digest>` (`linux-cpu`, `windows-cpu`, `macos-metal`) | `direct` only (`MSIX` omits via `extraResources` override) | Bundled (`resources/runtimes/parakeet-base/`) | Linux/Win CPU: `7,014,532` B (`1` wheel, `59` files); macOS MLX: `491,209,045` B (`53` wheels, `6,717` files, `224` `.so`/`.dylib` + `1` `mlx.metallib`) | Win/Linux CPU **already deduplicated** (`onnx-asr==0.12.0` only; reuses bundled `onnxruntime==1.32.0`, `numpy==2.5.5`, `protobuf`, `flatbuffers`, `packaging`). macOS MLX overlaps `18` exact-match wheels (`38.73 MB`, §4.2). | **Keep isolated for `v0.5.0` / Defer macOS dedup to `v0.5.1` (§4.2, `0 B` delta)** — preserves decoupled closure & contracts; cannot runtime-verify on Linux host. |
| **ONNX Runtime** | CPU `onnxruntime==1.32.0` vs GPU `onnxruntime-gpu==1.32.0` (CUDA 13) | Win/Linux (`direct` + `store`); absent on macOS (MLX) | CPU bundled in `resources/python/`; GPU on-demand in `direct`, non-NVIDIA copy bundled in `store` MSIX | CPU: `79,890,746` B (Linux); GPU wheel extracted: `358,456,900` B (Linux) / `237,408,558` B (Win) | CPU ORT is shared by Silero VAD and Parakeet CPU `int8`. GPU ORT cannot replace bundled CPU ORT (adds CUDA 13 + cuDNN 9 linkage and breaks zero-NVIDIA direct installers). Speakrs `0.8.1` uses **zero** ORT (`H-7`). | **Keep (`0 B` delta)** — zero redundant ORT copies remain. |
| **CUDA / cuDNN Sets** | Parakeet CUDA 13.5 + cuDNN `9.28.1.4` wheels vs `llama.cpp` CUDA 13.5 `cudart` archives vs Speakrs driver-only | Win/Linux (`direct` on-demand; `store` uses system CUDA 13 + cuDNN 9) | On-demand in `direct` (`0 B` in direct installers); `0 B` NVIDIA in `store` | Parakeet CUDA: `1,589,187,401` B dl / `2,621,318,689` B ex (Linux), `1,351,659,673` B dl / `2,053,514,478` B ex (Win); `llama.cpp` CUDA 13.5: `677,951,134` B dl / `914,616,342` B ex (Linux), `661,284,547` B dl / `847,978,093` B ex (Win); Speakrs: `0 B` | Speakrs is driver-only (`libcuda.so.1`/`nvcuda.dll`, `H-7`). Parakeet CUDA 13 and `llama.cpp` CUDA 13.5 stay separate so each optional add-on owns an immutable, single-source directory (`/proc/<pid>/maps` + exact-lock checks) with independent install/repair/remove lifecycles (Decision `C1`). Legacy Linux managed CUDA 12 tree is read-only for pre-`H-6` Summaries until Repair and auto-cleaned after (`H-7`). | **Keep separate (`0 B` delta)** — preserves single-CUDA-source-per-process and independent add-on lifecycles. |
| **`llama.cpp` Builds** | Unified stock `llama.cpp b13023` (`CUDA 13.5` Win/Linux; `Metal` macOS) + legacy CUDA 12 continuity | All 3 OSes (`direct` on-demand; `store` MSIX bundled trimmed `27` files) | On-demand in `direct`; bundled in `store` (`resources/runtimes/llama-cpp/`) | Linux CUDA 13.5: `914,616,342` B (`55` files); Win CUDA 13.5: `847,978,093` B (`direct`) / `279,247,645` B (`store` 27-file set); macOS Metal: `17,087,465` B dl / `44,147,094` B ex | One shared `ai-addons/runtimes/llama-cpp/<runtime-id>` serves every catalog summary/chat GGUF model. `14` `ggml-cpu-*.{dll,so}` ISA backends audited in §4.3. Legacy CUDA 12 entries are never downloaded for new installs. | **Keep (`0 B` delta)** — already shared across all models; `14` CPU ISA backends kept for host SIMD speed (§4.3). |
| **Speakrs & Model Pack** | `speakrs-cli[.exe]` (`0.8.1`) + `speakrs-two-speaker-16k.wav` + `avencera/speakrs-models` (`67f963b`) | All 3 OSes (`direct` + `store`) | CLI + fixture bundled (`resources/bin/`); model weights explicit on-demand | CLI: `89,758,568` B Linux / `90,031,616` B Win / `1,391,648` B macOS; fixture: `455,230` B; weights: `32,692,756` B (`9` files, CUDA) / `272,600,614` B (`67` files, CoreML) | Single speaker-ID engine across all OSes; zero ORT or CUDA toolkit downloads. | **Keep (`0 B` delta)** — optimal single-binary + weights layout. |
| **FFmpeg** | Static `ffmpeg 8.1.2` (`ffplay`/`ffprobe` already discarded on Windows) | All 3 OSes (`direct` + `store`) | Bundled (`resources/ffmpeg/`) | Linux: `48,299,480` B; Win: `101,897,728` B; macOS: `34,650,512` B | Reused across recording finalization, audio import conversion, and Parakeet audio decode (`--ffmpeg`). | **Keep in Direct/MSIX (`0 B` delta)**; **Consolidate in Flatpak** via `org.freedesktop.Platform.ffmpeg-full` (`−48.30 MB`, Wave 3 Phase 5B). |
| **Download, Hashing & Setup Helpers** | `src/ai-addon/download-helpers.js`, `src/ai-addon-archive-helpers.js`, `src/ai-addon-*-worker.js`, `build/prepare-resources.js`, `build/download-manifest.js` | All 3 OSes (`app.asar` + build scripts) | Runtime helpers in `app.asar` (`10,237,600` B total); build helpers repo-only | `app.asar` `src/` is `~2.6 MB` raw | All 3 runtime add-ons (Summaries & Chat, Speakrs, Parakeet) already share one `downloadFile` (HTTPS + `DOWNLOAD_REDIRECT_HOSTS` allowlist + streaming SHA-256 + `Range` resume + ETA + cancel) and one traversal-guarded archive helper (`validateZipEntries`, reused by `build/parakeet-base-runtime.js`). Build-time downloads share `prepare-resources.js` `downloadFile` + `download-manifest.js` `verifyFileChecksum`. Standalone CLI verifiers keep small 10–25 LOC local SHA-256 helpers to avoid importing Electron main modules. | **Keep (`0 B` delta)** — runtime download/archive/hashing paths are already consolidated. |
| **Build Tools & Native Manifests** | `package.json`, `build/download-manifest.js`, `native/speakrs-cli/Cargo.toml`, `native/speakrs-cpu-smoke/Cargo.toml`, `swift/AudioCaptureHelper/Package.swift` | Repo / CI | Build-time only (`swift` helper `195,424` B bundled on macOS) | `app.asar` `node_modules/` `~4.46 MB` raw; `build/parakeet/*.lock.json` `~2.72 MB` raw | Unified CPython `3.13.18+20261208`, FFmpeg `8.1.2`, Rust `1.100.1`, Speakrs `0.8.1`, Electron `46.0.0-beta.2` (`H-9` final pin gate), `electron-builder 26.18.0`. Zero vendored Rust crates. `pip 26.3` wheel is build-time only and pruned from all installers. | **Keep (`0 B` delta)** — version parity enforced by `cross-platform-version-parity.test.js`. |

---

### 4.2 Priority Target 1 — `build/parakeet/macos-metal.lock.json` vs `Contents/Resources/python/`

Measured directly from `build/parakeet/macos-metal.lock.json` (`lockDigest` `ae7009b2dd19...` at audit time; refreshed in `7d9c695` to `f80912e27d21...` for pure-Python `parakeet-mlx 0.8.1`, `+1` B wheel / `6,717` files and `224` Mach-O unchanged; `53` wheels, `138,265,075` B `.whl`, `491,209,045` B extracted across `6,717` files, `224` `.so`/`.dylib` Mach-O files + `1` `mlx/lib/mlx.metallib` `153,125,744` B) against `requirements-macos-build.txt` (`34` exact pins):

| Overlap Bucket | Wheels | `.whl` Compressed (B) | Extracted (B) | Share of `macos-metal` | Files | `.so`/`.dylib` Mach-O |
|---|---:|---:|---:|---:|---:|---:|
| **Exact-version overlap** (`requirements-macos-build.txt`) | `18` | `11,946,365` | `38,725,280` | `7.88%` | `1,531` | `23` |
| **Version-mismatched overlap** (`httpx2`, `httpcore2`: `2.17.0` vs `2.18.1`) | `2` | `186,359` | `730,039` | `0.15%` | `74` | `0` |
| **Lock-only (`parakeet-mlx` closure)** | `33` | `126,132,351` | `451,753,726` | `91.97%` | `5,112` | `201` *(+ `1` `mlx.metallib`)* |
| **Total `macos-metal.lock.json`** | **`53`** | **`138,265,075`** | **`491,209,045`** | **`100.00%`** | **`6,717`** | **`224`** *(+ `1` `mlx.metallib`)* |

**Exact 18 overlapping wheels (identical version in `macos-metal.lock.json` and `requirements-macos-build.txt`):**

| Wheel | Version | `.whl` (B) | Extracted (B) | Files | Mach-O |
|---|---|---:|---:|---:|---:|
| `numpy` | `2.5.5` | `5,508,218` | `20,750,005` | `923` | `19` |
| `hf-xet` | `1.8.2` | `3,721,200` | `8,041,236` | `7` | `1` |
| `huggingface-hub` | `2.6.0` | `867,114` | `3,375,731` | `180` | `0` |
| `filelock` | `4.4.1` | `245,478` | `1,129,309` | `76` | `0` |
| `fsspec` | `2026.9.0` | `221,738` | `810,582` | `62` | `0` |
| `pyyaml` | `6.0.4` | `179,961` | `625,912` | `24` | `1` |
| `cffi` | `2.1.1` | `184,764` | `615,776` | `31` | `1` |
| `anyio` | `4.16.0` | `134,521` | `553,035` | `53` | `0` |
| `packaging` | `26.4` | `140,049` | `533,676` | `29` | `0` |
| `click` | `8.5.1` | `126,163` | `449,840` | `22` | `0` |
| `soxr` | `1.2.0` | `174,594` | `419,669` | `11` | `1` |
| `idna` | `3.21` | `69,750` | `342,777` | `16` | `0` |
| `pycparser` | `3.12` | `62,600` | `262,110` | `13` | `0` |
| `tqdm` | `4.70.1` | `80,199` | `233,479` | `39` | `0` |
| `certifi` | `2026.11.20` | `127,913` | `232,408` | `12` | `0` |
| `typing-extensions` | `4.16.0` | `45,571` | `182,767` | `5` | `0` |
| `h11` | `0.16.0` | `37,515` | `103,935` | `17` | `0` |
| `truststore` | `0.10.5` | `19,017` | `63,033` | `11` | `0` |
| **Subtotal (`18` wheels)** | — | **`11,946,365`** | **`38,725,280`** | **`1,531`** | **`23`** |

**Loader & Isolation Analysis:**
- `backend/transcription/parakeet_bootstrap.py` (`build_isolated_sys_path`) launches with `-S -P` and places `runtime_dir` and `backend_dir` on `sys.path`, adding `bundled_site_packages` only when `--bundled-site-packages` is explicitly passed.
- `src/main/transcription-service.js` (`resolveParakeetBundledSitePackages`) gates `--bundled-site-packages` on `isCpuParakeetAdapter(adapterId)` (`WINDOWS_CPU` and `LINUX_CPU` only), keeping `LINUX_CUDA`, `WINDOWS_CUDA`, and `MACOS_METAL` 100% isolated per [local-ai.md](contracts/local-ai.md) and [packaging.md](contracts/packaging.md).
- `build/parakeet-base-runtime.js` and `scripts/verify-parakeet-base-runtime.js` stage and verify `runtimes/parakeet-base/<adapterId>/<lockDigest>` strictly against `macos-metal.lock.json`.

**Verdict: Keep `macos-metal.lock.json` isolated for `v0.5.0`; Defer deduplication to `v0.5.1` (macOS-host slice).**
- **Modest yield:** Deduplicating the `18` exact-match wheels would save `38.73 MB` (`4.2%` of the `915.96 MB` `.app`) and `23` of `224` Mach-O binaries (`10.3%`). `91.97%` of bytes (`451.75 MB`) and `89.73%` of Mach-O files (`201`, led by `mlx-metal` `181.13 MB`, `llvmlite` `130.45 MB`, `scipy` `70.45 MB` / `109` Mach-O, `scikit-learn` `30.40 MB` / `70` Mach-O, `numba` `12.37 MB` / `13` Mach-O) cannot be deduplicated because `Contents/Resources/python/` no longer ships them after `H-3`.
- **Closure & host-verification risk:** Pruning `18` wheels from `macos-metal.lock.json` would change `lockDigest`, couple future `requirements-macos-build.txt` Dependabot updates to `parakeet-mlx` runtime compatibility, require extending `scripts/update-parakeet-lock-wheel.js` to validate partial closures against `requirements-macos-build.txt`, and cannot be hardware-tested on Apple Silicon from this Linux host ahead of `H-9` notarization.

---

### 4.3 Priority Target 2 — Remaining Decision `E1` Candidates

#### A. `sympy`, `mpmath`, `coloredlogs`, `humanfriendly`, `pyreadline3`

- **Presence audit:**
  - `requirements-{linux,windows,macos}-build.txt`: **absent (`0 B`)** — bundled CPU `onnxruntime==1.32.0` declares only `flatbuffers`, `numpy>=1.21.6`, `packaging`, and `protobuf>=4.25.8` in `Requires-Dist`.
  - `build/parakeet/{linux-cpu,windows-cpu,macos-metal}.lock.json`: **absent (`0 B`)**.
  - `build/parakeet/linux-cuda.lock.json`: `4` wheels (`sympy==1.14.0`, `mpmath==1.3.0`, `coloredlogs==15.0.1`, `humanfriendly==10.0`) = **`6,968,363` B** `.whl` (`0.44%` of `1,589.19 MB` download) / **`29,241,761` B** extracted (`1.12%` of `2,621.32 MB`, `1,698` files).
  - `build/parakeet/windows-cuda.lock.json`: `5` wheels (above + `pyreadline3==3.5.4`) = **`7,051,541` B** `.whl` (`0.52%` of `1,351.66 MB` download) / **`29,540,587` B** extracted (`1.44%` of `2,053.51 MB`, `1,748` files). In Windows Store MSIX, `build/store-parakeet-trim.js` (`L-3`) already removes `sympy/**/tests` + `mpmath/tests` (`10,151,934` B, `726` files), leaving **`19,388,653` B** uncompressed (`~5.1 MB` deflate L6, `<0.6%` of the `891 MB` MSIX).
- **Runtime import audit (`onnxruntime==1.32.0`):** `mpmath`, `coloredlogs`, `humanfriendly`, and `pyreadline3` have `0` references anywhere in `onnxruntime/` or `onnx_asr/`. `sympy` appears in `6` non-inference modules (`quantization/shape_inference.py`, `tools/symbolic_shape_infer.py`, `transformers/machine_info.py`, `transformers/shape_infer_helper.py`, `transformers/models/longformer/{benchmark,convert}_*.py`), none imported by `parakeet_onnx.py` or `onnx_asr`. `onnxruntime/__init__.py` uses `importlib.metadata` only for `onnxruntime`/`nvidia-*` metadata.
- **Verdict:** **Keep** in `build/parakeet/{linux,windows}-cuda.lock.json` (preserves strict upstream `onnxruntime-gpu` PyPI dependency closure in `update-parakeet-lock-wheel.js` for `<0.55%` download cost); **Defer** Store-only MSIX package pruning (`~5.1 MB` compressed) to `v0.6.0` (requires Windows Store host verification).

#### B. `ggml-cpu-*.dll` / `libggml-cpu-*.so` (`llama.cpp b13023`)

- **Measured bytes:**
  - Windows `b13023` CUDA 13.5 (`14` `ggml-cpu-*.dll`): **`21,488,640` B** uncompressed (`7,990,522` B deflate L6 in MSIX); keeping `x64` + `sse42` (`1,947,648` B) would save at most `19,540,992` B uncompressed (`~7.2 MB` deflate L6, `0.8%` of the `891 MB` MSIX).
  - Linux `b13023` CUDA 13.5 (`14` `libggml-cpu-*.so` in `B13023_LINUX_COMMON_REQUIRED_FILES`): **`21,173,368` B** uncompressed (`0 B` in Direct installers; `2.31%` of `914.62 MB` on-demand runtime).
- **Verdict:** **Keep all `14` ISA variants on Windows and Linux.** Even on CUDA runs, `llama.cpp` executes host-side tensor ops, glue, and any partial-offload layers through `ggml-cpu`; pruning AVX2/AVX-512 variants (`haswell`, `skylakex`, `alderlake`, `zen4`, `sapphirerapids`) risks silent host-side speed regressions for `<1%` MSIX savings, violating the `H-13` zero-regression rule.

---

### 4.4 `H-13` Byte Delta Summary

| Artifact / Runtime | Before `H-13` (B) | After `H-13` (B) | Delta (B) | Notes |
|---|---:|---:|---:|---|
| Linux `dist/linux-unpacked/` (`H-14` head) | `714,473,101` (`4,036` files, `3` symlinks) | `714,473,101` | `0` | No Linux runtime/lock edits needed; prior `L-2`/`L-2b`/`H-3`/`H-7` already eliminated all high-value duplication |
| Linux `resources/python/` | `264,039,508` (`3,844` files) | `264,039,508` | `0` | Reused by backend, Silero VAD, and Parakeet CPU `int8` |
| Linux `resources/runtimes/` (Parakeet base) | `7,014,532` (`59` files) | `7,014,532` | `0` | Already deduplicated to `onnx-asr==0.12.0` only |
| macOS `build/parakeet/macos-metal.lock.json` | `491,209,045` (`53` wheels, `224` Mach-O) | `491,209,045` | `0` | Kept isolated for `v0.5.0`; `38,725,280` B (`18` wheels, `23` Mach-O) documented for `v0.5.1` macOS-host slice |
| Windows/Linux CUDA locks (`E1` packages) | `29,540,587` Win / `29,241,761` Linux | unchanged | `0` | Kept for strict upstream `onnxruntime-gpu` closure; Store pruning (`~5.1 MB` deflate) deferred to `v0.6.0` |
| Windows/Linux `llama.cpp` `ggml-cpu-*` | `21,488,640` Win / `21,173,368` Linux | unchanged | `0` | Kept for host-side AVX2/AVX-512 throughput |
