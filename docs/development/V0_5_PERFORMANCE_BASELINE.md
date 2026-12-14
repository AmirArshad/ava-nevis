# AvaNevis v0.5.0 Performance Baseline (Workstream B — Measure First)

> **Scope:** The original Linux Whisper baseline was recorded at `70f9dea` using disposable profiles and a read-only model cache copy outside the repo. Later sections record reruns with their own revisions, platforms and measurement protocols.

---

## Current Parakeet v3 harness

From this checkout, run `npm ci` and build the unpacked app for your platform. The harness checks the packaged setup UI before launching it.

```sh
node scripts/benchmarks/v0_5_performance_baseline.js --output-dir <directory-outside-the-repo> --suite all
```

Use `--modes cpu` or `--modes cuda` on Windows and Linux, or `--modes mps` on Apple Silicon. The E2E suite downloads Parakeet v3 artifacts into disposable profiles before timing. **Host prerequisites:** on macOS, ensure microphone permission is granted to the desktop session (otherwise empty-input device discovery can open a modal `confirm()` dialog during startup); on Windows Store (MSIX) builds with `--modes cuda`, ensure a verified system CUDA 13 Toolkit and cuDNN 9 for CUDA 13 are installed (`CUDA_PATH`/`CUDNN_PATH` are forwarded to the isolated profile). The command and measurements in §1 below document the original baseline at its recorded revision.

## 1. Measurement Protocol & Reproducible Command

### 1.1 Harness & Isolation Rules
- **Orchestrator:** `scripts/benchmarks/v0_5_performance_baseline.js` (requires Node built-in `fetch` + `WebSocket`; zero external npm dependencies).
- **Python stage-breakdown worker:** `scripts/benchmarks/whisper_baseline_worker.py` (invokes unmodified production `TranscriberService` in `backend/transcription/faster_whisper_transcriber.py`).
- **Path & profile isolation:**
  - `--output-dir` is enforced strictly outside the git repository root and outside `~/.config/avanevis` / `~/.cache/huggingface` via `fs.realpathSync` (`validateOutputDirOutsideRepo`).
  - Each Electron trial uses a fresh `--user-data-dir`, isolated `HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, and a read-only copy of `models--Systran--faster-whisper-small` (`0444`/`0555` permissions, writable `.locks` parent).
  - Offline/telemetry flags enforced on every Electron and Python child: `HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, `HF_HUB_DISABLE_XET=1`, `AVANEVIS_TRANSCRIPTION_LOCAL_FILES_ONLY=1`, `AVANEVIS_PACKAGED=1`, `PYTHONNOUSERSITE=1`, `PYTHONDONTWRITEBYTECODE=1`, `ORT_DISABLE_TELEMETRY=1`, `ORT_RUNNING_UNIT_TESTS=1`, `HF_TOKEN_PATH=/dev/null`, and cleared `HF_TOKEN` / `HUGGINGFACE_HUB_TOKEN` / ambient `LD_LIBRARY_PATH`.
  - For CUDA 12 trials, pinned wheels from `LINUX_CUDA12_RUNTIME_CATALOG` (`nvidia-cublas-cu12==12.9.2.10` and `nvidia-cudnn-cu12==9.22.0.52`) are SHA-256-verified and extracted via AvaNevis's stdlib-`zipfile` extractor (`buildLinuxCudaOfflineInstallArgs`, zero `pip`), then checked with `verifyLinuxCudaRuntimeIntegrity` (`13/13` `.so` SHA-256s) and staged into the trial's isolated `<userData>/ai-addons/cuda/python` (Electron E2E) or passed via `buildManagedLinuxCudaLibraryPath` (Python worker).

### 1.2 Exact Reproducible Command
Run from the repository root against the packaged Linux build (`dist/linux-unpacked/`), pointing `--output-dir` to a clean directory outside git:

```bash
node scripts/benchmarks/v0_5_performance_baseline.js \
  --output-dir /tmp/avanevis-perf-run \
  --trials 3 \
  --suite all \
  --hf-source <PATH_TO_LOCAL_HF_HUB>/models--Systran--faster-whisper-small \
  --cuda-wheelhouse <PATH_TO_VERIFIED_CUDA12_WHEELHOUSE>
```

After inspecting `/tmp/avanevis-perf-run/v0_5_performance_baseline_report.json`, restore write bits on the read-only HF cache copy and remove the temporary directory:

```bash
chmod -R u+w /tmp/avanevis-perf-run && rm -rf /tmp/avanevis-perf-run
```

---

## 2. Environment, Runtime & Fixture Snapshot

### 2.1 Host & Runtime Environment

| Property | Measured Value |
|---|---|
| **OS / Kernel** | CachyOS Linux x86_64 (`rolling`), Linux `7.3.8-1-cachyos` |
| **CPU** | AMD Ryzen 7 9850X3D 8-Core Processor (`8` cores / `16` logical threads) |
| **CPU Power / Scaling** | `scaling_governor=powersave`, `energy_performance_preference=balance_performance`, ACPI `platform_profile=unavailable` |
| **System RAM** | `32,784,244,736` bytes (`30.53 GiB` / `32.78 GB`) |
| **GPU / Driver** | NVIDIA GeForce RTX 4070 (`12,282 MiB` VRAM), Driver `620.85.02` |
| **OS Page Cache State** | Not dropped (`drop_caches` requires root); profiles/caches are clean per trial, but packaged Electron/Python binaries and model weights benefit from warm OS page cache across trials |
| **Git Commit** | `70f9dea8df135d15502adada46a2af48077ce5bf` (`70f9dea`) |
| **App / Electron / Node** | AvaNevis `0.4.1`, Electron `46.0.0-alpha.15`, Node `v26.14.0` |
| **Bundled Python Stack** | CPython `3.13.18`, `faster-whisper==1.2.1`, `ctranslate2==4.9.2` (`dist/linux-unpacked/resources/python/bin/python3`) |
| **Bundled FFmpeg** | `ffmpeg version n8.1.2` (`dist/linux-unpacked/resources/ffmpeg/ffmpeg`) |

### 2.2 Staged Model & CUDA 12 Artifacts

- **Whisper `small` (`models--Systran--faster-whisper-small`, snapshot `536b0662742c02347bc0e980a01041f333bce120`):**
  - `config.json`: `2,370` bytes, SHA-256 `b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828`
  - `model.bin`: `483,546,902` bytes, SHA-256 `3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671`
  - `tokenizer.json`: `2,203,239` bytes, SHA-256 `fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab`
  - `vocabulary.txt`: `459,861` bytes, SHA-256 `34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913`
- **Linux CUDA 12 Runtime (`LINUX_CUDA12_RUNTIME_CATALOG`, `13` verified `.so` files):**
  - `nvidia-cublas-cu12==12.9.2.10`: `581,240,110` bytes, SHA-256 `e4f53a8ca8c5d6e8c492d0d0a3d565ecb59a751b19cfdaa4f6da0ab2104c1702`
  - `nvidia-cudnn-cu12==9.22.0.52`: `718,382,818` bytes, SHA-256 `391b9a7ee6386daaca7f8dca41e83c2c99f760c9581a0400755e87b4287b8847`

### 2.3 Deterministic Speech Fixtures (Generated Outside Git)

Looped from `tests/fixtures/speakrs-two-speaker-16k.wav` (`455,230` bytes, SHA-256 `1eed9687badcdd0d554638c8229fdb48d5c80e21ed1393c3bb5621f0c83bd998`) via bundled `ffmpeg` (`-ar 16000 -ac 1 -c:a pcm_s16le`):

| Fixture ID | Duration | Exact Bytes | PCM Data Bytes | Format | SHA-256 |
|---|---:|---:|---:|---|---|
| `5m` | `300,000 ms` (`300 s`) | `9,600,078` | `9,600,000` | 16 kHz, 1 ch, PCM S16LE WAV | `3568dfec36f7bd25a0a2b4be0f42fc8499a452626efb2d03e6367a79536bdf67` |
| `15m` | `900,000 ms` (`900 s`) | `28,800,078` | `28,800,000` | 16 kHz, 1 ch, PCM S16LE WAV | `8fb12b2b409edb6e5aab794f048c293113c01fdaf821513e53ae3eb1130eca53` |

---

## 3. Summary Across Platforms & Target Coverage

| Platform / Hardware Profile | Cold Start (Interactive) | E2E 5m TTFT (CPU / GPU) | 5m `small` RTF (CPU / GPU) | 15m `small` RTF (CPU / GPU) | Status |
|---|---|---|---|---|---|
| **Linux x86_64 (CachyOS, Ryzen 7 9850X3D 8C/16T, RTX 4070 12 GiB)** | **`347.2 ms`** (`[341.8–348.3]`) | **`118.72 s`** / **`27.06 s`** | **`0.395`** (`2.53x`) / **`0.085`** (`11.78x`) | **`0.429`** (`2.33x`) / **`0.081`** (`12.39x`) | **Measured (this document)** |
| **Windows 11 x64 CPU-only VM** | *Pending* | *Pending* | *Pending* | *Pending* | *Pending dedicated Windows CPU-only VM session* |
| **macOS `arm64` (Apple M4 Pro, 14C, 48 GiB unified RAM)** | **`622.5 ms`** (`[603.2–776.0]`) | **`30.16 s`** (`mps`, `[29.41–34.61]`) | **`0.130`** (`7.72x`, `mps`) | **`0.122`** (`8.22x`, `mps`) | **Measured (this document, Section 9)** |

> **Coverage Limit:** This Linux host is a fast 8-core/16-thread desktop CPU (`Ryzen 7 9850X3D`) with `32 GB` RAM and an `RTX 4070`. CPU `int8` RTF on lower-core/lower-TDP Windows 11 VMs or laptops will be substantially slower and remains to be measured in the Windows CPU-only session before finalizing Workstream D defaults.

---

## 4. Metric 1 — Electron App Cold Start (`3` Trials)

