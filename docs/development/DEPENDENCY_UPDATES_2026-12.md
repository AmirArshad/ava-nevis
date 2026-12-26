# Dependency updates for v0.5.5 (December 2026)

What moved after v0.5.4, what stayed and why. A line says "proved" only when a run is named here.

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

The Mac lock has a new digest. An older installed Parakeet runtime shows Repair, and a
recording that waits with a request from an earlier version continues.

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
| Electron 46.0.0-beta.7 | 46.0.0-beta.8 is on GitHub since `2026-12-24` but was not on npm on `2026-12-26`. Its one fix is for `protocol.registerSource()`, which the app does not use. |
| onnx-asr 0.12.0 | 0.13.0 changes the speech detection interface that Parakeet uses on Windows and Linux. |

## Checked so far

On Windows, `2026-12-26`:

- Hashes and sizes of the CrispASR and llama.cpp archives for all three systems, from the real downloads, equal to the digests GitHub states.
- The Parakeet locks were made from the real wheels; every dependency still resolves. The library file names for NVIDIA cards are the same as before, on both systems.
- `huggingface-hub` 2.8.0 with `httpx2` 2.18.2 against a local server: a connection cut or reset in the middle goes on where it stopped, also from a server without range requests; a file that changed meanwhile is refused; a killed download starts again and its partial file is removed.
- The focused JavaScript and Python tests of every part.

Not yet: the full suite, a packaged build, and a real run of any engine with its new version.

## Still to prove on real computers

**Every system:** an install from `v0.5.4` shows Repair for Summaries & Chat and for Qwen3-ASR, runs neither before Repair, downloads the runtime only, keeps the models, and removes the older runtime afterwards. A recording that waited with a request from `v0.5.4` is transcribed once its runtime is repaired; with Parakeet on the processor, at once. One summary and one Chat answer with citations; one Qwen3-ASR transcript with the language found by itself. Compare text and time with the older version. An in-app update to the new build finds its feed.

| Part | Windows | macOS | Linux |
|---|---|---|---|
| CrispASR | Processor (AVX2 and the older kind), CUDA 13 | Metal | Processor, CUDA 13 |
| llama.cpp | CUDA 13.5, server and `llama-cli`; the `q8_0` cache; speed against b13171 | Metal; Gatekeeper lets the new files start | CUDA 13.5; only `.so.13` libraries are loaded |
| Parakeet | Repair of the card's runtime, one transcript on the card; the path of the cuDNN files stays under the limit | Repair of the runtime, and a fresh setup; a transcript with the new `mlx`, also a long one that ends just after a window; same text and word times as before | Repair of the card's runtime, one transcript on the card |
| electron-builder | Installer, signature, update | Signed and notarized DMG, update | AppImage, pacman and deb |
| Release action 3.1.1 | The release build publishes one complete draft | the same | the same |
