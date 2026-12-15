# v0.5.1 runtime upgrades

What each upgrade changed, what was run, where, and what was not. The plan is in
[2026-12-15-v0.5.1-runtime-upgrades.md](../superpowers/plans/2026-12-15-v0.5.1-runtime-upgrades.md).
All local runs were on one machine: Windows 11 x64, RTX 4070 12 GB, NVIDIA driver 621.47,
2026-12-15, in throwaway profiles. **Nothing here was run on macOS or Linux.**

## Python 3.13.18 → 3.14.11

- Bundled build: python-build-standalone `20261211` on all three platforms. Release `20261208`
  was skipped because it linked `_ssl` and `_hashlib` separately on Linux and macOS
  (corrected in `20261210`).
- No package version changed. Every pin in the three `requirements-*-build.txt` files and
  the five Parakeet locks already publishes a cp314 or ABI-neutral wheel for its platform
  (PyPI JSON, 2026-12-15). Only the cp313 wheels were swapped for the cp314 builds of the same release.
- Tcl 9 in the new Windows build adds `libtommath.dll`. It and `zlib1.dll` are used by no
  other binary in the tree, so the Windows trim now removes both.

### Effect on existing installs

| Install | After the update |
|---|---|
| CPU (Windows, Linux), Apple Silicon | The runtime ships in the app. The model is reused. Nothing to do. |
| Parakeet GPU from v0.5.0 (CUDA 13, cp313) | Reported as outdated. Needs Repair, which downloads the runtime again and reuses the model. |
| Parakeet GPU from v0.4.1 or earlier (CUDA 12) | Unchanged: the CUDA 12 upgrade card offers it. |

The last two rows used to share one `runtimeOutdated` flag, so a v0.5.0 install would have been
described as CUDA 12. The status now sets `legacyCudaMajor: 12` only when NVIDIA `*_cu12` wheels are present.

### Evidence

| Check | Result |
|---|---|
| Locks against real PyPI bytes (`--verify`) | Every replaced wheel matched in all three GPU/Metal locks. `nvidia-cublas` and `nvidia-cudnn-cu13` were skipped by the tool's 300 MB cap; their entries did not change. |
| `npm run test:all` (PowerShell) | Exit 0. JS 1,992 passed, 14 skipped. Python 1,056 passed, 10 skipped. |
| `npm run build:dir`, trim, base-runtime and Speakrs verifiers | Passed, unsigned. |
| Published v0.5.0 app → new build, GPU profile | v0.5.0 installed the GPU runtime (`df6b1976…`). The new build reported `repair-required` with cp313 found, kept the CUDA 12 card hidden, and Repair finished in 82 s. The old runtime was removed. |
| 5-minute recording, v0.5.0 app vs new build | Transcript text byte-identical on CUDA (float32) and on CPU (int8). |

Not run: an upgrade from a real v0.4.1 CUDA 12 install (deferred), a Store MSIX build,
a signed installer.

## llama.cpp b13023 → b13171

- One build for every model on every platform: CUDA 13.5 on Windows and Linux, Metal on macOS.
  Upstream commit `88405c1afe4557e6e90e078650d94d61a3a568aa`, published 2026-12-11. Every
  archive hash was computed from the downloaded file and matches the digest GitHub reports.
- `b13023` and older stay in the catalog so existing installs keep working. They are reported
  as outdated and offered Repair (about 660 MB on Windows; the models are reused).
- Upstream [#34157](https://github.com/ggml-org/llama.cpp/issues/34157) reports a Windows CUDA crash
  on 19k–32k-token prompts on `b13019` and `b13069`, not reproduced on `b13121`. `b13023` sits
  inside the affected range.
- Upstream [#34789](https://github.com/ggml-org/llama.cpp/pull/34789) (Metal) is newer than `b13171`.
  It matters only for attention head sizes that are not a multiple of 16. Every catalog model's
  GGUF header gives 128, 256 or 512, so none is affected.

| Check | Result |
|---|---|
| `npm run test:all` (PowerShell) | Exit 0. Python 1,066 passed, 10 skipped. |
| v0.5.0 install (b13023, Qwen3.5 4B and 9B) → new build | Both models stayed ready and were marked outdated; the CUDA 12 card stayed hidden. Repair took 27 s and 20 s and removed the old runtime. |
| Long summary and Chat, Qwen3.5 9B | Correct on both builds. Summary 64.0 s on b13171, 64.5 s on b13023. |
| Repeated long summary, Qwen3.5 4B, 8 runs per build | b13171: 4 of 8 failed. b13023: 3 of 8 failed. Same error each time: no JSON object in the output. |
| 30k-token prompt at 32k context (Qwen3.5 4B, 9B; Gemma 4 12B; Bonsai 2.5 27B) | No crash. 12 of 12 planted facts recalled by each model. |

The Qwen3.5 4B failures happen on both builds, so they are not a regression from this upgrade, but
they are a real reliability problem on long recordings and remain open.

Not run: macOS Metal, Linux CUDA, the other catalog models, a Store MSIX build.