Launched `dist/linux-unpacked/avanevis --user-data-dir=<fresh> --remote-debugging-port=0` and connected over CDP via Node built-in `fetch` + `WebSocket`.

**Clock-origin caveat:** `devtools_ready_ms` and `renderer_interactive_ms` are measured with Node's monotonic `process.hrtime.bigint()` from `t0` right before `spawn()`. `first_paint_ms`, `first_contentful_paint_ms`, and `app_init_complete_ms` are computed from Chromium's `performance.timeOrigin + entry.startTime - Date.now()` (`t0EpochMs`); both processes share Linux `CLOCK_REALTIME`, with `Date.now()` subject to ~1 ms integer quantization.

### 4.1 Summary (Median & `[Min–Max]`)

| Metric | Median | Range `[Min–Max]` |
|---|---:|---:|
| `devtools_ready_ms` | **`119.7 ms`** | `[114.1–132.5] ms` |
| `renderer_interactive_ms` (DOM complete + `electronAPI` + `#record-btn` + `getSystemInfo()` + `listMeetings()`) | **`347.2 ms`** | `[341.8–348.3] ms` |
| `app_init_complete_ms` (`#loading-screen` hidden + `!isInitializing`) | **`348.0 ms`** | `[343.2–349.5] ms` |
| `first_paint_ms` | **`437.8 ms`** | `[412.9–446.6] ms` |
| `first_contentful_paint_ms` | **`437.8 ms`** | `[412.9–446.6] ms` |
| Idle Electron process-tree `VmRSS` sum (`7` processes) | **`969.8 MiB`** (`1,016,901,632 B`) | `[969.2–972.8] MiB` |
| Idle max single-process `VmHWM` (Electron `main`) | **`326.8 MiB`** (`342,626,304 B`) | `[326.4–326.8] MiB` |

### 4.2 Raw Trials

| Trial | `devtools_ready_ms` | `renderer_interactive_ms` | `app_init_complete_ms` | `first_paint_ms` | `first_contentful_paint_ms` | Idle Tree `VmRSS` | Max Process `VmHWM` |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `114.1` | `341.8` | `343.2` | `446.6` | `446.6` | `969.2 MiB` (`7` procs) | `326.4 MiB` |
| 2 | `132.5` | `347.2` | `348.0` | `437.8` | `437.8` | `972.8 MiB` (`7` procs) | `326.8 MiB` |
| 3 | `119.7` | `348.3` | `349.5` | `412.9` | `412.9` | `969.8 MiB` (`7` procs) | `326.8 MiB` |

*(Per-role idle `VmRSS` in Trial 2: `main` `321.2 MiB`, `gpu` `285.1 MiB`, `renderer` `138.2 MiB`, `utility` `87.3 MiB`, `zygote` ×3 totaling `141.0 MiB`.)*

---

## 5. Metric 2 — End-to-End Time-to-First-Transcript (`5m` Fixture, `3` Trials per Mode)

### 5.1 IPC Entrypoint & Stages Covered
- **IPC entrypoint invoked from live renderer via CDP:** `window.electronAPI.finalizeRecordingTranscription({ audioPath, duration: 300, language: 'en', modelSize: 'small' })` (the production entrypoint used by `transcribeAudio()` in `src/renderer/app.js` after recording stop, with the `5m` WAV pre-staged in `<userData>/recordings/`).
- **Stages measured from `t0` (before IPC call) to transcript visible in `#meeting-transcript`:**
  1. Placeholder `.md` write + `meeting_manager` pending meeting persistence (`addMeetingToHistory`) + `enqueue_ipc_ms` return.
  2. Queue admission (`admitMeetingTranscriptionJob`) + `lookupMeetingById` (`meeting_manager` child) + `resolveGuidedDiarizationStatus`.
  3. On CUDA trials: live `resolveCudaStatusForTranscription()` (`verifyLinuxCudaIntegrityForLiveProbe` loader-dir scan/fingerprinting + `transcription.cuda_probe` Python check).
  4. `runTranscriptionProcess` -> `faster_whisper_transcriber.py` (model load + decode + Markdown & `.captions.json` write).
  5. `commitTranscriptionAttempt` (`meeting_manager` child) + `onTranscriptionQueueState` (`status === 'ready'`).
  6. Renderer switch to History tab (`activateTab('history')`), `loadMeetingHistory()`, `selectMeeting(meetingId)`, and DOM insertion of `.history-transcript-segment` inside `#meeting-transcript`.
- **Streaming caveat:** `faster_whisper_transcriber.py` buffers all segments until decode completes and writes the Markdown transcript at the end rather than streaming partial transcript words to the UI. Consequently, `time_to_first_progress_ms` reflects the first stderr status message forwarded via `onTranscriptionProgress` (`Initializing Whisper transcriber...`), while `time_to_transcript_visible_ms` reflects full-file decode completion + persistence + DOM render.

### 5.2 Summary (Median & `[Min–Max]`)

| Mode | Metric | Median | Range `[Min–Max]` |
|---|---|---:|---:|
| **CPU (`int8`)** | `enqueue_ipc_ms` | **`81.7 ms`** | `[78.8–131.5] ms` |
| **CPU (`int8`)** | `time_to_python_spawn_ms` (first descendant Python PID) | **`50.3 ms`** | `[50.2–50.6] ms` |
| **CPU (`int8`)** | `time_to_transcriber_python_ms` (`faster_whisper_transcriber`) | **`251.9 ms`** | `[251.0–302.0] ms` |
| **CPU (`int8`)** | `time_to_first_progress_ms` (`onTranscriptionProgress`) | **`283.0 ms`** | `[259.4–294.3] ms` |
| **CPU (`int8`)** | `time_to_queue_ready_ms` (`onTranscriptionQueueState` `ready`) | **`118,557.4 ms`** (`118.56 s`) | `[113,274.0–120,437.0] ms` |
| **CPU (`int8`)** | `time_to_transcript_visible_ms` (UI segments rendered) | **`118,717.4 ms`** (`118.72 s`) | `[113,420.1–120,588.4] ms` |
| **CPU (`int8`)** | Combined Electron + Python Peak `VmRSS` (50 ms sampling) | **`2,274.0 MiB`** (`2.22 GiB`) | `[2,270.2–2,276.4] MiB` |
| **CPU (`int8`)** | Peak Electron `VmRSS` / Peak Python `VmRSS` | **`1,046.1 MiB`** / **`1,298.7 MiB`** | `[987.4–1,054.4]` / `[1,297.4–1,299.1] MiB` |
| **CUDA 12 (`float16`)** | `enqueue_ipc_ms` | **`85.7 ms`** | `[83.4–99.6] ms` |
| **CUDA 12 (`float16`)** | `time_to_python_spawn_ms` (first descendant Python PID) | **`50.4 ms`** | `[49.4–50.4] ms` |
| **CUDA 12 (`float16`)** | `time_to_transcriber_python_ms` (`faster_whisper_transcriber`) | **`1,959.3 ms`** | `[1,958.9–1,963.2] ms` |
| **CUDA 12 (`float16`)** | `time_to_first_progress_ms` (`onTranscriptionProgress`) | **`1,951.5 ms`** | `[1,948.6–1,989.2] ms` |
| **CUDA 12 (`float16`)** | `time_to_queue_ready_ms` (`onTranscriptionQueueState` `ready`) | **`26,910.0 ms`** (`26.91 s`) | `[26,898.4–27,111.5] ms` |
| **CUDA 12 (`float16`)** | `time_to_transcript_visible_ms` (UI segments rendered) | **`27,062.2 ms`** (`27.06 s`) | `[27,060.0–27,279.1] ms` |
| **CUDA 12 (`float16`)** | Combined Electron + Python Peak `VmRSS` (50 ms sampling) | **`2,141.9 MiB`** (`2.09 GiB`) | `[2,132.5–2,183.0] MiB` |
| **CUDA 12 (`float16`)** | Peak Electron `VmRSS` / Peak Python `VmRSS` | **`1,089.0 MiB`** / **`1,147.6 MiB`** | `[1,076.1–1,120.6]` / `[1,142.1–1,152.6] MiB` |
| **CUDA 12 (`float16`)** | Peak GPU VRAM (`nvidia-smi` total / delta over desktop baseline) | **`3,098 MiB`** / **`+1,285 MiB`** | `[3,039–3,291]` / `[+1,219–+1,304] MiB` |

*(Note: in CPU Trial 3 (`294.3 ms` vs `302.0 ms`) and CUDA Trials 1 and 3 (`1,951.5 ms` vs `1,958.9 ms` and `1,948.6 ms` vs `1,959.3 ms`), `time_to_first_progress_ms` slightly preceded 50 ms `/proc` sampler detection of `faster_whisper_transcriber` because the first stderr line flushed before the next `/proc` poll tick, combined with the small CDP dispatch offset between Node `t0MonoNs` and renderer `b.t0Perf`.)*

### 5.3 Raw E2E Trials

