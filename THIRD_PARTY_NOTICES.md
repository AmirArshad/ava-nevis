# Third-Party Notices

AvaNevis incorporates and/or facilitates optional use of open-source software
and machine-learning models. This document summarizes licenses and attribution
requirements. It is provided for convenience and does not replace the full
license texts of each component.

**AvaNevis application source code** (this repository, excluding third-party
components listed below) is licensed under the [MIT License](LICENSE.txt).

---

## 1. Bundled with installers

These components are included when you build installers via
`npm run prepare-build` and `electron-builder`.

| Component | Role | License (summary) | Notes |
|-----------|------|-------------------|--------|
| [Electron](https://www.electronjs.org/) | Desktop shell | MIT | |
| [electron-updater](https://www.electron.build/auto-update) (`6.8.12`) | Differential in-app update checks and downloads | MIT | Bundled inside `app.asar` |
| [adm-zip](https://github.com/cthackers/adm-zip) (`0.6.1`) | Safe ZIP archive inspection and extraction | MIT | Bundled inside `app.asar` |
| [marked](https://marked.js.org/) (`18.4.4`) | Offline Markdown parsing for Chat responses and release notes | MIT | Bundled inside `app.asar` |
| [DOMPurify](https://github.com/cure53/DOMPurify) (`3.5.2`) | HTML sanitization for rendered Markdown | Apache-2.0 (or MPL-2.0) | Bundled inside `app.asar` |
| [Cascadia Mono](https://github.com/microsoft/cascadia-code) (`v2407.24`) | Monospaced typeface of the app | SIL Open Font License 1.1 | Copyright (c) 2019 - Present, Microsoft Corporation, with Reserved Font Name Cascadia Code. Bundled inside `app.asar`, unchanged: upright SHA-256 `7d4986a68fbbd674c90cdd8cd5d4a28c698640d3472572b006d2978006049799`, italic SHA-256 `c00f68dbd1b860cd5634e7c446d6fe68fd7f64e18ce3eb8ef7e52cd27f27116a`. See [legal/cascadia-mono-LICENSE.txt](legal/cascadia-mono-LICENSE.txt) and [legal/CASCADIA-MONO.json](legal/CASCADIA-MONO.json) |
| [Vazirmatn](https://github.com/rastikerdar/vazirmatn) (`v33.003`) | Typeface of the app for text in Arabic script | SIL Open Font License 1.1 | Copyright 2015 The Vazirmatn Project Authors (https://github.com/rastikerdar/vazirmatn). Bundled inside `app.asar`, unchanged: variable font SHA-256 `696249a2c74b39ffdef55de4df2809c5b639d3ff80d618d8160a095d2fd49dca`. See [legal/vazirmatn-LICENSE.txt](legal/vazirmatn-LICENSE.txt) and [legal/VAZIRMATN.json](legal/VAZIRMATN.json) |
| [Python](https://www.python.org/) | Embedded / standalone runtime in installer | PSF License | See python.org license page |
| OpenSSL 3, bzip2, Expat, libffi, liblzma, mpdecimal, SQLite, zlib, and on Linux libedit, ncurses, libuuid and Berkeley DB | Libraries inside the bundled Python 3.14 runtime | Apache-2.0 / BSD / MIT / public domain / Sleepycat and others | See [legal/python-runtime-LICENSES.txt](legal/python-runtime-LICENSES.txt) |
| [Zstandard](https://github.com/facebook/zstd) | Compression library inside the bundled Python 3.14 runtime | BSD-3-Clause | See [legal/zstandard-LICENSE.txt](legal/zstandard-LICENSE.txt) |
| [Microsoft Visual C++ runtime](https://learn.microsoft.com/en-us/visualstudio/releases/2022/redistribution) | Windows x64 native dependencies | Microsoft Visual Studio license terms | App-local release DLLs from the Python distribution and Visual Studio 2022 VC143 CRT redistributable |
| [ffmpeg](https://ffmpeg.org/) | Opus compression after recording | **GPLv3** (typical third-party builds) | See [legal/ffmpeg-SOURCE-OFFER.txt](legal/ffmpeg-SOURCE-OFFER.txt) and [legal/FFMPEG-COMPLIANCE.json](legal/FFMPEG-COMPLIANCE.json). Windows: gyan.dev essentials build. macOS: shaka-project/static-ffmpeg-binaries arm64 static build. Linux (when packaged): shaka-project `ffmpeg-linux-x64` static build. Windows builds may include `legal/ffmpeg-upstream-*` copied from the gyan.dev archive. |
| Python packages in `requirements-*-build.txt` | Recording, transcription, HF downloads | Mostly MIT / BSD / Apache-2.0 | Non-exhaustive list below |
| macOS `audiocapture-helper` (Swift) | Desktop audio capture | Same as AvaNevis (MIT) unless otherwise noted in `swift/` | |
| `speakrs-cli` | Token-free speaker-identification engine (optional add-on) | Apache-2.0 | Built from `native/speakrs-cli` (Speakrs 0.8.1) and bundled under `Resources/bin/`. Pinned native model files are explicit setup-time downloads. |

### Notable bundled Python packages

| Package | License (typical) |
|---------|-------------------|
| onnxruntime (`1.32.0`, Windows/Linux base Python & VAD) | MIT |
| onnx-asr (`0.12.0`, Windows/Linux bundled Parakeet CPU base runtime) | MIT |
| parakeet-mlx (`0.8.2`), mlx (macOS bundled Parakeet runtime) | Apache-2.0 / MIT |
| numpy, scipy (macOS Parakeet runtime), scikit-learn / numba / llvmlite (macOS Parakeet runtime) | BSD |
| [soxr](https://github.com/dofuuz/python-soxr) (`1.2.0`, all platforms; its extension module statically contains the SoX Resampler library libsoxr `0.1.3` and PFFFT) | **LGPL-2.1-or-later** (PFFFT: FFTPACK BSD-style licence). Source offer: [legal/soxr-SOURCE-OFFER.txt](legal/soxr-SOURCE-OFFER.txt). The licence texts ship in the bundled `soxr-1.2.0.dist-info/licenses/`. |
| pulsectl, SoundCard | MIT / BSD-3-Clause |
| pyaudiowpatch, sounddevice | MIT |
| huggingface-hub, hf-xet, httpx2, httpcore2 | Apache-2.0 / BSD |

Full pinned versions: `requirements-windows-build.txt`, `requirements-macos-build.txt`, `requirements-linux-build.txt`, and bundled Parakeet base runtime locks (`build/parakeet/{windows-cpu,linux-cpu,macos-metal}.lock.json`). A generated table of bundled pins lives in [legal/PYTHON-BUNDLED-PACKAGES.md](legal/PYTHON-BUNDLED-PACKAGES.md) (refresh with `npm run legal:sbom`).

---

## 2. Downloaded at runtime (not shipped in the installer)

Users download these artifacts on first use or during explicit setup in Settings.

### Transcription — NVIDIA Parakeet

| Item | License | Source |
|------|---------|--------|
| NVIDIA Parakeet (`parakeet-tdt-0.6b-v3`, legacy `parakeet-tdt-0.6b-v2`) | **CC BY 4.0** | [nvidia/parakeet-tdt-0.6b-v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) |
| Windows / Linux CUDA (`fp32`) & CPU (`int8`) ONNX weights | **CC BY 4.0** (converted weights) | [`istupakov/parakeet-tdt-0.6b-v3-onnx`](https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx) via `onnx-asr` |
| macOS Apple Silicon MLX weights | **CC BY 4.0** (converted weights) | [`mlx-community/parakeet-tdt-0.6b-v3`](https://huggingface.co/mlx-community/parakeet-tdt-0.6b-v3) via `parakeet-mlx` (`0.8.1`) |
| Silero VAD ONNX | MIT | [`istupakov/silero-vad-onnx`](https://huggingface.co/istupakov/silero-vad-onnx) |
| Parakeet GPU runtime: `onnxruntime-gpu` 1.32.0 (CUDA 13 build), downloaded only on explicit Windows / Linux GPU setup | MIT; Copyright (c) Microsoft Corporation | [PyPI](https://pypi.org/project/onnxruntime-gpu/1.32.0/) |
| Parakeet GPU runtime: NVIDIA CUDA 13.5 wheels (`nvidia-cublas` 13.11.0.59, `nvidia-cuda-runtime` 13.5.76, `nvidia-cuda-nvrtc` / `nvidia-nvjitlink` 13.5.79, `nvidia-cufft` 12.5.0.65, `nvidia-curand` 10.4.5.76) and `nvidia-cudnn-cu13` 9.29.0.40, same explicit setup | NVIDIA proprietary licenses shipped in each wheel ([CUDA Toolkit EULA](https://docs.nvidia.com/cuda/eula/index.html), [cuDNN SLA](https://docs.nvidia.com/deeplearning/cudnn/latest/reference/eula.html)) | [PyPI](https://pypi.org/project/nvidia-cudnn-cu13/9.29.0.40/); exact URLs and SHA-256 in `build/parakeet/{linux,windows}-cuda.lock.json` |

**Attribution (CC BY 4.0):** When using Parakeet transcription, credit the model, for example:  
*Transcription uses NVIDIA Parakeet ([nvidia/parakeet-tdt-0.6b-v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3), CC BY 4.0).*

AvaNevis downloads the Parakeet and Silero VAD files from its own unmodified copies under [`avanevis`](https://huggingface.co/avanevis) on Hugging Face, or from the sources above if a copy is unavailable.

### Transcription — Qwen3-ASR (optional)

| Item | License | Source |
|------|---------|--------|
| Qwen3-ASR (`Qwen/Qwen3-ASR-0.6B`, `Qwen/Qwen3-ASR-1.7B`) | **Apache-2.0** | [Qwen/Qwen3-ASR-0.6B](https://huggingface.co/Qwen/Qwen3-ASR-0.6B), [Qwen/Qwen3-ASR-1.7B](https://huggingface.co/Qwen/Qwen3-ASR-1.7B) |
| GGUF weights (`qwen3-asr-0.6b-q8_0.gguf`, `qwen3-asr-1.7b-q4_k.gguf`) | **Apache-2.0** | [`cstr/qwen3-asr-0.6b-GGUF`](https://huggingface.co/cstr/qwen3-asr-0.6b-GGUF), [`cstr/qwen3-asr-1.7b-GGUF`](https://huggingface.co/cstr/qwen3-asr-1.7b-GGUF); mirrored under [`avanevis/qwen3-asr-0.6b-gguf`](https://huggingface.co/avanevis/qwen3-asr-0.6b-gguf) and [`avanevis/qwen3-asr-1.7b-gguf`](https://huggingface.co/avanevis/qwen3-asr-1.7b-gguf) |
| CrispASR GGML runtime (`v0.8.61`, downloaded only on explicit Direct setup) | **MIT** | [CrispStrobe/CrispASR](https://github.com/CrispStrobe/CrispASR/releases/tag/v0.8.61); exact archive URLs and SHA-256 in `build/qwen3-asr/qwen3-asr-models.lock.json` |

### Optional speaker diarization — Speakrs model packs

The token-free Speakrs engine downloads its model files from the unmodified
AvaNevis copy at [`avanevis/speakrs-models`](https://huggingface.co/avanevis/speakrs-models),
or from [`avencera/speakrs-models`](https://huggingface.co/avencera/speakrs-models)
if that copy is unavailable. They are not included in the application installer.
The AvaNevis copy contains `ATTRIBUTION.md` and complete license texts; the same
notices are installed under `Resources/legal/speakrs-model-pack/`.

| Title | Author | Source | License | Changes |
|-------|--------|--------|---------|---------|
| `pyannote/segmentation-3.0` | pyannoteAI / CNRS | [original model](https://huggingface.co/pyannote/segmentation-3.0); [pinned repacked source](https://huggingface.co/avencera/speakrs-models/tree/67f963b6a1d94fcd4678948237b3cc8bd69bf1d8) | MIT; Copyright (c) 2020 CNRS | Converted upstream to safetensors/CoreML and repackaged; weights unmodified by AvaNevis |
| `wespeaker-voxceleb-resnet34-LM` | WeSpeaker contributors; upstream pyannote/Speakrs conversion authors | [WeSpeaker](https://github.com/wenet-e2e/wespeaker); [pinned repacked source](https://huggingface.co/avencera/speakrs-models/tree/67f963b6a1d94fcd4678948237b3cc8bd69bf1d8) | CC BY 4.0 | Converted upstream to safetensors/CoreML and repackaged; weights unmodified by AvaNevis |
| PLDA/VBx parameters from `speaker-diarization-community-1` | pyannoteAI | [original pipeline](https://huggingface.co/pyannote/speaker-diarization-community-1); [pinned repacked source](https://huggingface.co/avencera/speakrs-models/tree/67f963b6a1d94fcd4678948237b3cc8bd69bf1d8) | CC BY 4.0 | Extracted upstream and repackaged; parameters unmodified by AvaNevis |
| `speakrs` 0.8.1 | avencera / Praveen Perera | [source](https://github.com/avencera/speakrs/tree/v0.8.1) | Apache-2.0; Copyright 2026 Praveen Perera | AvaNevis selects the offline platform file set and repackages it with notices |
| `cudakit` 0.3.0 | Speakrs contributors | [crate source](https://crates.io/crates/cudakit/0.3.0) | Apache-2.0 | CUDA host identity, driver/library loading, and kernel-tier helpers used by Speakrs on Windows and Linux. |
| `cudakit-cudarc` 0.19.10 | cudarc / cudakit contributors | [crate source](https://crates.io/crates/cudakit-cudarc/0.19.10) | MIT OR Apache-2.0 | Dynamically loads NVIDIA CUDA driver APIs. License texts are under `legal/speakrs-model-pack/LICENSES/`. |
| `hf-fetch` 0.1.2 | Speakrs contributors | [crate source](https://crates.io/crates/hf-fetch/0.1.2) | Apache-2.0 | Offline model layout metadata crate used by Speakrs (`online` transport feature compiled out). |
| `speakrs-ptx-sm75`, `speakrs-ptx-sm80`, `speakrs-ptx-sm120` 0.8.1 | Speakrs contributors | [kernel source and build](https://github.com/avencera/speakrs/tree/v0.8.1) | Apache-2.0 | Embedded PTX from the checksum-pinned crates.io releases. |
| ONNX Runtime 1.27.1 CUDA 12 | Microsoft Corporation | [release](https://github.com/microsoft/onnxruntime/releases/tag/v1.27.1) | MIT; Copyright (c) Microsoft Corporation | Legacy Speakrs 0.5 only (earlier AvaNevis releases selectively extracted runtime libraries; Speakrs 0.8.1 uses native CUDA PTX / CoreML without ONNX Runtime) |

**Attribution (CC BY 4.0):** When using Speakrs speaker identification, credit the CC BY pack components, for example:  
*Speaker identification uses [Speakrs](https://github.com/avencera/speakrs) (Apache-2.0) with WeSpeaker embeddings and pyannote PLDA/VBx parameters (CC BY 4.0).*

### Optional summaries and Chat — model weights and llama.cpp

| Item | License (typical) | Source |
|------|-------------------|--------|
| Qwen3 / Qwen3.5 / Qwen3.8 / Qwen4 GGUF weights (catalog pins) | **Apache-2.0** | e.g. [Qwen/Qwen3.5-9B](https://huggingface.co/Qwen/Qwen3.5-9B), [Qwen/Qwen4-35B-A3B](https://huggingface.co/Qwen/Qwen4-35B-A3B), community GGUF repos such as `unsloth/Qwen3.5-9B-GGUF`, [`unsloth/Qwen3.8-27B-GGUF`](https://huggingface.co/unsloth/Qwen3.8-27B-GGUF), and [`unsloth/Qwen4-35B-A3B-GGUF`](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF) |
| Gemma 4 E4B, 12B, and 26B-A4B GGUF weights | **Apache-2.0** | [Gemma 4 E4B](https://huggingface.co/ggml-org/gemma-4-E4B-it-GGUF), [Gemma 4 12B](https://huggingface.co/ggml-org/gemma-4-12B-it-GGUF), [Gemma 4 26B-A4B](https://huggingface.co/ggml-org/gemma-4-26B-A4B-it-GGUF) |
| Prism ML Bonsai 2 (`9B` `Q2_0`) and Bonsai 2.5 (`27B` `Q2_0`) GGUF weights | **Apache-2.0** | [prism-ml/Ternary-Bonsai-2-9B-gguf](https://huggingface.co/prism-ml/Ternary-Bonsai-2-9B-gguf), [prism-ml/Ternary-Bonsai-2.5-27B-GGUF](https://huggingface.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF) (Copyright 2026-present Prism ML, Inc.; built from `Qwen/Qwen3.8-27B`, Copyright 2026 Alibaba Cloud, Apache-2.0; “Created using Bonsai by Prism ML”) |
| Mistral AI Ministral 3 14B GGUF weights | **Apache-2.0** | [`unsloth/Ministral-3-14B-Instruct-2512-GGUF`](https://huggingface.co/unsloth/Ministral-3-14B-Instruct-2512-GGUF) |
| Inkling 2 Mini GGUF weights (where supported) | **Apache-2.0** | [ggml-org/Inkling-2-Mini-GGUF](https://huggingface.co/ggml-org/Inkling-2-Mini-GGUF) |
| [llama.cpp](https://github.com/ggml-org/llama.cpp) runtime binaries | MIT | Direct setup downloads binaries from pinned GitHub releases. MSIX bundles the trimmed Windows CUDA 13.5 build and uses user-installed NVIDIA libraries. Official `b13368` (`ggml-org/llama.cpp`) CUDA 13.5 (Windows/Linux) and Metal (macOS) are the default across all catalog models (Qwen3.5, Gemma 4, Bonsai 2 9B, Bonsai 2.5 27B, Ministral 3 14B, Qwen 3.8 27B, Qwen 4 35B-A3B, and Inkling 2 Mini); earlier builds (`b13171` CUDA 13.5 and Metal from v0.5.1, `b13023` CUDA 13.5 and Metal from v0.5.0, and the pre-H-6 `b13023` CUDA 12, `b12631`, and `b9173`/`v0.3.0`) remain pinned only for legacy-install continuity until Repair. |
| [ai-dock/llama.cpp-cuda](https://github.com/ai-dock/llama.cpp-cuda) Linux CUDA build scripts | MIT | Used by the legacy Linux Qwen3.5 summary runtime (`v0.3.0`); the contained llama.cpp binaries remain MIT |
| NVIDIA CUDA runtime | [NVIDIA CUDA Toolkit EULA](https://docs.nvidia.com/cuda/eula/index.html) | Used in optional Direct Parakeet GPU setup and Linux/Windows Summaries & Chat setup. Default `b13368` CUDA 13.5 pins are `cudart-llama-b13368-bin-ubuntu-cuda-13.5-x64.tar.gz` and `cudart-llama-bin-win-cuda-13.5-x64.zip`; installs since v0.5.1 keep `cudart-llama-b13171-bin-ubuntu-cuda-13.5-x64.tar.gz` and v0.5.0 installs keep `cudart-llama-b13023-bin-ubuntu-cuda-13.5-x64.tar.gz` until Repair; legacy CUDA 12 continuity keeps `cudart-llama-b13023-bin-ubuntu-cuda-12.8-x64.tar.gz`, `cudart-llama-bin-win-cuda-12.4-x64.zip`, `cudart-llama-b12631-bin-ubuntu-cuda-12.8-x64.tar.gz`, and `cudart-llama-bin-win-cuda-12.4-x64.zip`. |
| [NVIDIA NCCL wheel](https://pypi.org/project/nvidia-nccl-cu12/2.31.2/) | NVIDIA Software License Agreement (`nvidia/nccl/lib/LICENSE.txt`) | Used only by the legacy Linux Qwen3.5 summary runtime. |

**Trademark:** “Qwen” is associated with Alibaba Cloud; “Gemma” with Google; “Bonsai” with Prism ML; “Mistral” and “Ministral” with Mistral AI; and “Inkling” with Thinking Machines Lab. AvaNevis is not affiliated with or endorsed by these organizations.

---

## 3. Development-only dependencies

`npm ci` pulls JavaScript build tooling (e.g. `electron`, `electron-builder`) under their respective npm licenses (mostly MIT). These are not redistributed as application logic in the same way as the Python runtime.

---

## 4. Trademarks

Names such as **Parakeet**, **Qwen**, **Gemma**, **Bonsai**, **Mistral**, **Ministral**, **Inkling**, **pyannote**, **Speakrs**, **Hugging Face**, **Electron**, **NVIDIA**, and **CUDA** are trademarks of their respective owners. AvaNevis uses them only to describe compatible components and does not claim endorsement.

---

## 5. Copyleft compliance (ffmpeg and soxr)

If you distribute AvaNevis installers that bundle ffmpeg:

1. Include this file (or the copy installed to `resources/legal/`).
2. Include [legal/ffmpeg-SOURCE-OFFER.txt](legal/ffmpeg-SOURCE-OFFER.txt) and [legal/FFMPEG-COMPLIANCE.json](legal/FFMPEG-COMPLIANCE.json).
3. On [GitHub Releases](https://github.com/AmirArshad/ava-nevis/releases), attach **`ffmpeg-8.1.2.tar.xz`** (official FFmpeg source, SHA-256 pinned in `build/download-manifest.js`) on the **same page** as the Windows, macOS, and Linux installers. CI runs `node scripts/stage-release-legal-assets.js` when publishing a version tag.
4. Mention FFmpeg in release notes (see `docs/development/RELEASE_FFMPEG_NOTICE.md`).
5. Honor GPLv3 obligations for the specific ffmpeg build you ship (license text, source offer, and any notices from the third-party binary archive).

If you distribute AvaNevis installers, they also bundle soxr (LGPL-2.1-or-later). Include [legal/soxr-SOURCE-OFFER.txt](legal/soxr-SOURCE-OFFER.txt), which gives the exact public source of the shipped soxr and the libsoxr it contains, and keep the licence texts in `soxr-1.2.0.dist-info/licenses/`.

Installers intentionally omit the full ffmpeg source tarball to save size; the release page is the canonical source distribution channel for AvaNevis builds produced by this repository.

---

## 6. Questions

For license questions about AvaNevis itself, open a GitHub Discussion or Issue on the project repository. For legal advice about your specific distribution, consult a qualified attorney.

*Last updated for AvaNevis 0.5.x.*
