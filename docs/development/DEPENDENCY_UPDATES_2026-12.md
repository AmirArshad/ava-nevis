# Dependency updates for v0.5.5, v0.5.6 and v0.5.7 (December 2026 and January 2027)

What moved after v0.5.4, what stayed and why. [v0.5.6](#v056) and [v0.5.7](#v057) have their own parts at the end. A line says "proved" only when a run is named here.

## Moved

| Part | From → to | Why, and what it means for the app |
|---|---|---|
| js-yaml, undici | 4.3.3; 6.29.2 / 7.30.5 | Security fixes. Build tools and the updater only. |
| sax | 1.8.1 | Reads the update feed without slow or endless cases. The real feeds give the same result as with 1.6.1. |
| httpx2, httpcore2 | 2.18.1 → 2.18.2 | A cut-off or damaged compressed answer is an error instead of a short one. |
| electron-builder | 26.18.0 → 26.18.1 | The Windows error-reporting helper gets the app's name; block sizes no longer depend on the build machine. |
| softprops/action-gh-release | 3.1.0 → 3.1.1 | A repeated run no longer fails a complete release. Only a release build proves it. |
| CrispASR (Qwen3-ASR) | 0.8.60 → 0.8.61 | First upgrade of this runtime. Old installs show Repair, which downloads the runtime only. |
| llama.cpp (Summaries & Chat) | b13171 → b13368 | Old installs show Repair, which downloads the runtime only: about 656 MB on Windows, 672 MB on Linux, 18 MB on macOS. |
| Parakeet on NVIDIA cards (Windows, Linux) | cuDNN 9.28.1.4 → 9.29.0.40, cuBLAS 13.10 → 13.11, CUDA 13.5.37 → 13.5.76/79 with cuFFT and cuRAND; protobuf 7.37.1, flatbuffers 26.12.11, humanfriendly 10.1 | Same CUDA major and the same ONNX Runtime 1.32.0. An installed GPU runtime shows Repair, a download of about 1.3 GB on Windows and 1.5 GB on Linux; until then new work uses the processor. |
| Parakeet on the Mac: huggingface-hub | 2.6.0 → 2.8.0 | A download goes on after a dropped connection, and a stalled token request no longer hangs. The three build pins had it already; the lower bound of the four plain requirement files is 2.8.0 too. |
| Parakeet on the Mac: urllib3 | 2.8.0 → 2.8.1 | Security: CVE-2026-141412 to CVE-2026-141415. |
| Parakeet on the Mac: parakeet-mlx | 0.8.1 → 0.8.2 | A last window with nothing but overlap is no longer decoded. |
| Parakeet on the Mac: mlx, mlx-metal | 0.32.5 → 0.33.0 | Needs macOS 15, as the app does. Assigning to an array with indexes that a slice separates changed; neither the app nor parakeet-mlx does that. It cannot run on Windows, so only a Mac proves it. |
| Parakeet on the Mac: httpx2, httpcore2, idna, PyYAML, tqdm, Pygments | 2.18.2, 2.18.2, 3.22, 6.0.5, 4.70.2, 2.21.1 | The same versions as the app itself has; Pygments is a patch. |

The Mac lock has a new digest. The packaged app brings this runtime with it, so
nothing on a Mac needs Repair for Parakeet. Only a runtime that a development run downloaded shows it.

## llama.cpp b13368

Reports open upstream on `2026-12-26` that were checked against how the app starts it:

- [#35175](https://github.com/ggml-org/llama.cpp/issues/35175): a crash on Pascal cards. The app asks for compute capability 7.5 or newer.
- [#34755](https://github.com/ggml-org/llama.cpp/issues/34755): a crash with layers in system memory and a tensor split. The app loads every layer on one card.
- [#35004](https://github.com/ggml-org/llama.cpp/issues/35004): slower generation since #34202, reported for draft models and several cards. Compare the speed of both builds.
- [#35232](https://github.com/ggml-org/llama.cpp/issues/35232): wrong results of one CUDA attention kernel on an sm_86 card. The kernel is in b13171 as well, so it is not new here.
- [#35874](https://github.com/ggml-org/llama.cpp/issues/35874): slow grammar conversion of nested type arrays. The summary schema has one, in a leaf.

## Stayed

| Part | Why |
|---|---|
| mpmath 1.3.0, pyreadline3 3.5.4 | sympy asks for mpmath below 1.4; pyreadline3 5 is a new major version a few days old. |
| Electron 46.0.0-beta.7 (moved in v0.5.6) | 46.0.0-beta.8 is on GitHub since `2026-12-24` but was not on npm on `2026-12-26`. Its one fix is for `protocol.registerSource()`, which the app does not use. |
| onnx-asr 0.12.0 | 0.13.0 changes the speech detection interface that Parakeet uses on Windows and Linux. |

## Checked so far

On Windows, `2026-12-26`:

- Hashes and sizes of the CrispASR and llama.cpp archives for all three systems, from the real downloads, equal to the digests GitHub states.
- The Parakeet locks were made from the real wheels; every dependency still resolves. The library file names for NVIDIA cards are the same as before, on both systems.
- `huggingface-hub` 2.8.0 with `httpx2` 2.18.2 against a local server: a connection cut or reset in the middle goes on where it stopped, also from a server without range requests; a file that changed meanwhile is refused; a killed download starts again and its partial file is removed.
- The focused JavaScript and Python tests of every part.

Old against new on an RTX 4070, with 127 seconds of made-up speech. Each engine was installed with the older code and then repaired with the new code, in a test profile:

| Engine | Older version | New version | Result |
|---|---|---|---|
| Qwen3-ASR 0.6B, processor | 19.8 and 20.2 s | 20.1 and 20.0 s | Same text and times |
| Qwen3-ASR 0.6B, CUDA 13 | 9.5 and 9.4 s | 9.7 and 9.7 s | Same text and times |
| Parakeet, CUDA 13 | 9.9 and 6.9 s | 8.6 and 7.3 s | Same text; the new cuDNN files were loaded |
| Parakeet, processor (nothing changed) | 5.1 and 4.7 s | 5.3 and 4.8 s | Same text |
| Summary, Bonsai 2 9B | 10.5 and 4.5 s | 10.5 and 4.7 s | Same facts; the wording differs from run to run |
| Two Chat answers | 1.3 and 1.1 s | 1.3 and 1.1 s | Same answers and citations |

- Before Repair, a summary and a Chat question are refused with the request to repair. Repair keeps the models and removes the older runtime.
- A Parakeet recording that waits for the graphics card during the update is tried at the next start and then shows as failed. It says that AvaNevis was updated and that the engine needs Repair once; Qwen3-ASR says the same. Its audio is kept, and Retry works after Repair.

## Still to prove on real computers

**Every system:** an install from `v0.5.4` shows Repair for Summaries & Chat and for Qwen3-ASR, runs neither before Repair, downloads the runtime only, keeps the models, and removes the older runtime afterwards. A recording that waited with a request from `v0.5.4` can be retried after Repair; with Parakeet on the processor on Windows and Linux it is transcribed at the next start. One summary and one Chat answer with citations; one Qwen3-ASR transcript with the language found by itself. Compare text and time with the older version. An in-app update to the new build finds its feed.

| Part | Windows | macOS | Linux |
|---|---|---|---|
| CrispASR | Processor (AVX2 and the older kind), CUDA 13 | Metal | Processor, CUDA 13 |
| llama.cpp | CUDA 13.5, server and `llama-cli`; the `q8_0` cache; speed against b13171 | Metal; Gatekeeper lets the new files start | CUDA 13.5; only `.so.13` libraries are loaded |
| Parakeet | Repair of the card's runtime, one transcript on the card; the path of the cuDNN files stays under the limit | No Repair after the update, and a fresh setup; a transcript with the new `mlx`, also a long one that ends just after a window; same text and word times as before | Repair of the card's runtime, one transcript on the card |
| electron-builder | Installer, signature, update | Signed and notarized DMG, update | AppImage, pacman and deb |
| Release action 3.1.1 | The release build publishes one complete draft | the same | the same |

## v0.5.6

Versions looked up on `2026-12-30`.

### Moved

| Part | From → to | Why, and what it means for the app |
|---|---|---|
| adm-zip | 0.6.1 → 0.6.3 | Security: 0.6.3 is the same code as 0.7.1, CVE-2026-144590 included. 0.7.2 lists no further security fix, so the app stays on the 0.6 line. Unpacked files follow the umask instead of being writable by everyone. Archives with overlapping entries, with one file under two spellings, or with contradicting lists are refused. |
| tar | 8.0.4 → 8.2.3 | Security: CVE-2026-162092, CVE-2026-162048 (both high), CVE-2026-162009 and eight lesser ones reported against 8.0.4. Build tools only: electron-builder and node-gyp unpack their own tools with it, and the app does not contain it. 8.1.12 would still have CVE-2026-161970. |
| marked | 18.4.4 → 18.4.5 | Fixes for rare Markdown and for slow input. Chat and release notes use it. |
| httpx2, httpcore2 | 2.18.2 → 2.18.4 | In the app's Python on all three systems and in the Mac Parakeet lock. A proxy connection that fails no longer blocks a slot; a redirect that becomes a GET drops the headers of the old body. The license of httpx2 now names its MIT parts too. The Mac lock has a new digest; the packaged app brings that runtime, so nobody needs Repair. |
| Rust | 1.100.1 → 1.101.0 | Builds `speakrs-cli`. No crate moved. The integrity file of the app is written at each build, so no pin changes in the repository. The pinned toolchain action has no newer revision and installs 1.101.0 as it is. |
| Electron | 46.0.0-beta.7 → 46.0.0-beta.8 | The newest 46 on npm. One fix: `protocol.registerSource()` no longer follows links in an asar file out of its folder. The app does not use that function. |
| minimatch, brace-expansion | 11.0.10 → 11.0.31, 5.1.2 → 5.1.6 | Security (GHSA-p9q2-3w37-w9wr, moderate). Build tools only. minimatch 11.0.31 asks for brace-expansion 5.1.6. |

### Stayed

Looked up a second time on `2026-12-30`. PyPI, `npm audit` and `cargo audit` name no known security fault in what stays.

| Part | Newest | Why |
|---|---|---|
| numpy 2.5.5, onnx-asr 0.12.0, llama.cpp b13368 | 2.6.0, 0.13.0, newer builds | `v0.5.7`: each needs a comparison, and users a Repair of up to 1.5 GB. |
| huggingface-hub 2.8.0, anyio 4.16.0 | 2.9.0, 4.17.0 | One day old or less. They carry every model download and are in the Mac lock. |
| adm-zip 0.6.3 | 0.7.2 | Same security fixes; 0.7 changes more. |
| coloredlogs 15.0.1 (NVIDIA locks) | 15.0.2 | Would ask every NVIDIA user for a Repair. |
| annotated-types, filelock, librosa, markdown-it-py, platformdirs, scikit-learn, typer (Mac lock) | newer | No fault that concerns the app. They move together with the next real change of the lock. |
| mpmath, pyreadline3 | newer | As before: sympy asks for the old one, and pyreadline3 5 is a new major version. |
| Rust packages of `speakrs-cli` | small newer versions | No advisory, and a new program would have to be compared on a graphics card again. |
| CrispASR 0.8.61, Speakrs 0.8.1, Python 3.14.11, Rust 1.101.0, ONNX Runtime 1.32.0, all GitHub Actions | the same | Already the newest. |

### Checked so far

- adm-zip: `tests/js/archive-install.test.js` unpacks zips written byte by byte. With 0.6.1 its permission test and three of its refusals fail (shared data, two spellings, two entry counts). The two paths outside the folder were refused before as well.
- adm-zip: every pinned zip was downloaded, checked against its SHA-256 and unpacked once on Linux with the app's own extractor: 96 different files (83 wheels, 11 runtime zips, the FFmpeg zip and the Visual C++ package). None was refused, and all 12,675 unpacked files have the content that Python's `zipfile` reads.
- adm-zip: the three `.msix` packages inside a public `.msixbundle` (Windows Terminal 1.25.3551.0) open and every file in them reads. They stand in for the Store package, which only Windows builds.
- tar: `npm ls tar --omit=dev` is empty, and tar is neither in the `app.asar` of an installed v0.5.5 nor in one built with 8.2.3. That build made an AppImage with an empty tool cache, so tar 8.2.3 unpacked electron-builder's AppImage tools. `npm audit` reports 0.
- marked: three texts with nested lists, tables, quotes, code, links and Persian give the same HTML as with 18.4.4. The Chat tests pass, the hostile input in a real Electron window among them.
- httpx2, httpcore2: the build requirements of all three systems resolve to exactly the pinned set. With `huggingface-hub` 2.8.0 on Linux, a 3 MB download from a local server that was cut twice went on where it stopped and arrived complete.
- Rust: with 1.101.0 on Linux both crates build and pass their tests, and `cargo audit` finds nothing. On an RTX 4070 the new `speakrs-cli` and the one from 1.100.1 print the same bytes, with and without overlap, for the repository's clip and for a longer one with an artificial second voice. Both find one speaker in the repository's clip and two in the longer one. The new one still refuses the CPU modes, and the CPU smoke tool passes.

### Still to prove for v0.5.6

- **Windows:** set up one add-on from a zip in the app, and build and verify the Store package with the new adm-zip.
- **Windows and macOS:** an installer build with tar 8.2.3.
- **macOS:** the packaged Parakeet runtime with the new lock, one model setup and one transcript.
- **Windows and macOS (CI):** `speakrs-cli` and the CPU smoke tool build with Rust 1.101.0. **On real computers:** speaker names on an NVIDIA card in Windows and with Core ML on a Mac, the same as before.

## v0.5.7

Versions looked up on `2027-01-02`. The release no longer waits for the finished Electron 46 (owner, `2027-01-02`): it goes out with the newest beta, and the stores come only after the move to the new interface in `v0.6.0`.

### Moved for v0.5.7

| Part | From → to | Why, and what it means for the app |
|---|---|---|
| Electron | 46.0.0-beta.8 → 46.0.0-beta.9 | The newest 46. It only takes over fixes from Chromium. |
| js-yaml | 4.3.3 → 4.4.1 | Security: some YAML took very long to read. It reads the update feed. |
| DOMPurify | 3.5.2 → 3.5.3 | Fixes for attributes that came back after they were removed and for changed prototypes. It cleans summaries, Chat answers and release notes before they are shown. |
| glob, minimatch | 15.0.20 → 15.0.21, 11.0.31 → 11.0.33 | Fixes. Build tools only. glob left its two security notices behind with 15.0.20 already. |
| plist | 5.0.1 → 5.2.2 | Build tools only, for the macOS app. |
| huggingface-hub | 2.8.0 → 2.9.0 | In the app's Python on all three systems and in the Mac Parakeet lock. The code that downloads a file is the same. |
| anyio | 4.16.0 → 4.17.0 | The same places. Fixes, one of them for security in a part that the app does not use. |

The Mac lock has a new digest; the packaged app brings that runtime, so nobody needs Repair. No engine moved.

### Stayed for v0.5.7

| Part | Newest | Why |
|---|---|---|
| numpy 2.5.5, onnx-asr 0.12.0, llama.cpp b13368 | 2.6.0, 0.14.0, newer builds | Compared and decided on `2026-12-31`: no gain that is worth a Repair. |
| tar 8.2.3, pycparser 3.12 | 8.2.5, 3.13 | About a day old or less. pycparser takes part in recording on Linux. |
| Python build 20261211 | 20261215 | The same Python 3.14.11; nothing in it changes for the app. |
| adm-zip 0.6.3 | 0.7.2 | As in v0.5.6: the same security fixes, and 0.7 changes more. |
| FFmpeg 8.1.2 | 8.1.4 | All three systems together or not at all. |
| Rust packages of the two tools | small newer versions | No advisory, and new programs would have to be compared on a graphics card again. |
| electron-builder, electron-updater, marked, ONNX Runtime, CrispASR, Rust, all GitHub Actions | the same | Already the newest. |