| Mode | Trial | Enqueue IPC (ms) | First Python (ms) | Transcriber Spawn (ms) | First Progress (ms) | Queue Ready (ms) | Transcript Visible (ms) | Peak Combined RSS | Peak Electron RSS | Peak Python RSS | VRAM Total / Delta | Device / Compute |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| CPU | 1 | `81.7` | `50.6` | `251.9` | `283.0` | `120,437.0` | `120,588.4` | `2,270.2 MiB` | `1,054.4 MiB` | `1,297.4 MiB` | `unavailable` | `cpu` / `int8` |
| CPU | 2 | `78.8` | `50.3` | `251.0` | `259.4` | `113,274.0` | `113,420.1` | `2,276.4 MiB` | `987.4 MiB` | `1,299.1 MiB` | `unavailable` | `cpu` / `int8` |
| CPU | 3 | `131.5` | `50.2` | `302.0` | `294.3` | `118,557.4` | `118,717.4` | `2,274.0 MiB` | `1,046.1 MiB` | `1,298.7 MiB` | `unavailable` | `cpu` / `int8` |
| CUDA | 1 | `83.4` | `50.4` | `1,958.9` | `1,951.5` | `26,910.0` | `27,060.0` | `2,183.0 MiB` | `1,120.6 MiB` | `1,152.6 MiB` | `3,291` / `+1,304 MiB` | `cuda` / `float16` |
| CUDA | 2 | `99.6` | `50.4` | `1,963.2` | `1,989.2` | `27,111.5` | `27,279.1` | `2,141.9 MiB` | `1,089.0 MiB` | `1,147.6 MiB` | `3,098` / `+1,285 MiB` | `cuda` / `float16` |
| CUDA | 3 | `85.7` | `49.4` | `1,959.3` | `1,948.6` | `26,898.4` | `27,062.2` | `2,132.5 MiB` | `1,076.1 MiB` | `1,142.1 MiB` | `3,039` / `+1,219 MiB` | `cuda` / `float16` |

---

## 6. Metric 3 — Whisper `small` CPU `int8` vs Linux CUDA 12 `float16` (`12` Fresh-Process Trials)

Fresh `dist/linux-unpacked/resources/python/bin/python3` process per trial (`3` trials × `5m` & `15m` × `cpu` & `cuda` = `12` trials), calling unmodified `TranscriberService(model_size='small', language='en', device=...)` (`beam_size=5`, `vad_filter=True`, `word_timestamps=True`, `20.0 s` merged chunks).

*Stage note:* In `backend/transcription/faster_whisper_transcriber.py`, `from faster_whisper import WhisperModel` and `import ctranslate2` occur inside `TranscriberService.load_model()` rather than module import; therefore `import_ms` reflects importing `transcription.faster_whisper_transcriber` (`~5–7 ms`), while `model_load_ms` includes importing `faster_whisper` / `ctranslate2` and instantiating `WhisperModel(...)`.

### 6.1 Summary (Median & `[Min–Max]`)

| Fixture & Mode | `import_ms` | `model_load_ms` | `decode_ms` | `fresh_process_wall_ms` | Wall RTF | Realtime Speedup | CPU Time (ms) | Peak Python RSS | VRAM Total / Delta |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| **`5m` (`300 s`) CPU `int8`** | `5.2 ms` `[5.2–5.5]` | `618.2 ms` `[608.6–620.0]` | `117,742.0 ms` `[115,653.9–118,301.2]` | **`118,440.2 ms`** `[116,338.6–118,994.8]` | **`0.395`** `[0.388–0.397]` | **`2.53x`** `[2.52x–2.58x]` | `452,747.5` `[445,406.1–455,017.1]` | **`1,297.5 MiB`** `[1,297.1–1,300.3]` | `unavailable` |
| **`5m` (`300 s`) CUDA 12 `float16`** | `5.3 ms` `[5.0–5.4]` | `559.5 ms` `[550.1–614.6]` | `24,746.1 ms` `[24,720.2–25,326.7]` | **`25,474.3 ms`** `[25,430.2–26,018.8]` | **`0.085`** `[0.085–0.087]` | **`11.78x`** `[11.53x–11.80x]` | `29,368.6` `[29,227.0–29,756.2]` | **`1,153.2 MiB`** `[1,153.1–1,155.4]` | **`3,090`** / **`+1,288 MiB`** `[2,928–3,112]` / `[+1,210–+1,384]` |
| **`15m` (`900 s`) CPU `int8`** | `6.6 ms` `[5.0–7.0]` | `669.7 ms` `[602.5–733.2]` | `385,453.7 ms` `[325,188.9–404,124.1]` | **`386,133.3 ms`** `[325,998.4–404,887.9]` | **`0.429`** `[0.362–0.450]` | **`2.33x`** `[2.22x–2.76x]` | `1,470,903.1` `[1,275,145.7–1,539,148.2]` | **`1,283.8 MiB`** `[1,283.7–1,300.7]` | `unavailable` |
| **`15m` (`900 s`) CUDA 12 `float16`** | `4.9 ms` `[4.9–5.8]` | `534.4 ms` `[531.3–552.6]` | `71,993.6 ms` `[71,369.2–75,169.5]` | **`72,653.7 ms`** `[72,030.2–75,848.4]` | **`0.081`** `[0.080–0.084]` | **`12.39x`** `[11.87x–12.49x]` | `81,981.7` `[81,399.9–86,158.3]` | **`1,248.6 MiB`** `[1,241.8–1,256.5]` | **`2,810`** / **`+1,151 MiB`** `[2,802–2,810]` / `[+1,143–+1,151]` |

*(CUDA 12 `float16` speedup over CPU `int8` on this host: **`4.65x`** on `5m` (`25.47 s` vs `118.44 s`), **`5.31x`** on `15m` (`72.65 s` vs `386.13 s`).)*

### 6.2 Raw Fresh-Process Worker Trials

| Fixture | Mode | Trial | `import_ms` | `model_load_ms` | `decode_ms` | `worker_total_ms` | `fresh_process_wall_ms` | Wall RTF | Realtime | CPU Time (ms) | Peak RSS | VRAM Total / Delta | Segments | Device / Compute |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---|
| `5m` | `cpu` | 1 | `5.5` | `620.0` | `117,742.0` | `118,373.7` | `118,440.2` | `0.395` | `2.53x` | `452,747.5` | `1,297.1 MiB` | `unavailable` | `14` | `cpu` / `int8` |
| `5m` | `cpu` | 2 | `5.2` | `608.6` | `115,653.9` | `116,273.6` | `116,338.6` | `0.388` | `2.58x` | `445,406.1` | `1,300.3 MiB` | `unavailable` | `14` | `cpu` / `int8` |
| `5m` | `cpu` | 3 | `5.2` | `618.2` | `118,301.2` | `118,930.7` | `118,994.8` | `0.397` | `2.52x` | `455,017.1` | `1,297.5 MiB` | `unavailable` | `14` | `cpu` / `int8` |
| `5m` | `cuda` | 1 | `5.4` | `614.6` | `24,720.2` | `25,358.5` | `25,474.3` | `0.085` | `11.78x` | `29,227.0` | `1,153.2 MiB` | `2,928` / `+1,210 MiB` | `14` | `cuda` / `float16` |
| `5m` | `cuda` | 2 | `5.3` | `559.5` | `25,326.7` | `25,909.2` | `26,018.8` | `0.087` | `11.53x` | `29,756.2` | `1,153.1 MiB` | `3,112` / `+1,288 MiB` | `14` | `cuda` / `float16` |
| `5m` | `cuda` | 3 | `5.0` | `550.1` | `24,746.1` | `25,319.1` | `25,430.2` | `0.085` | `11.80x` | `29,368.6` | `1,155.4 MiB` | `3,090` / `+1,384 MiB` | `14` | `cuda` / `float16` |
| `15m` | `cpu` | 1 | `5.0` | `602.5` | `385,453.7` | `386,067.4` | `386,133.3` | `0.429` | `2.33x` | `1,470,903.1` | `1,283.8 MiB` | `unavailable` | `42` | `cpu` / `int8` |
| `15m` | `cpu` | 2 | `7.0` | `669.7` | `404,124.1` | `404,807.6` | `404,887.9` | `0.450` | `2.22x` | `1,539,148.2` | `1,300.7 MiB` | `unavailable` | `42` | `cpu` / `int8` |
| `15m` | `cpu` | 3 | `6.6` | `733.2` | `325,188.9` | `325,934.6` | `325,998.4` | `0.362` | `2.76x` | `1,275,145.7` | `1,283.7 MiB` | `unavailable` | `42` | `cpu` / `int8` |
| `15m` | `cuda` | 1 | `4.9` | `552.6` | `75,169.5` | `75,744.3` | `75,848.4` | `0.084` | `11.87x` | `86,158.3` | `1,241.8 MiB` | `2,802` / `+1,143 MiB` | `42` | `cuda` / `float16` |
| `15m` | `cuda` | 2 | `4.9` | `534.4` | `71,369.2` | `71,925.8` | `72,030.2` | `0.080` | `12.49x` | `81,399.9` | `1,248.6 MiB` | `2,810` / `+1,151 MiB` | `42` | `cuda` / `float16` |
| `15m` | `cuda` | 3 | `5.8` | `531.3` | `71,993.6` | `72,548.7` | `72,653.7` | `0.081` | `12.39x` | `81,981.7` | `1,256.5 MiB` | `2,810` / `+1,151 MiB` | `42` | `cuda` / `float16` |

---

## 7. Single-Model Slot Invariant Verification (`src/main/summary-process-slot.js`)

Verified directly in `src/main/summary-process-slot.js` (unmodified) and `src/main.js`:
1. `createSummaryProcessSlot` maintains a single closure-scoped `owner` reference (`let owner = null;`).
2. `spawnModel(start)` throws `SUMMARY_MODEL_EXIT_UNCONFIRMED` synchronously whenever `owner` is non-null (`if (owner) throw releaseError();`), guaranteeing zero parallel local LLM processes.
3. On process `close`, `owner` is cleared **only** after `isReleased(entry)` confirms the POSIX process group (`kill(-entry.proc.pid, 0)` returns `ESRCH`) or Windows Job object (`checkWindowsJob(entry.jobName)`) has fully exited; `ensureExited()` polls up to `releaseTimeoutMs` (`8000 ms`, escalating to `SIGKILL` on POSIX process group if still alive) before clearing `owner`.
4. `src/main.js` routes every model-bearing summary, History QA, and summary-validation spawn through `spawnSummaryPython` / `spawnSummaryServer` (backed by `summaryProcessSlot.spawnModel`) and calls `await releaseSummaryModel(...)` -> `await summaryProcessSlot.ensureExited()` inside `enqueueGpuResourceActionWithUnload`, `enqueueGpuExclusiveComputeAction`, and `enqueueGpuExclusiveRemovalAction` before any competing transcription, diarization, GPU install/removal, or model switch begins.
5. Automated unit coverage verified in `tests/js/summary-process-slot.test.js` and `tests/js/v0-5-performance-baseline.test.js`.

