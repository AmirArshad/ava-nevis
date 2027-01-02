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
| [adm-zip](https://github.com/cthackers/adm-zip) (`0.6.3`) | Safe ZIP archive inspection and extraction | MIT | Bundled inside `app.asar` |
| [Node.js](https://nodejs.org/) (`24.24.0`) | Runs the helper of v0.6.0 until all of it is Rust. Not in the Electron app | MIT, with the libraries in it under their own licences | Unchanged on Windows and Linux, signed again on macOS. The full text lies beside the program, `node/LICENSE` |
| [marked](https://marked.js.org/) (`18.4.5`) | Offline Markdown parsing for Chat responses and release notes | MIT | Bundled inside `app.asar` |
| [DOMPurify](https://github.com/cure53/DOMPurify) (`3.5.2`) | HTML sanitization for rendered Markdown | Apache-2.0 (or MPL-2.0) | Bundled inside `app.asar` |
| [Cascadia Mono](https://github.com/microsoft/cascadia-code) (`v2407.24`) | Monospaced typeface of the app | SIL Open Font License 1.1 | Copyright (c) 2019 - Present, Microsoft Corporation, with Reserved Font Name Cascadia Code. Bundled inside `app.asar`, unchanged: upright SHA-256 `7d4986a68fbbd674c90cdd8cd5d4a28c698640d3472572b006d2978006049799`, italic SHA-256 `c00f68dbd1b860cd5634e7c446d6fe68fd7f64e18ce3eb8ef7e52cd27f27116a`. See [legal/cascadia-mono-LICENSE.txt](legal/cascadia-mono-LICENSE.txt) and [legal/CASCADIA-MONO.json](legal/CASCADIA-MONO.json). The program from 0.6.0 on has two files made from the upright one, each **changed** to one fixed weight (400 and 600): [native/app/fonts/CASCADIA-MONO.json](native/app/fonts/CASCADIA-MONO.json) |
| [Vazirmatn](https://github.com/rastikerdar/vazirmatn) (`v33.003`) | Typeface of the app for text in Arabic script | SIL Open Font License 1.1 | Copyright 2015 The Vazirmatn Project Authors (https://github.com/rastikerdar/vazirmatn). Bundled inside `app.asar`, unchanged: variable font SHA-256 `696249a2c74b39ffdef55de4df2809c5b639d3ff80d618d8160a095d2fd49dca`. See [legal/vazirmatn-LICENSE.txt](legal/vazirmatn-LICENSE.txt) and [legal/VAZIRMATN.json](legal/VAZIRMATN.json). The program from 0.6.0 on has two files made from it, each **changed** to one fixed weight (400 and 600): [native/app/fonts/VAZIRMATN.json](native/app/fonts/VAZIRMATN.json) |
| [Python](https://www.python.org/) | Embedded / standalone runtime in installer | PSF License | See python.org license page |
| OpenSSL 3, bzip2, Expat, libffi, liblzma, mpdecimal, SQLite, zlib, and on Linux libedit, ncurses, libuuid and Berkeley DB | Libraries inside the bundled Python 3.14 runtime | Apache-2.0 / BSD / MIT / public domain / Sleepycat and others | See [legal/python-runtime-LICENSES.txt](legal/python-runtime-LICENSES.txt) |
| [Zstandard](https://github.com/facebook/zstd) | Compression library inside the bundled Python 3.14 runtime | BSD-3-Clause | See [legal/zstandard-LICENSE.txt](legal/zstandard-LICENSE.txt) |
| [Microsoft Visual C++ runtime](https://learn.microsoft.com/en-us/visualstudio/releases/2022/redistribution) | Windows x64 native dependencies | Microsoft Visual Studio license terms | App-local release DLLs from the Python distribution and Visual Studio 2022 VC143 CRT redistributable |
| [ffmpeg](https://ffmpeg.org/) | Opus compression after recording | **GPLv3** (typical third-party builds) | See [legal/ffmpeg-SOURCE-OFFER.txt](legal/ffmpeg-SOURCE-OFFER.txt) and [legal/FFMPEG-COMPLIANCE.json](legal/FFMPEG-COMPLIANCE.json). Windows: gyan.dev essentials build. macOS: shaka-project/static-ffmpeg-binaries arm64 static build. Linux (when packaged): shaka-project `ffmpeg-linux-x64` static build. Windows builds may include `legal/ffmpeg-upstream-*` copied from the gyan.dev archive. |
| Python packages in `requirements-*-build.txt` | Recording, transcription, HF downloads | Mostly MIT / BSD / Apache-2.0; some MPL-2.0 and LGPL | Complete list below |
| macOS `audiocapture-helper` (Swift) | Desktop audio capture | Same as AvaNevis (MIT) unless otherwise noted in `swift/` | |
| `speakrs-cli` | Token-free speaker-identification engine (optional add-on) | Apache-2.0 | Built from `native/speakrs-cli` (Speakrs 0.8.1) and bundled under `Resources/bin/`. Pinned native model files are explicit setup-time downloads. |
| `tinyasr-cli` with [TinyASR](https://github.com/dkaraush/tinyasr) | Speech to text for languages the other engines lack or know less well | Apache-2.0; the Rust standard library built into it MIT and others | Built from `native/tinyasr-cli` and the unchanged source of TinyASR at commit `c2e03f26442ab2e4b9e14c3919a85eede2f86d84`, and bundled under `Resources/bin/`. See [legal/tinyasr/TinyASR-LICENSE.txt](legal/tinyasr/TinyASR-LICENSE.txt) and [legal/tinyasr/rust-LICENSES.txt](legal/tinyasr/rust-LICENSES.txt). The models are explicit setup-time downloads |

### Bundled npm packages

`electron-updater`, `adm-zip`, `marked` and `DOMPurify` are in the table above. They bring these
packages, which are inside `app.asar` too. Unless a row says otherwise, the licence text is in the
package's own folder there.

| Package | License | Notes |
|---------|---------|-------|
| argparse `2.0.1` | Python-2.0 | |
| builder-util-runtime `9.7.1` | MIT | |
| debug `4.4.3` | MIT | |
| fs-extra `10.1.0` | MIT | |
| graceful-fs `4.2.11` | ISC | |
| js-yaml `4.3.3` | MIT | |
| jsonfile `6.2.1` | MIT | |
| lazy-val `1.0.5` | MIT | By Vladimir Krivosheev. The package names its licence and holds no licence text |
| lodash.escaperegexp `4.1.2` | MIT | |
| lodash.isequal `4.5.0` | MIT | |
| ms `2.1.3` | MIT | |
| sax `1.8.1` | BlueOak-1.0.0 | |
| semver `7.8.6` | ISC | |
| tiny-typed-emitter `2.1.0` | MIT | |
| @types/trusted-types `2.0.7` | MIT | Optional part of DOMPurify, type descriptions only |
| universalify `2.0.1` | MIT | |

### Bundled Python packages

Every Python package in the installers, by licence. The licence of each was read in the wheel that
is pinned. Unless a row says otherwise, the licence text is in the installed app, in the package's
own `.dist-info` folder or in the package itself.

| Package | License | Notes |
|---------|---------|-------|
| annotated-doc, annotated-types, anyio, charset-normalizer, dacite, filelock, h11, markdown-it-py, mdurl, mlx, mlx-metal, narwhals, onnx-asr, platformdirs, pulsectl, pydantic, pydantic-core, pyyaml, rich, truststore, typer, typing-inspection, urllib3 | MIT | pulsectl: Linux. filelock, anyio, h11, pyyaml and truststore: every system. onnx-asr: Windows and Linux. The rest: macOS |
| onnxruntime (`1.32.0`, Windows/Linux base Python & VAD) | MIT | Copyright (c) Microsoft Corporation. The licences of the code inside it are in `onnxruntime/ThirdPartyNotices.txt` |
| sounddevice (macOS) | MIT | Contains the PortAudio library (MIT, Copyright (c) 1999-2006 Ross Bencina and Phil Burk): [legal/portaudio-LICENSE.txt](legal/portaudio-LICENSE.txt) |
| pyaudiowpatch (Windows) | Apache-2.0 | Copyright (c) 2022 S0D3S. Contains PortAudio: [legal/portaudio-LICENSE.txt](legal/portaudio-LICENSE.txt) |
| cffi (macOS and Linux) | MIT-0 | |
| click, cloudpickle, colorama, fsspec, httpcore2, idna, joblib, lazy-loader, pooch, protobuf, pycparser, soundcard, threadpoolctl | BSD-3-Clause | protobuf: Copyright 2008 Google Inc. |
| httpx2 | BSD-3-Clause AND MIT | The MIT parts are Copyright (c) 2022 Florimond Manca and Copyright (c) 2021 François Voron; their texts are in `httpx2/_sse.py` and `httpx2/websockets/__init__.py` |
| numpy (`2.5.5`) | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 | On Windows and Linux it also contains OpenBLAS (BSD-3-Clause), LAPACK (BSD-3-Clause-Open-MPI) and the GCC runtime library libgfortran (GPL-3.0-or-later WITH GCC-exception-3.1). The texts are in `numpy-2.5.5.dist-info/licenses/` |
| scipy (`1.18.1`, macOS) | BSD-3-Clause | Also contains the GCC runtime libraries libgfortran and libgcc (GPL-3.0-or-later WITH GCC-exception-3.1) and libquadmath (**LGPL-2.1-or-later**). Source: [legal/soundfile-SOURCE-OFFER.txt](legal/soundfile-SOURCE-OFFER.txt) |
| scikit-learn (macOS) | BSD-3-Clause | Also contains the LLVM OpenMP runtime `libomp.dylib`; its text is in the package's `COPYING` |
| soundfile (`0.14.0`, macOS) | BSD-3-Clause | Contains libsndfile `1.2.2` (**LGPL-2.1-or-later**), LAME `3.100` (**LGPL-2.0-or-later**), mpg123 `1.32.3` (**LGPL-2.1**), and libogg, libvorbis, libFLAC and libopus (BSD-3-Clause). Source offer: [legal/soundfile-SOURCE-OFFER.txt](legal/soundfile-SOURCE-OFFER.txt) |
| [soxr](https://github.com/dofuuz/python-soxr) (`1.2.0`, all platforms; its extension module statically contains the SoX Resampler library libsoxr `0.1.3` and PFFFT) | **LGPL-2.1-or-later** (PFFFT: FFTPACK BSD-style licence) | Source offer: [legal/soxr-SOURCE-OFFER.txt](legal/soxr-SOURCE-OFFER.txt). The licence texts ship in the bundled `soxr-1.2.0.dist-info/licenses/`. |
| decorator, numba, pygments (macOS) | BSD-2-Clause | numba also has `LICENSES.third-party` |
| llvmlite (macOS) | BSD-2-Clause AND Apache-2.0 WITH LLVM-exception | Contains LLVM |
| flatbuffers, hf-xet, huggingface-hub, msgpack, parakeet-mlx (`0.8.2`), requests | Apache-2.0 | requests: Copyright 2019 Kenneth Reitz |
| packaging | Apache-2.0 OR BSD-2-Clause | Copyright (c) Donald Stufft and individual contributors |
| certifi | MPL-2.0 | Unchanged. Source: [python-certifi](https://github.com/certifi/python-certifi) and its wheel, which is plain source |
| tqdm | MPL-2.0 AND MIT | Unchanged. Source: [tqdm](https://github.com/tqdm/tqdm) and its wheel, which is plain source |
| librosa, shellingham (macOS) | ISC | |
| typing-extensions | PSF-2.0 | |

Full pinned versions: `requirements-windows-build.txt`, `requirements-macos-build.txt`, `requirements-linux-build.txt`, and bundled Parakeet base runtime locks (`build/parakeet/{windows-cpu,linux-cpu,macos-metal}.lock.json`). A generated table of bundled pins lives in [legal/PYTHON-BUNDLED-PACKAGES.md](legal/PYTHON-BUNDLED-PACKAGES.md) (refresh with `npm run legal:sbom`).

---

## 2. Downloaded at runtime (not shipped in the installer)

Users download these artifacts on first use or during explicit setup in Settings.

### Transcription — NVIDIA Parakeet

| Item | License | Source |
|------|---------|--------|
| NVIDIA Parakeet (`parakeet-tdt-0.6b-v3`, legacy `parakeet-tdt-0.6b-v2`) | **CC BY 4.0** | [nvidia/parakeet-tdt-0.6b-v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) |
| Windows / Linux CUDA (`fp32`) & CPU (`int8`) ONNX weights | **CC BY 4.0** (converted weights) | [`istupakov/parakeet-tdt-0.6b-v3-onnx`](https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx) via `onnx-asr` |
| macOS Apple Silicon MLX weights | **CC BY 4.0** (converted weights) | [`mlx-community/parakeet-tdt-0.6b-v3`](https://huggingface.co/mlx-community/parakeet-tdt-0.6b-v3) via `parakeet-mlx` (`0.8.2`) |
| Silero VAD ONNX | MIT | [`istupakov/silero-vad-onnx`](https://huggingface.co/istupakov/silero-vad-onnx) |
| Parakeet GPU runtime: `onnxruntime-gpu` 1.32.0 (CUDA 13 build), downloaded only on explicit Windows / Linux GPU setup | MIT; Copyright (c) Microsoft Corporation | [PyPI](https://pypi.org/project/onnxruntime-gpu/1.32.0/) |
| Parakeet GPU runtime: NVIDIA CUDA 13.5 wheels (`nvidia-cublas` 13.11.0.59, `nvidia-cuda-runtime` 13.5.76, `nvidia-cuda-nvrtc` / `nvidia-nvjitlink` 13.5.79, `nvidia-cufft` 12.5.0.65, `nvidia-curand` 10.4.5.76) and `nvidia-cudnn-cu13` 9.29.0.40, same explicit setup | NVIDIA proprietary licenses shipped in each wheel ([CUDA Toolkit EULA](https://docs.nvidia.com/cuda/eula/index.html), [cuDNN SLA](https://docs.nvidia.com/deeplearning/cudnn/latest/reference/eula.html)) | [PyPI](https://pypi.org/project/nvidia-cudnn-cu13/9.29.0.40/); exact URLs and SHA-256 in `build/parakeet/{linux,windows}-cuda.lock.json` |
| Python packages of the Parakeet GPU runtime, same explicit setup: `coloredlogs` 15.0.1 and `humanfriendly` 10.1 (Copyright (c) Peter Odding) | MIT | [coloredlogs](https://pypi.org/project/coloredlogs/15.0.1/), [humanfriendly](https://pypi.org/project/humanfriendly/10.1/) |
| `mpmath` 1.3.0 (Copyright (c) 2005-2021 Fredrik Johansson and mpmath contributors); `protobuf` 7.37.1 (Copyright 2008 Google Inc.) | BSD-3-Clause | [mpmath](https://pypi.org/project/mpmath/1.3.0/), [protobuf](https://pypi.org/project/protobuf/7.37.1/) |
| `pyreadline3` 3.5.4, Windows only (Copyright (c) 2020 Bassem Girgis, 2006-2020 Jørgen Stenarson, 2003-2006 Gary Bishop and Jack Trainor) | BSD-3-Clause | [PyPI](https://pypi.org/project/pyreadline3/3.5.4/) |
| `sympy` 1.14.0 (Copyright (c) SymPy Development Team) | BSD-3-Clause; `sympy/parsing/latex` MIT, Copyright 2016 latex2sympy | [PyPI](https://pypi.org/project/sympy/1.14.0/) |
| `flatbuffers` 26.12.11 | Apache-2.0 | [PyPI](https://pypi.org/project/flatbuffers/26.12.11/) |
| `packaging` 26.4 | Apache-2.0 OR BSD-2-Clause | [PyPI](https://pypi.org/project/packaging/26.4/) |
| `numpy` 2.5.5, `onnx-asr` 0.12.0 | As in section 1 | [numpy](https://pypi.org/project/numpy/2.5.5/), [onnx-asr](https://pypi.org/project/onnx-asr/0.12.0/) |

The Microsoft Store package is different: it already contains this Parakeet GPU runtime and the `llama.cpp` runtime below, without the NVIDIA libraries, and carries their licence texts.

**Attribution (CC BY 4.0):** When using Parakeet transcription, credit the model, for example:  
*Transcription uses NVIDIA Parakeet ([nvidia/parakeet-tdt-0.6b-v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3), CC BY 4.0).*

AvaNevis downloads the Parakeet and Silero VAD files from its own unmodified copies under [`avanevis`](https://huggingface.co/avanevis) on Hugging Face, or from the sources above if a copy is unavailable.

### Transcription — Qwen3-ASR (optional)

| Item | License | Source |
|------|---------|--------|
| Qwen3-ASR (`Qwen/Qwen3-ASR-0.6B`, `Qwen/Qwen3-ASR-1.7B`) | **Apache-2.0** | [Qwen/Qwen3-ASR-0.6B](https://huggingface.co/Qwen/Qwen3-ASR-0.6B), [Qwen/Qwen3-ASR-1.7B](https://huggingface.co/Qwen/Qwen3-ASR-1.7B) |
| GGUF weights (`qwen3-asr-0.6b-q8_0.gguf`, `qwen3-asr-1.7b-q4_k.gguf`) | **Apache-2.0** | [`cstr/qwen3-asr-0.6b-GGUF`](https://huggingface.co/cstr/qwen3-asr-0.6b-GGUF), [`cstr/qwen3-asr-1.7b-GGUF`](https://huggingface.co/cstr/qwen3-asr-1.7b-GGUF); mirrored under [`avanevis/qwen3-asr-0.6b-gguf`](https://huggingface.co/avanevis/qwen3-asr-0.6b-gguf) and [`avanevis/qwen3-asr-1.7b-gguf`](https://huggingface.co/avanevis/qwen3-asr-1.7b-gguf) |
| CrispASR GGML runtime (`v0.8.61`, downloaded only on explicit Direct setup) | **MIT** | [CrispStrobe/CrispASR](https://github.com/CrispStrobe/CrispASR/releases/tag/v0.8.61); exact archive URLs and SHA-256 in `build/qwen3-asr/qwen3-asr-models.lock.json` |

### Transcription — TinyASR (optional)

| Item | License | Source |
|------|---------|--------|
| TinyASR models, one small file for each language or a few | **Apache-2.0** | [`TelegramMessenger/TinyASR`](https://huggingface.co/TelegramMessenger/TinyASR); sizes and SHA-256 in `build/tinyasr/tinyasr-models.lock.json` |
| Silero VAD v5 ONNX beside them | MIT; Copyright (c) 2020-present Silero Team | [snakers4/silero-vad](https://github.com/snakers4/silero-vad); see [legal/tinyasr/silero-vad-LICENSE.txt](legal/tinyasr/silero-vad-LICENSE.txt) |
| Language detector `tinylid.bin` beside them, built by the makers of TinyASR on the encoder of OpenAI's Whisper tiny | **Apache-2.0**; Whisper MIT, Copyright (c) 2022 OpenAI | [`TelegramMessenger/TinyASR`](https://huggingface.co/TelegramMessenger/TinyASR), [openai/whisper](https://github.com/openai/whisper); see [legal/tinyasr/TinyASR-LICENSE.txt](legal/tinyasr/TinyASR-LICENSE.txt) and [legal/tinyasr/whisper-LICENSE.txt](legal/tinyasr/whisper-LICENSE.txt) |

AvaNevis downloads these files unchanged and unpacks them.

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
| Prism ML Bonsai 2 (`9B` `Q2_0`) and Bonsai 2.5 (`27B` `Q2_0`) GGUF weights | **Apache-2.0** | [prism-ml/Ternary-Bonsai-2-9B-gguf](https://huggingface.co/prism-ml/Ternary-Bonsai-2-9B-gguf), [prism-ml/Ternary-Bonsai-2.5-27B-GGUF](https://huggingface.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF) (Copyright 2026-present Prism ML, Inc.; built from `Qwen/Qwen3.8-27B`, Copyright 2026 Alibaba Cloud, Apache-2.0; “Created using Bonsai by Prism ML”. Bonsai 2 9B is built from `Qwen/Qwen3.5-9B`, Copyright 2026 Alibaba Cloud, Apache-2.0. Each repository has a `NOTICE.txt`) |
| Mistral AI Ministral 3 14B GGUF weights | **Apache-2.0**. The model card adds: “You must not use this model in a manner that infringes, misappropriates, or otherwise violates any third party’s rights, including intellectual property rights.” | [`unsloth/Ministral-3-14B-Instruct-2512-GGUF`](https://huggingface.co/unsloth/Ministral-3-14B-Instruct-2512-GGUF) |
| Inkling 2 Mini GGUF weights (where supported) | **Apache-2.0**, with the maker's [Model Acceptable Use Policy](https://thinkingmachines.ai/model-acceptable-use-policy/) | [ggml-org/Inkling-2-Mini-GGUF](https://huggingface.co/ggml-org/Inkling-2-Mini-GGUF), which states no licence of its own; licence and policy are those of the maker's model, [thinkingmachines/Inkling-2-Mini](https://huggingface.co/thinkingmachines/Inkling-2-Mini) |
| [llama.cpp](https://github.com/ggml-org/llama.cpp) runtime binaries | MIT | Direct setup downloads binaries from pinned GitHub releases. MSIX bundles the trimmed Windows CUDA 13.5 build and uses user-installed NVIDIA libraries. Official `b13368` (`ggml-org/llama.cpp`) CUDA 13.5 (Windows/Linux) and Metal (macOS) are the default across all catalog models (Qwen3.5, Gemma 4, Bonsai 2 9B, Bonsai 2.5 27B, Ministral 3 14B, Qwen 3.8 27B, Qwen 4 35B-A3B, and Inkling 2 Mini); earlier builds (`b13171` CUDA 13.5 and Metal from v0.5.1, `b13023` CUDA 13.5 and Metal from v0.5.0, and the pre-H-6 `b13023` CUDA 12, `b12631`, and `b9173`/`v0.3.0`) remain pinned only for legacy-install continuity until Repair. |
| LLVM OpenMP runtime (`libomp.dll`) inside the Windows `llama.cpp` archives | Apache-2.0 WITH LLVM-exception | Its text, `LICENSE-LLVM-OpenMP`, is in the archive and in the installed runtime folder. The archive has no copy of llama.cpp's own MIT text, so every installer carries [legal/llama.cpp-LICENSE.txt](legal/llama.cpp-LICENSE.txt) (Copyright (c) 2023-2026 The ggml authors) |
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

## 5. Copyleft compliance (ffmpeg, soxr, soundfile and SciPy)

If you distribute AvaNevis installers that bundle ffmpeg:

1. Include this file (or the copy installed to `resources/legal/`).
2. Include [legal/ffmpeg-SOURCE-OFFER.txt](legal/ffmpeg-SOURCE-OFFER.txt) and [legal/FFMPEG-COMPLIANCE.json](legal/FFMPEG-COMPLIANCE.json).
3. On [GitHub Releases](https://github.com/AmirArshad/ava-nevis/releases), attach **`ffmpeg-8.1.2.tar.xz`** (official FFmpeg source, SHA-256 pinned in `build/download-manifest.js`) on the **same page** as the Windows, macOS, and Linux installers. CI runs `node scripts/stage-release-legal-assets.js` when publishing a version tag.
4. Mention FFmpeg in release notes (see `docs/development/RELEASE_FFMPEG_NOTICE.md`).
5. Honor GPLv3 obligations for the specific ffmpeg build you ship (license text, source offer, and any notices from the third-party binary archive).

If you distribute AvaNevis installers, they also bundle soxr (LGPL-2.1-or-later). Include [legal/soxr-SOURCE-OFFER.txt](legal/soxr-SOURCE-OFFER.txt), which gives the exact public source of the shipped soxr and the libsoxr it contains, and keep the licence texts in `soxr-1.2.0.dist-info/licenses/`.

The macOS installers also bundle soundfile and SciPy, which contain LGPL libraries. Include [legal/soundfile-SOURCE-OFFER.txt](legal/soundfile-SOURCE-OFFER.txt), which gives the public source of each, and keep the licence texts it names.

Installers intentionally omit the full ffmpeg source tarball to save size; the release page is the canonical source distribution channel for AvaNevis builds produced by this repository.

---

## 6. Questions

For license questions about AvaNevis itself, open a GitHub Discussion or Issue on the project repository. For legal advice about your specific distribution, consult a qualified attorney.

*Last updated for AvaNevis 0.5.x.*
