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
- Python 3.14 includes Zstandard. The Windows archive's license file covers it; the Linux one does
  not, so its notice now ships in `legal/zstandard-LICENSE.txt` on every platform.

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

## Quantized KV cache (`q8_0`) — on for measured models on Windows

The two upstream fixes it depends on, [#33682](https://github.com/ggml-org/llama.cpp/pull/33682) (CUDA)
and [#33887](https://github.com/ggml-org/llama.cpp/pull/33887) (Metal), are ancestors of the `b13171`
commit and not of `b13023` (GitHub compare, 2026-12-15).

Measured with `llama-server`, the app's own flags, a 32k context and a 30k-token synthetic
transcript holding 12 planted facts. One run per cell.

| Model | VRAM f16 → q8_0 (MiB, peak) | Saved | Generation (tokens/s) | Facts recalled |
|---|---|---|---|---|
| Qwen3.5 4B | 3,957 → 3,593 | 364 | 99.6 → 106.6 | 12 → 12 |
| Qwen3.5 9B | 6,245 → 5,855 | 390 | 68.0 → 70.7 | 12 → 12 |
| Gemma 4 12B | 8,201 → 7,773 | 428 | 51.2 → 47.4 | 12 → 12 |
| Bonsai 2.5 27B | 9,545 → 8,677 | 868 | 43.0 → 41.2 | 12 → 12 |

It is on only for those four models, on Windows, on an installed CUDA 13 build `b13171` or newer
(`src/ai-addon/summary-kv-cache.js`). It stays off for:

- installs still on an earlier build, until Repair;
- Linux CUDA and macOS Metal, until each is tested on real hardware;
- Store builds, because packaging does not check which llama.cpp build was bundled;
- models that were not measured.

Memory-fit estimates are unchanged, so they are now slightly cautious for these models.

In the packaged app, the running `llama-server` had the cache flags on a repaired `b13171` profile
and did not on a `b13023` profile. The Qwen3.5 9B summary and Chat answer were the same in both.
Qwen3.5 4B failed 1 of 8 repeated long summaries with `q8_0`. The `llama-cli` fallback accepted the
flags on Qwen3.5 4B and Bonsai 2.5 27B. `npm run test:all` (PowerShell) on the
final code: exit 0, JS 1,999 passed, 14 skipped; Python 1,067 passed, 10 skipped. The final packaged
build also transcribed a 5-minute file on CUDA and CPU and answered in Chat.

Not run: Linux CUDA, macOS Metal.

## onnx-asr 0.13.0 and Silero VAD v6.3 — held

`onnx-asr 0.12.0` and the pinned VAD (`b3e3ee3c`) stay. 0.13.0 rewrites the VAD and moves
`batch_size` from `with_vad()` to `recognize()`, so the adapter needs a small change. Both were
compared through the app's own CPU int8 adapter and window code, with ONNX Runtime 1.32.0:

| Word error rate, % | 0.12.0 + pinned VAD | 0.12.0 + v6.3 | 0.13.0 + pinned VAD | 0.13.0 + v6.3 |
|---|---|---|---|---|
| Clean speech | 9.13 | 8.96 | 9.22 | 8.78 |
| Quiet (−30 dB) | 12.09 | 11.30 | 11.83 | 11.57 |
| Noise, 10 dB SNR | 12.52 | 12.52 | 12.52 | 12.43 |
| Noise, 0 dB SNR | 47.22 | 49.91 | 48.26 | 49.39 |

Speech was the 73-clip LibriSpeech test sample joined with random pauses, with light text
normalization, so compare columns rather than reading the absolute rates. Added noise was synthetic.
No combination transcribed words from noise alone, and speed was the same.

The differences are small and mixed: slightly better on clean and quiet speech, slightly worse in
heavy noise. Adopting either would change the Parakeet locks, sending every GPU install through
Repair again, for no clear gain. CUDA and real noisy meetings were not tested. Reconsider with a
larger set of real recordings.

## `@electron/asar` 4.3.4 — held

Stable `electron-builder` 26.18.1 pins `@electron/asar` 3.4.1 exactly. Only the 27.0.0 alpha accepts
4.x. Reconsider when electron-builder 27 is stable. The `glob` advisory it would clear affects
build tools only.

## FFmpeg — still open

Not part of this work. Version, hashes and notices are unchanged.

## Hardware checks still open

| Host | Check |
|---|---|
| macOS arm64 | Packaged launch, recording and Parakeet MLX on Python 3.14; Summaries & Chat on `b13171` Metal, new install and Repair; then `q8_0` KV cache on Metal |
| Linux x86_64 + NVIDIA | Packaged launch and recording on Python 3.14; Parakeet GPU Repair from v0.5.0 and CUDA transcription; Summaries & Chat Repair to `b13171`, CUDA library checks; then `q8_0` KV cache with long prompts |
| Windows x64 | Upgrade from a real CUDA 12 install (deferred); Store MSIX; signed installer; GPUs other than the RTX 4070 |
