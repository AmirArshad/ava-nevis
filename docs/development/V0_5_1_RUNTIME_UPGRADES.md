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
