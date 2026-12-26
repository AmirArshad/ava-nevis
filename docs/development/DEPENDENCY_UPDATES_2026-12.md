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
| onnx-asr 0.12.0 | 0.13.0 changes the speech detection interface that Parakeet uses on Windows and Linux. |