---

## 8. Evidence-Gated Observations Against Section 6.2 Targets

Evaluating the measured Linux baseline against the Section 6.2 targets (no speculative edits made in this task):

1. **Cold start (`> 3 s` target):** **Passes cleanly with large margin.** Median `devtools_ready_ms` is `119.7 ms`, `renderer_interactive_ms` is `347.2 ms`, `app_init_complete_ms` is `348.0 ms`, and `first_contentful_paint_ms` is `437.8 ms` — well under the `3,000 ms` target. No startup optimisation task is justified on Linux x86_64.
2. **Import & pre-spawn overhead:**
   - Python module import + `WhisperModel` load is compact (`~5.3 ms` module import + `~534–670 ms` `load_model` including `faster_whisper`/`ctranslate2` import).
   - In the E2E CUDA path, there is a **`~1.71 s` delta** between CPU transcriber spawn (`251.9 ms`) and CUDA transcriber spawn (`1,959.3 ms`). This comes from `resolveCudaStatusForTranscription()` running `verifyLinuxCudaIntegrityForLiveProbe` (hashing `~1.95 GB` of `.so` files on the first un-memoized probe in a fresh session) plus spawning `transcription.cuda_probe`. Relative to a `27.06 s` 5m decode (or longer meetings), this is `< 6.5%` and provides fail-closed security/integrity guarantees; no change is warranted unless clean-VM probes show multi-second disk stalls.
3. **Memory footprint / spikes:**
   - Idle Electron process tree uses `~970 MiB` `VmRSS` across `7` processes (`main` `~321 MiB`, `gpu` `~285 MiB`, `renderer` `~138 MiB`, `utility` `~87 MiB`, `zygote` ×3 `~141 MiB`).
   - Combined Electron + Python Peak `VmRSS` during `5m` transcription is **`2.22 GiB`** (`2,274 MiB`) on CPU `int8` and **`2.09 GiB`** (`2,142 MiB`) on CUDA 12 `float16`; standalone Python Peak RSS stays flat between `5m` and `15m` (`~1.13–1.27 GiB` across `1,153–1,298 MiB` medians, no runaway leak with recording length).
   - GPU VRAM delta for Whisper `small` `float16` is **`+1.12–1.35 GiB`** (`+1,143–1,384 MiB`; **`2.74–3.21 GiB`** / `2,802–3,291 MiB` total including desktop compositor baseline).
4. **CPU `small` (`int8`) suitability for Workstream D:**
   - On this `8C/16T` desktop CPU, unmodified `TranscriberService` (`ctranslate2` default `4` intra-op threads, evidenced by `cpu_time_ms / decode_ms ≈ 3.85x` on 5m and `3.82x` on 15m) achieves **`0.395` RTF (`2.53x` real-time)** on `5m` (`~118.4 s`) and **`0.429` RTF (`2.33x` real-time)** on `15m` (`~386.1 s` / `6m 26s`).
   - **Important for Workstream D:** A `15m` recording already takes **~6.4 minutes** with zero partial transcript words streamed to the UI (`time_to_first_progress_ms` only shows initial stderr setup, and the transcript commits at completion). On a 2–4 core CPU-only Windows 11 VM or thin laptop, `15m` CPU `small` `int8` will plausibly take `12–25+` minutes. This directly supports Workstream D's plan: **keep `small` `int8` as default pending Windows CPU-only VM numbers**, and prioritize **calm CPU pacing/progress UX (elapsed/ETA or stage clarity)** plus evaluating `cpu_threads` / decoding settings in Workstream D only once the CPU-only Windows 11 VM baseline is recorded.

---

## 9. macOS Apple Silicon (`arm64`) Baseline Measurements

Recorded on `feat/v0.5.0-macos-qualification` (`47cc0d5`) against the packaged ad-hoc `dist/mac-arm64/AvaNevis.app` using `node scripts/benchmarks/v0_5_performance_baseline.js --output-dir /tmp/avanevis-perf-macos-run --trials 3 --suite all` with isolated temporary `--user-data-dir`, isolated `HOME`, and a read-only copy of `whisper-small-mlx` (leaving `~/Library/Application Support/AvaNevis` and `~/Library/Caches/avanevis` untouched, and deleting `/tmp/avanevis-perf-macos-run` afterward).

### 9.1 macOS Host, Runtime & Staged Model Snapshot

| Property | Measured Value |
|---|---|
| **OS / Build / Kernel** | macOS `26.7.3` (`25G342`), Darwin `25.6.0` (`arm64`) |
| **CPU / GPU** | Apple M4 Pro (`14` logical cores, Apple Silicon Metal/MPS) |
| **Unified RAM** | `51,539,607,552` bytes (`48.00 GiB` / `51.54 GB`) |
| **OS Page Cache State** | Not dropped (`clean-profile` `userData`/MLX cache per trial; warm OS page cache across trials) |
| **Git Commit** | `47cc0d539b985801d4a794de53f3ce7c04167884` (`47cc0d5`) |
| **App / Electron / Node** | AvaNevis `0.4.1`, Electron `46.0.0-beta.1`, Node `v26.14.0` |
| **Bundled Python Stack** | CPython `3.13.18`, `mlx-whisper==0.4.3`, `sounddevice==0.5.6`, `numpy==2.5.5` (`dist/mac-arm64/AvaNevis.app/Contents/Resources/python/bin/python3`) |
| **Bundled FFmpeg** | `ffmpeg version n8.1.2` (`dist/mac-arm64/AvaNevis.app/Contents/Resources/ffmpeg/ffmpeg`) |
| **Staged `whisper-small-mlx`** | `weights.npz` (`481,307,592` B, SHA-256 `55b6674c9b339702d486e2b1573839a66f8ec8f821ed2886993ef717a86b09f5`), `config.json` (`266` B, SHA-256 `e8f58e638208af66d5d5d67801259dc7a12d199e971967a9f9d33a8e3635668e`) |
| **Fixtures (`5m` / `15m`)** | Identical deterministic 16 kHz mono WAVs (`9,600,078` B SHA-256 `3568dfec...` / `28,800,078` B SHA-256 `8fb12b2b...`) |

### 9.2 macOS Metric 1 — Packaged Electron Cold Start (`3` Trials)

| Metric | Median | Range `[Min–Max]` |
|---|---:|---:|
| `devtools_ready_ms` | **`162.3 ms`** | `[156.0–260.3] ms` |
| `renderer_interactive_ms` | **`622.5 ms`** | `[603.2–776.0] ms` |
| `app_init_complete_ms` | **`778.5 ms`** | `[761.4–908.1] ms` |
| `first_paint_ms` / `first_contentful_paint_ms` | **`467.3 ms`** | `[463.7–604.7] ms` |
| Idle Electron process-tree RSS (`ps`, `4–5` procs) | **`496.0 MiB`** (`520,077,312 B`) | `[494.5–531.4] MiB` |

*(Per-role idle RSS in Trial 1: `main` `188.6 MiB`, `renderer` `148.2 MiB`, `gpu` `108.8 MiB`, `utility` `47.9 MiB`, `other` `38.0 MiB`.)*

### 9.3 macOS Metric 2 — End-to-End Time-to-First-Transcript (`5m` Fixture, `mlx-whisper` `mps` / `float16`, `3` Trials)

| Metric | Median | Range `[Min–Max]` |
|---|---:|---:|
| `enqueue_ipc_ms` | **`240.5 ms`** | `[221.3–293.0] ms` |
| `time_to_python_spawn_ms` | **`51.1 ms`** | `[51.1–51.4] ms` |
| `time_to_transcriber_python_ms` (`mlx_whisper_transcriber`) | **`458.7 ms`** | `[458.3–509.0] ms` |
| `time_to_first_progress_ms` (`onTranscriptionProgress`) | **`551.4 ms`** | `[533.0–600.1] ms` |
| `time_to_queue_ready_ms` (`onTranscriptionQueueState` `ready`) | **`29,771.9 ms`** (`29.77 s`) | `[29,004.4–34,217.8] ms` |
| `time_to_transcript_visible_ms` (UI segments rendered) | **`30,161.9 ms`** (`30.16 s`) | `[29,408.1–34,609.7] ms` |
| Combined Electron + Python Peak RSS (`ps` 50 ms sampling) | **`1,461.6 MiB`** (`1.43 GiB`) | `[1,459.4–1,467.2] MiB` |
| Peak Electron RSS / Peak Python RSS | **`557.7 MiB`** / **`961.9 MiB`** | `[548.3–577.3]` / `[959.6–963.3] MiB` |

### 9.4 macOS Metric 3 — Fresh-Process `mlx-whisper` `small` (`mps` / `float16`, `6` Trials)

| Fixture & Mode | `import_ms` | `model_load_ms` | `decode_ms` | `fresh_process_wall_ms` | Wall RTF | Realtime Speedup | CPU Time (ms) | Peak Python RSS |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **`5m` (`300 s`) Metal `float16`** | `25.5 ms` `[21.0–26.2]` | `2,471.2 ms` `[2,429.1–2,475.0]` | `36,183.6 ms` `[35,746.3–39,366.3]` | **`38,873.2 ms`** `[38,426.8–42,009.3]` | **`0.130`** `[0.128–0.140]` | **`7.72x`** `[7.14x–7.81x]` | `32,066.1` `[31,994.6–34,368.2]` | **`914.5 MiB`** `[908.5–932.1]` |
| **`15m` (`900 s`) Metal `float16`** | `29.0 ms` `[23.7–34.9]` | `2,464.7 ms` `[2,365.8–2,488.6]` | `106,840.0 ms` `[105,285.7–115,581.0]` | **`109,546.4 ms`** `[107,982.5–118,176.7]` | **`0.122`** `[0.120–0.131]` | **`8.22x`** `[7.62x–8.33x]` | `95,339.0` `[92,145.4–99,987.7]` | **`926.9 MiB`** `[926.0–962.5]` |

- **macOS observations:** Packaged cold start (`622.5 ms` interactive, `778.5 ms` app init) passes the `< 3 s` target with large margin, idle RSS is `~496 MiB`, E2E 5m TTFT is `30.16 s`, and `mlx-whisper` `small` sustains `~7.7x–8.2x` real-time (`0.122–0.130` RTF) at `< 1 GiB` peak Python RSS (`~1.43 GiB` combined with Electron) with flat memory scaling from `5m` to `15m`.

---

## 10. Linux Packaged-Interpreter Import Microbenchmark — `L-2b` Unchecked-Hash Bytecode (2026-12-10)

**Interpreter-import microbenchmark, not the app baseline.** These numbers time only fresh packaged-Python processes. They do not replace the Electron cold-start, end-to-end or RTF metrics above, which slice `L-4` reruns with `v0_5_performance_baseline.js`.

- **Change:** Linux `prepare-resources` now ships unchecked-hash `.pyc` files for every stdlib and site-packages module (`build/linux-python-bytecode.js`), so electron-builder's mtime rewrite no longer makes the shipped bytecode stale. Details and sizes are in [V0_5_BUNDLE_AUDIT.md](V0_5_BUNDLE_AUDIT.md) §1.2 F (`+5,458,885` B).
- **Protocol:** CachyOS x86_64 host, `dist/linux-unpacked/resources/python/bin/python3 -s -c "<import>"` with `AVANEVIS_PACKAGED=1`, `PYTHONNOUSERSITE=1`, `PYTHONDONTWRITEBYTECODE=1` and `PYTHONPATH=<resources>/backend`. One warm-up run, then the median of `7` fresh processes timed by a parent interpreter. The "before" tree is the `L-2` `linux-unpacked`, measured in the same session before the rebuild.

| Import | Before (stale timestamp `.pyc`) | After (unchecked-hash `.pyc`) | Δ |
|---|---:|---:|---:|
| `sqlite3, json, ssl` | `0.046 s` | **`0.013 s`** | `−33 ms` |
| `faster_whisper, numpy, onnxruntime, av` | `0.366 s` | **`0.123 s`** | `−243 ms` |
| `meeting_manager` (backend from source) | `0.140 s` | **`0.040 s`** | `−100 ms` |
| `pass` | `0.007 s` | `0.005 s` | `−2 ms` |

- **Bytecode use (`python -v`, 10-module import set):** `2` → `284` modules loaded from `.pyc`, `248` → `0` "bytecode is stale" messages, `282` → `0` source compiles.
- **Not measured here:** Windows and macOS packaged bytecode staleness, AppImage/`pacman`/`deb` payloads, and app cold start or transcription RTF (all deferred: Windows/macOS to their host sessions, the rest to `L-4`; the `L-4` results are in §11).

---

## 11. Linux Post-Trim Rerun — `L-4` Integration Checkpoint (2026-12-10)

- **Build under test:** `dist/linux-unpacked/` from one `npm run build:linux` on `release/0.5.0` at `f25d831`: AvaNevis `0.4.1`, Electron `46.0.0-beta.2`, python-build-standalone `3.13.18+20261208`, `ctranslate2==4.9.2`, `faster-whisper==1.2.1`, the `L-2` Linux Python trims and the `L-2b` unchecked-hash bytecode.
- **Method:** identical to Sections 1–6: `node scripts/benchmarks/v0_5_performance_baseline.js --output-dir <tmp outside git> --trials 3 --suite all --hf-source <cached models--Systran--faster-whisper-small> --cuda-wheelhouse <existing verified CUDA 12 wheelhouse>`. The same Whisper `small` snapshot (`536b066`), the same pinned CUDA 12 wheels (`13/13` libraries verified), the same generated `5m`/`15m` fixtures (same SHA-256s as §2.3), and isolated per-trial profiles. Nothing was downloaded. The wheelhouse and HF cache were only read, and the output directory was deleted afterwards. One model process ran at a time. Host as in §2.1: Node `v26.15.0` (was `v26.14.0`), `powersave` governor, page cache not dropped.
- **What changed since the baseline (`70f9dea`):** Electron `46.0.0-alpha.15` → `46.0.0-beta.2`, python-build-standalone `20261201` → `20261208` with new requirement pins (same `ctranslate2`/`faster-whisper` versions), the `L-2` trims and `L-2b` bytecode, plus the app changes merged in between. Deltas below are therefore not attributable to any single change unless stated.

### 11.1 Headline Comparison (Median `[Min–Max]`)

| Metric | Baseline (`70f9dea`, 2026-12-07) | `L-4` (`f25d831`) | Read |
|---|---:|---:|---|
| Cold start `renderer_interactive_ms` | `347.2` `[341.8–348.3]` | **`317.4`** `[305.6–409.5]` | Lower median, but trial 1 (`409.5`) is above the whole baseline range; not distinguishable from noise with `3` trials |
| `5m` CPU `int8` wall RTF | `0.395` `[0.388–0.397]` | **`0.358`** `[0.354–0.368]` | Ranges do not overlap; ~`9%` faster, almost all in native decode (see 11.3) |
| `15m` CPU `int8` wall RTF | `0.429` `[0.362–0.450]` | **`0.393`** `[0.369–0.395]` | Within the baseline's wide range; not distinguishable from noise |
| `5m` CUDA 12 `float16` wall RTF | `0.085` `[0.085–0.087]` | **`0.080`** `[0.079–0.082]` | Ranges do not overlap; `~5` ms per second of audio |
| `15m` CUDA 12 `float16` wall RTF | `0.081` `[0.080–0.084]` | **`0.086`** `[0.086–0.088]` | Ranges do not overlap, in the opposite direction (slower) |

**Reading.** Cold start and both `15m` RTFs are inside run-to-run noise. The `5m` CPU/CUDA improvement and the `15m` CUDA regression are small, point in opposite directions, and sit almost entirely in `decode_ms` (native CTranslate2 work that Python bytecode does not touch). This host runs the `powersave` governor without dropped caches. None of these RTF changes is attributed to the trims or bytecode. The one change with direct supporting evidence is `model_load_ms` (11.3), which includes importing `faster_whisper`/`ctranslate2`.

### 11.2 Metric 1 — Packaged Cold Start (`3` Trials)

| Metric | Baseline median `[range]` | `L-4` median `[range]` | `L-4` raw trials |
|---|---:|---:|---|
| `devtools_ready_ms` | `119.7` `[114.1–132.5]` | `119.2` `[117.0–187.8]` | `187.8`, `119.2`, `117.0` |
| `renderer_interactive_ms` | `347.2` `[341.8–348.3]` | **`317.4`** `[305.6–409.5]` | `409.5`, `317.4`, `305.6` |
| `app_init_complete_ms` | `348.0` `[343.2–349.5]` | `318.3` `[306.3–435.2]` | `435.2`, `318.3`, `306.3` |
| `first_contentful_paint_ms` | `437.8` `[412.9–446.6]` | `476.4` `[460.1–530.7]` | `530.7`, `476.4`, `460.1` |
| Idle tree `VmRSS` | `969.8 MiB` `[969.2–972.8]` | `966.5 MiB` `[960.5–968.5]` | — |
| Idle max `VmHWM` | `326.8 MiB` `[326.4–326.8]` | `325.0 MiB` `[317.1–326.7]` | — |

Trial 1 is slow on every metric, which is the usual first-launch pattern after a fresh build (cold page cache for the new binaries). First contentful paint rose by about `39 ms` while interactivity fell by about `30 ms`. Both are within what three trials on this host can resolve, and the Electron pin changed in between.

### 11.3 Metric 3 — Fresh-Process Whisper `small` (`12` Trials)

| Fixture & mode | `model_load_ms` baseline → `L-4` | `decode`-dominated wall baseline → `L-4` | Wall RTF `L-4` raw | Peak RSS `L-4` | VRAM total / delta `L-4` |
|---|---:|---:|---|---:|---|
| `5m` CPU `int8` | `618.2` → **`384.3`** `[368.1–389.6]` | `118.44 s` → **`107.54 s`** `[106.17–110.42]` | `0.354`, `0.368`, `0.358` | `1,299.8 MiB` | `unavailable` |
| `5m` CUDA 12 `float16` | `559.5` → **`316.1`** `[313.2–335.4]` | `25.47 s` → **`23.99 s`** `[23.80–24.69]` | `0.082`, `0.080`, `0.079` | `1,159.3 MiB` | `3,561` / `+1,290 MiB` |
| `15m` CPU `int8` | `669.7` → **`359.6`** `[346.6–377.2]` | `386.13 s` → **`353.69 s`** `[332.06–355.43]` | `0.393`, `0.369`, `0.395` | `1,285.2 MiB` | `unavailable` |
| `15m` CUDA 12 `float16` | `534.4` → **`326.7`** `[321.0–349.5]` | `72.65 s` → **`77.43 s`** `[77.32–79.24]` | `0.086`, `0.088`, `0.086` | `1,239.2 MiB` | `3,482` / `+1,309 MiB` |

- `model_load_ms` fell by `208–310 ms` in every mode, with non-overlapping ranges. That stage includes importing `faster_whisper` and `ctranslate2`, and the size matches the `L-2b` microbenchmark (`faster_whisper, numpy, onnxruntime, av`: `0.366 s` → `0.123 s`, §10). This is consistent with the shipped bytecode now being used. It is not a controlled A/B, because the Python archive and pins also changed.
- `import_ms` (importing `transcription.faster_whisper_transcriber`) rose from about `5 ms` to `10 ms`. This is small and not explained here.
- Segment counts match the baseline (`14` for `5m`, `42` for `15m`) except CUDA `5m` trial 3 (`13`). Devices and compute types were as requested (`cpu`/`int8`, `cuda`/`float16`).
- VRAM totals include a higher desktop baseline at the time of the run. The Whisper delta (`+1,264–1,428 MiB`) matches the baseline's `+1,143–1,384 MiB`.

### 11.4 Metric 2 — End-to-End `5m` Through the Packaged App (`3` Trials per Mode)

Same IPC entrypoint and stages as §5. The full suite ran once, then `--suite e2e` was rerun once to check an anomaly (below). Both runs are listed.

| Mode | Metric | Baseline median `[range]` | `L-4` run A median `[range]` | `L-4` run B median `[range]` |
|---|---|---:|---:|---:|
| CPU `int8` | `enqueue_ipc_ms` | `81.7` `[78.8–131.5]` | `112.7` `[111.7–117.4]` | `110.0` `[60.9–115.6]` |
| CPU `int8` | `time_to_transcriber_python_ms` | `251.9` `[251.0–302.0]` | `252.0` `[251.7–252.1]` | `249.9` `[202.8–250.5]` |
| CPU `int8` | `time_to_queue_ready_ms` | `118,557.4` `[113,274.0–120,437.0]` | **`110,716.3`** `[109,706.3–115,643.2]` | **`109,412.2`** `[109,274.7–111,008.4]` |
| CPU `int8` | `time_to_transcript_visible_ms` | `118,717.4` `[113,420.1–120,588.4]` | `135,164.6` `[116,166.1–143,930.2]` | `111,126.6` `[110,585.2–137,840.4]` |
| CPU `int8` | Peak combined `VmRSS` | `2,274.0 MiB` | `2,283.5 MiB` `[2,275.6–2,289.1]` | `2,279.7 MiB` `[2,233.2–2,280.1]` |
| CUDA 12 `float16` | `enqueue_ipc_ms` | `85.7` `[83.4–99.6]` | `65.4` `[63.6–65.5]` | `64.9` `[63.0–65.5]` |
| CUDA 12 `float16` | `time_to_transcriber_python_ms` | `1,959.3` `[1,958.9–1,963.2]` | `1,910.2` `[1,907.8–1,911.6]` | `1,909.0` `[1,907.4–1,910.1]` |
| CUDA 12 `float16` | `time_to_queue_ready_ms` | `26,910.0` `[26,898.4–27,111.5]` | `26,514.6` `[26,138.8–28,720.1]` | `26,642.4` `[26,080.1–28,066.5]` |
| CUDA 12 `float16` | `time_to_transcript_visible_ms` | `27,062.2` `[27,060.0–27,279.1]` | **`26,614.0`** `[26,237.7–28,825.2]` | **`26,743.3`** `[26,192.2–28,619.8]` |
| CUDA 12 `float16` | Peak combined `VmRSS` | `2,141.9 MiB` | `2,159.3 MiB` `[2,154.9–2,163.1]` | `2,134.7 MiB` `[2,126.4–2,160.7]` |
| CUDA 12 `float16` | VRAM total / delta | `3,098` / `+1,285 MiB` | `3,851` / `+1,498 MiB` | `3,708` / `+1,380 MiB` |

All `12` E2E trials succeeded, rendered `18` transcript segments, and recorded the requested device and compute type. CPU queue-ready time is about `7%` below the baseline in both runs, in line with the fresh-process decode result (§11.3). CUDA end-to-end is unchanged within noise.

**Closed finding: slow transcript display after CPU runs was a benchmark artifact (`L-4b`, 2026-12-10).** In `3` of `6` CPU trials, the step from queue `ready` to transcript segments visible took `25.5 s`, `33.2 s` and `28.6 s`. The other three took `0.1–1.2 s`, every CUDA trial took `≤ 0.55 s`, and the baseline took about `150 ms`. The cause is Chromium timer throttling in a hidden window, applied to the harness's own wait loop. It is not an app delay. Evidence, from CPU-only E2E runs on the same `dist/` (`--suite e2e --modes cpu --keep-trials`, `4` trials each):

| Run | Benchmark window | `ready` → visible |
|---|---|---|
| Window shown (X11, then Wayland) | `visible`, focused | `97–1,017 ms` (`8/8` fast) |
| Window moved to a hidden Hyprland special workspace, old harness | `hidden` at `ready` | `47,972`, `323`, `876`, `912 ms` |
| Same hidden window, event-driven harness | `hidden` at `ready` | `95–100 ms` (`4/4`) |

In the slow hidden trial, the whole `47.8 s` fell between the queue `ready` event (`107.88 s`) and the harness's next step (`155.72 s`). The harness waited for `ready` in a `setTimeout(25)` polling loop, which a hidden window throttles. The app itself was not held up. It ran its own history refresh in the same `ready` event: its `meeting_manager list` child started `13 ms` after `ready` and its `search.cli` sync `63 ms` after (the process sampler polls every `50 ms`). Once the harness resumed, `loadMeetingHistory()` and `selectMeeting()` took `64 ms` and `63 ms`. The `0.3–0.9 s` hidden-window trials match the one-second timer alignment Chromium applies to hidden pages. The L-4 run did not record window visibility. Its "fast" CPU values (`0.1–1.2 s`) fit this pattern, and the ~`110 s` CPU trials give the window more time to lose visibility than the ~`27 s` CUDA trials. Today's Electron, trim and bytecode commits are not implicated: the same build is fast whenever the window is visible.

Fix: the E2E trial now waits for queue `ready` on the IPC event and for the first transcript segment through a `MutationObserver`, so no measurement depends on a timer. It also records `visibilityState` at enqueue and at `ready`, plus post-`ready` phase marks (`post_ready_phases_ms`) and a Python child timeline (`python_timeline_ms`). `--keep-trials` keeps each trial's isolated profile and app stdout/stderr, and `--modes cpu|cuda|mps` limits the modes (CPU-only runs skip CUDA staging). Because of the fix, `time_to_transcript_visible_ms` no longer depends on whether the window is visible. The queue-ready numbers and fresh-process RTFs were never affected.

### 11.5 Not Measured in `L-4`

Windows 11 CPU-only VM and macOS reruns (their own host sessions), Parakeet v3 (`L-5`), a same-input A/B with and without trims (no untrimmed build on the `20261208` inputs), and dropped-page-cache runs (needs root).

---

## 12. Linux Post-`H-3`/`H-14` Parakeet-Only Rerun — `H-9` (2026-12-11)

- **Build under test:** `dist/linux-unpacked/` from `npm run build:linux` on `release/0.5.0` at `48ec4d4`: AvaNevis `0.4.1`, Electron `46.0.0-beta.2`, python-build-standalone `3.13.18+20261208`, bundled Parakeet v3 CPU `int8` base runtime (`onnx-asr==0.12.0` + `onnxruntime==1.32.0`), Whisper removed (`H-3`/`H-4`), Linux idle-network privacy (`H-16`), driver-only Speakrs (`H-7`), and `H-12`–`H-14`.
- **Host:** CachyOS Linux x86_64 (`7.3.8-1-cachyos`), `AMD Ryzen 7 9850X3D`, `NVIDIA GeForce RTX 4070` (`Driver 620.85.02`, `12,282 MiB`), Node `v26.15.0`, `powersave` governor, OS page cache not dropped. Every trial ran in an isolated temporary `--user-data-dir` and `HOME`/`XDG_*` outside the repo; the user's real profile was never touched.

### 12.1 Metric 1 — Packaged Cold Start (`3` Trials, `--suite cold-start`)

Run via `node scripts/benchmarks/v0_5_performance_baseline.js --output-dir <tmp outside git> --trials 3 --suite cold-start` (`exit=0`):

| Metric | Baseline (`70f9dea`) | `L-4` (`f25d831`) | `H-9` (`48ec4d4`) median `[range]` | `H-9` raw trials |
|---|---:|---:|---:|---|
| `devtools_ready_ms` | `119.7` `[114.1–132.5]` | `119.2` `[117.0–187.8]` | **`127.0`** `[118.1–127.1]` | `118.1`, `127.0`, `127.1` |
| `renderer_interactive_ms` | `347.2` `[341.8–348.3]` | `317.4` `[305.6–409.5]` | **`356.6`** `[352.0–361.7]` | `356.6`, `352.0`, `361.7` |
| `app_init_complete_ms` | `348.0` `[343.2–349.5]` | `318.3` `[306.3–435.2]` | **`357.5`** `[352.6–362.5]` | `357.5`, `352.6`, `362.5` |
| `first_paint_ms` / `first_contentful_paint_ms` | `437.8` `[412.9–446.6]` | `476.4` `[460.1–530.7]` | **`510.9`** `[500.1–518.3]` | `500.1`, `510.9`, `518.3` |
| Idle tree `VmRSS` (`7` procs) | `969.8 MiB` `[969.2–972.8]` | `966.5 MiB` `[960.5–968.5]` | **`948.3 MiB`** (`994,361,344` B) `[947.2–950.5]` | `948.3`, `950.5`, `947.2 MiB` |
| Idle max process `VmHWM` | `326.8 MiB` `[326.4–326.8]` | `325.0 MiB` `[317.1–326.7]` | **`316.4 MiB`** (`331,759,616` B) `[314.9–316.7]` | `316.7`, `316.4`, `314.9 MiB` |

Cold start stays well under the `< 3,000 ms` target (`356.6 ms` interactive, `357.5 ms` app init) with lower idle `VmRSS` (`948.3 MiB`, `−21.5 MiB` vs baseline).

### 12.2 Packaged Parakeet v3 CPU `int8` End-to-End Check (`14.22 s` and `5m` Fixtures)

`v0_5_performance_baseline.js --suite e2e` still targets retired Whisper/CUDA 12 arguments and was not run; instead, a disposable-profile packaged `dist/linux-unpacked/avanevis` run (`exit=0`) set up bundled Parakeet v3 CPU `int8` (`parakeet-onnx-linux-cpu-v1`, model + VAD download only: `11.73 s` to `ready`) and ran `window.electronAPI.finalizeRecordingTranscription` (`language: 'auto'`) on `speakrs-two-speaker-16k.wav` and its deterministic `5m` (`300 s`) ffmpeg loop:

| Fixture | Engine / Mode | E2E Queue Wall | Wall RTF | Realtime Speedup | Caption Cues | Detected Language |
|---|---|---:|---:|---:|---:|---|
| `14.22 s` (`speakrs-two-speaker-16k.wav`) | Parakeet v3 CPU `int8` | **`2.52 s`** (`2,519 ms`) | **`0.177`** | **`5.65x`** | `5` | `en` (`parakeet-v3-auto`) |
| `5m` (`300 s` looped WAV) | Parakeet v3 CPU `int8` | **`14.42 s`** (`14,417 ms`) | **`0.0481`** | **`20.81x`** | `109` | `en` (`parakeet-v3-auto`) |

For context against the retired Whisper `small` CPU `int8` `5m` E2E baseline (`118.72 s`, RTF `0.395`, `2.53x` real-time in §5.2), Parakeet v3 CPU `int8` completed the same `5m` audio ~`8.2x` faster on this host.

### 12.3 Not Measured Here

Windows 11 CPU-only VM and macOS post-`H-3` reruns (their own host sessions), rewriting `v0_5_performance_baseline.js --suite e2e` for Parakeet v3 multi-trial CPU/CUDA 13 sweeps, and dropped-page-cache runs.

## 13. macOS Parakeet v3 Baseline — H-9 (2026-12-11)

The ad-hoc arm64 app from `release/0.5.0` at `9070fdc` ran on macOS `26.7.3` (`25G342`, Darwin `25.6.0`), Apple M4 Pro (`14` logical cores and `51,539,607,552` bytes unified RAM). The app used AvaNevis `0.4.1`, Electron `46.0.0-beta.3`, CPython `3.13.18` and FFmpeg `n8.1.2`. The harness used Node `v26.15.0`.

```sh
baseline_dir="$(mktemp -d /tmp/avanevis-h9-mps.XXXXXX)"
node scripts/benchmarks/v0_5_performance_baseline.js \
  --app-path dist/mac-arm64/AvaNevis.app/Contents/MacOS/AvaNevis \
  --output-dir "$baseline_dir" --suite all --modes mps
```

Each trial used a fresh profile and isolated home and cache directories. The OS page cache was left in place. E2E used the packaged app's setup IPC in a disposable profile before timing and copied the prepared artifacts into each trial profile. TTFT runs from the production finalization IPC call until transcript segments appear in the renderer. The `300`-second looped WAV was `9,600,078` bytes (SHA-256 `3568dfec36f7bd25a0a2b4be0f42fc8499a452626efb2d03e6367a79536bdf67`). The suite also generated the `15m` fixture. The timed transcription runs used the `5m` fixture only.

An instrumented run captured the Python worker at `2,549,504` KiB RSS while macOS `ps` exposed only its accounting name, `(python3.13)`. The original parser counted that sample in the non-Python process RSS. The harness now recognizes the parenthesized name, and the regression test checks the RSS split.

The uninstrumented rerun exited `0`. All three cold-start trials and all three E2E trials succeeded. Times below are rounded to `0.1 ms`. Python child timings use the process sampler's clock, which starts just before the renderer's IPC timer. RSS values are sums of sampled per-process resident bytes.

| Cold-start metric | Trial 1 | Trial 2 | Trial 3 | Median | Min–max |
|---|---:|---:|---:|---:|---:|
| DevTools ready (ms) | 149.7 | 157.8 | 151.5 | 151.5 | 149.7–157.8 |
| First paint and first contentful paint (ms) | 414.7 | 419.2 | 405.2 | 414.7 | 405.2–419.2 |
| Renderer interactive (ms) | 588.1 | 610.8 | 600.7 | 600.7 | 588.1–610.8 |
| App initialization complete (ms) | 693.3 | 688.8 | 679.6 | 688.8 | 679.6–693.3 |
| Idle process-tree RSS (bytes) | 517,783,552 | 517,062,656 | 517,636,096 | 517,636,096 | 517,062,656–517,783,552 |

| 5-minute E2E metric | Trial 1 | Trial 2 | Trial 3 | Median | Min–max |
|---|---:|---:|---:|---:|---:|
| Enqueue IPC (ms) | 218.0 | 282.3 | 293.7 | 282.3 | 218.0–293.7 |
| First Python child observed (ms) | 77.2 | 78.0 | 77.0 | 77.2 | 77.0–78.0 |
| First transcriber Python child observed (ms) | 3,646.0 | 3,697.4 | 3,694.3 | 3,694.3 | 3,646.0–3,697.4 |
| First queue progress (ms) | 421.0 | 483.2 | 496.7 | 483.2 | 421.0–496.7 |
| Queue ready (ms) | 8,026.6 | 8,127.8 | 8,149.9 | 8,127.8 | 8,026.6–8,149.9 |
| Transcript visible (ms) | 8,461.0 | 8,517.9 | 8,539.2 | 8,517.9 | 8,461.0–8,539.2 |
| Sampled peak combined RSS (bytes) | 3,316,531,200 | 3,318,136,832 | 3,362,324,480 | 3,318,136,832 | 3,316,531,200–3,362,324,480 |
| Sampled peak non-Python RSS (bytes) | 730,480,640 | 732,954,624 | 765,001,728 | 732,954,624 | 730,480,640–765,001,728 |
| Sampled peak Python RSS (bytes) | 2,609,889,280 | 2,609,102,848 | 2,610,479,104 | 2,609,889,280 | 2,609,102,848–2,610,479,104 |

Every E2E trial reported completed Parakeet `parakeet-tdt-0.6b-v3` on `parakeet-mlx-metal-v1` (`mps`, `float32`), with `136` rendered transcript segments. This suite measured app startup and end-to-end transcription on the 5-minute fixture.

## 14. Linux CachyOS Final Baseline (`Electron 46.0.0-beta.3`, `7d9c695`) — H-9 (2026-12-13)

Re-measured `dist/linux-unpacked/avanevis` from `release/0.5.0` at `c30c93f` on CachyOS Linux (`7.3.8-1-cachyos` x86_64, Hyprland/Wayland, AMD Ryzen 7 9850X3D, 32 GiB RAM, NVIDIA GeForce RTX 4070 driver `620.85.02`, Electron `46.0.0-beta.3`, Chromium `160.0.8195.20`, Node `26.15.0`, bundled CPython `3.13.18`, FFmpeg `n8.1.2`). Host load average during the cold-start run was low (`0.10` → `0.41`).

### 14.1 Cold-Start Baseline (`--suite cold-start`, 3 Clean Trials)

| Metric | Trial 1 | Trial 2 | Trial 3 | Median | Min – Max |
|---|---:|---:|---:|---:|---:|
| `devtools_ready_ms` | `136.57` | `146.58` | `142.28` | **`142.28 ms`** | `136.57 – 146.58 ms` |
| `first_contentful_paint_ms` | `null` | `null` | `null` | `unavailable` | `unavailable` |
| `renderer_interactive_ms` | `348.74` | `361.64` | `342.46` | **`348.74 ms`** | `342.46 – 361.64 ms` |
| `app_init_complete_ms` | `349.40` | `362.60` | `343.10` | **`349.40 ms`** | `343.10 – 362.60 ms` |
| Idle process-tree RSS | `956.95 MiB` (`1,003,438,080` B) | `954.72 MiB` (`1,001,099,264` B) | `957.12 MiB` (`1,003,610,112` B) | **`956.95 MiB`** | `954.72 – 957.12 MiB` |
| Idle max process HWM | `396.53 MiB` | `397.19 MiB` | `396.53 MiB` | **`396.53 MiB`** | `396.53 – 397.19 MiB` |
| Idle process count | `7` (`0` Python) | `7` (`0` Python) | `7` (`0` Python) | **`7`** | `7 – 7` |

`renderer_interactive_ms` median (`348.74 ms`) is consistent with and slightly faster than the `46.0.0-beta.2` rerun (`356.6 ms`, §12). `first_contentful_paint_ms` reported `null` under Wayland/Hyprland tiling in all three trials.

### 14.2 Parakeet v3 Real Human-Speech & Multi-Language E2E Timings (`7d9c695` ORT Tuning)

Measured through the packaged app IPC on `dist/linux-unpacked/avanevis` with `onnx-asr 0.12.0` + `onnxruntime(-gpu) 1.32.0` (`7d9c695` `SessionOptions` and CUDA EP `provider_options`), zero glued word-boundary tokens across all fixtures:

| Fixture (Duration) | CPU `int8` E2E / RTF | CPU `int8` WER | CUDA 13 `fp32` E2E / RTF | CUDA 13 `fp32` WER | Detected Language |
|---|---:|---:|---:|---:|---|
| `speakrs-two-speaker-16k.wav` (`14.22 s`, synthetic `en`) | `2.03 s` / `0.142` | — | `6.54 s` *(cold)* / `0.460` | — | `en` (`parakeet-v3-auto`) |
| `jfk.flac` (`11.00 s`, real human `en`, `22` words) | `1.39 s` / `0.126` | **`0.00%`** (`0/22`) | `1.77 s` / `0.161` | **`0.00%`** (`0/22`) | `en` (`parakeet-v3-auto`) |
| `mls_fr.opus` (`16.50 s`, LibriVox `fr`, `47` words) | `1.66 s` / `0.101` | **`6.38%`** (`3/47`) | `1.76 s` / `0.107` | **`0.00%`** (`0/47`) | `fr` (`parakeet-v3-auto`) |
| `mls_de.opus` (`17.98 s`, LibriVox `de`, `32` words) | `1.66 s` / `0.093` | **`18.75%`** (`6/32`) | `1.76 s` / `0.098` | **`9.38%`** (`3/32`) | `de` (`parakeet-v3-auto`) |
| `mls_es.opus` (`16.28 s`, LibriVox `es`, `31` words) | `1.41 s` / `0.087` | **`0.00%`** (`0/31`) | `1.76 s` / `0.108` | **`0.00%`** (`0/31`) | `es` (`parakeet-v3-auto`) |

*(Note: on short `11–18 s` clips, per-call Python worker spawn + CUDA EP initialization dominates total wall time compared to CPU `int8`; longer recordings amortize GPU init as measured in `L-5`.)*

## 15. Linux Omarchy CPU-Only Baseline (`Electron 46.0.0-beta.3`) — H-9 (2026-12-13)

Measured `dist/linux-unpacked/avanevis` from `release/0.5.0` at `3769259` on Omarchy Linux (`4.6.1`, kernel `7.3.6-17-omarchy` x86_64, Hyprland/Wayland, PipeWire `1.6.12`, `fuse2`-free, Intel Core i5-4308U `2C/4T` @ `2.80 GHz`, `7.7 GiB` RAM, Intel Haswell-ULT integrated graphics — no NVIDIA GPU; Electron `46.0.0-beta.3`, Node `26.15.0`, bundled CPython `3.13.18`, FFmpeg `n8.1.2`). Host load average during the cold-start run was `0.64 → 2.22`.

### 15.1 Cold-Start Baseline (`--suite cold-start`, 3 Clean Trials)

| Metric | Trial 1 | Trial 2 | Trial 3 | Median | Min – Max |
|---|---:|---:|---:|---:|---:|
| `devtools_ready_ms` | `400.56` | `906.12` | `659.02` | **`659.02 ms`** | `400.56 – 906.12 ms` |
| `first_paint_ms` | `2,022.50` | `3,593.90` | `2,016.20` | **`2,022.50 ms`** | `2,016.20 – 3,593.90 ms` |
| `first_contentful_paint_ms` | `2,022.50` | `3,593.90` | `2,016.20` | **`2,022.50 ms`** | `2,016.20 – 3,593.90 ms` |
| `renderer_interactive_ms` | `1,973.28` | `3,643.07` | `2,402.13` | **`2,402.13 ms`** | `1,973.28 – 3,643.07 ms` |
| `app_init_complete_ms` | `2,201.60` | `3,645.40` | `2,587.10` | **`2,587.10 ms`** | `2,201.60 – 3,645.40 ms` |
| Idle process-tree RSS | `762.34 MiB` (`799,375,360` B) | `795.09 MiB` (`833,708,032` B) | `754.37 MiB` (`791,019,520` B) | **`762.34 MiB`** | `754.37 – 795.09 MiB` |
| Idle max process HWM | `235.45 MiB` (`246,886,400` B) | `283.50 MiB` (`297,275,392` B) | `202.83 MiB` (`212,684,800` B) | **`235.45 MiB`** | `202.83 – 283.50 MiB` |
| Idle process count | `9` | `9` | `9` | **`9`** | `9 – 9` |

### 15.2 Parakeet v3 CPU `int8` E2E Timing (`AvaNevis-Setup-0.4.1.AppImage`, Haswell `2C/4T`)

Measured through the packaged AppImage IPC (`parakeet-onnx-linux-cpu-v1`, bundled base runtime, `onnx-asr 0.12.0` + `onnxruntime 1.32.0` with `7d9c695` `SessionOptions`):

| Fixture (Duration) | Setup Time (Model + VAD) | CPU `int8` E2E / RTF | Detected Language | Captions |
|---|---:|---:|---|---:|
| `speakrs-two-speaker-16k.wav` (`14.22 s`, synthetic `en`) | `23.75 s` (`0` runtime files in `userData`) | **`11.28 s` / `0.793`** | `en` (`parakeet-v3-auto`) | `5` cues (`0` glued tokens) |

## 16. Windows 11 x64 RTX 4070 Final Baseline (`Electron 46.0.0-beta.3`) — H-9 (2026-12-13)

Measured `dist/win-unpacked/AvaNevis.exe` from `release/0.5.0` at `b83d04a` via `node scripts/benchmarks/v0_5_performance_baseline.js --suite all --modes cpu,cuda --trials 3 --output-dir <short-temp>` on Windows 11 Pro x64 (`10.0.26300`), AMD Ryzen 7 9850X3D (`8C/16T`, `32 GiB` RAM), NVIDIA GeForce RTX 4070 (`12,282 MiB` VRAM, driver `621.47`, CUDA `13.5`), Electron `46.0.0-beta.3` (Chromium `160.0.8195.20`, Node `26.15.0`), bundled CPython `3.13.18+20261208`, ONNX Runtime `1.32.0`, FFmpeg `8.1.2-essentials_build`.

### 16.1 Cold-Start Baseline (`--suite cold-start`, 3 Clean Trials)

| Metric | Median | Min – Max |
|---|---:|---:|
| `devtools_ready_ms` | **`864.08 ms`** | `850.67 – 871.00 ms` |
| `renderer_interactive_ms` | **`2,208.85 ms`** | `1,903.38 – 2,213.77 ms` |
| `app_init_complete_ms` | **`2,210.00 ms`** | `1,904.10 – 2,214.60 ms` |
| Idle process-tree RSS | **`484.96 MiB`** (`508,514,304` B) | `484.32 – 485.95 MiB` |
| Idle max process HWM | **`226.63 MiB`** (`237,641,728` B) | `222.99 – 227.41 MiB` |

### 16.2 Packaged Python Import Microbenchmark (`dist/win-unpacked/resources/python`, 5 Runs)

- `import meeting_manager`: **median `91.22 ms`** (`[90.83 – 125.17] ms`), **`0` stale / `0` bad magic / `146/146` `.pyc` loaded**.
- `import onnxruntime, numpy, soxr, pyaudiowpatch`: **median `153.62 ms`** (`[152.08 – 165.77] ms`).

### 16.3 End-to-End `5m` Fixture (`--suite e2e`, 3 Cold-Process Trials per Mode)

| Metric | CPU `int8` (`parakeet-onnx-win-cpu-v1`) | CUDA 13 `float32` (`parakeet-onnx-win-cuda-v1`) |
|---|---:|---:|
| `enqueue_ipc_ms` | `135.00 ms` `[132.80–140.60]` | `458.70 ms` `[453.50–462.50]` |
| `time_to_python_spawn_ms` | `1,569.76 ms` `[1,552.15–1,578.67]` | `680.64 ms` `[679.44–685.85]` |
| `time_to_transcriber_python_ms` | `1,569.76 ms` `[1,552.15–1,578.67]` | `18,841.99 ms` `[18,786.46–19,313.63]` *(fresh-process `4.61 GB` admission verification + probe prior to parallel-admission hardening)* |
| `time_to_first_progress_ms` | `318.10 ms` `[312.60–321.20]` | `650.50 ms` `[637.50–651.80]` |
| `time_to_queue_ready_ms` | **`14,284.10 ms`** `[14,242.60–14,296.00]` | **`37,302.30 ms`** `[37,156.70–37,437.50]` |
| `time_to_transcript_visible_ms` | **`14,547.00 ms`** `[14,508.80–14,562.90]` | **`37,524.50 ms`** `[37,374.50–37,659.80]` |
| `wall_rtf` / `realtime_x` | **`0.0476` / `21.00×`** `[20.98–21.06×]` | **`0.1243` / `8.04×`** `[8.01–8.07×]` |
| `peak_combined_rss_bytes` | `1,484.15 MiB` `[1,482.21–1,490.75]` | `1,836.14 MiB` `[1,836.02–1,836.31]` |
| `peak_python_rss_bytes` | `983.92 MiB` `[983.39–985.32]` | `1,295.62 MiB` `[1,295.56–1,296.12]` |
| `peak_vram_mib` / `delta_vram_mib` | `—` | `4,080 MiB` / `+3,244 MiB` |
| `rendered_segment_count` | `135` (`3/3` trials) | `134` (`3/3` trials) |

*(Note: each E2E trial starts a fresh Electron process, so CUDA trials include one-time process-local verification of `4.61 GB` across `3,386` files before memoization; subsequent jobs in the same app session skip rehashing unchanged files, and post-review hardening parallelized cold admission hashing and removed the duplicate runtime scan. Real human-speech English `jfk.wav` achieved `0.00%` WER in both CPU `int8` `2.96 s` and CUDA 13 `fp32` `4.37 s`; LibriVox French `mls_fr_16k.wav` achieved `6.67%` CPU / `0.00%` CUDA WER.)*

## 17. Windows Sandbox CPU-only baseline (2026-12-14)

After the clean install audit, a separate disposable guest ran the pre-cut Direct unpacked build with portable Node, the harness dependencies and no GPU sharing. The harness used `--suite all --modes cpu --trials 3`, disposable profiles and the five-minute looped speech fixture. All six trials succeeded. The OS page cache was retained. These VM measurements describe this test run only.

| Measurement | Trial 1 | Trial 2 | Trial 3 | Median |
|---|---:|---:|---:|---:|
| First paint (ms) | 2667.0 | 414.5 | 428.3 | 428.3 |
| Renderer interactive (ms) | 2841.2 | 579.6 | 580.5 | 580.5 |
| App initialization complete (ms) | 3137.6 | 746.9 | 746.6 | 746.9 |
| First progress (ms) | 336.2 | 360.9 | 349.1 | 349.1 |
| Queue ready (ms) | 10856.9 | 10558.4 | 11027.6 | 10856.9 |
| Transcript visible (ms) | 11086.6 | 10785.4 | 11247.4 | 11086.6 |
| Audio duration / queue time | 27.63× | 28.41× | 27.20× | 27.63× |

Each CPU `int8` trial rendered 135 segments. Median idle RSS was 630,259,712 bytes and median peak combined RSS was 1,650,380,800 bytes. The first launch was materially slower than the following two.
