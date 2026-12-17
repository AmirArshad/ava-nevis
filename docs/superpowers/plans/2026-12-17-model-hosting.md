# Self-hosted speech models and Parakeet refresh (v0.5.1)

**Status:** merged into `release/0.5.1` as `5ef18e0` (`2026-12-17`), verified on Windows, Linux, and macOS packaged builds, and shipped in `v0.5.1` ([todo.md](../../../todo.md#released-v051--onboarding-ux-polish--runtime-upgrades)).

**Goal:** first-time setup of Parakeet and Speaker Identification keeps working even if an upstream author moves or deletes files, and Windows/Linux move to one new Parakeet release.

**Approach:** publish unmodified copies of the exact files v0.5.1 uses under the free `avanevis` organisation on Hugging Face. The app downloads from our copy first and from the original author second. Both must match the same SHA-256.

## Decisions

| Topic | Decision |
|---|---|
| Owner | `avanevis` organisation on Hugging Face (free). No new local or GitHub repository |
| Layout | Four model repositories, one per upstream |
| Records | Download list, upload script, runbook and check live in this repository |
| Versions | The app pins full commits, and each used commit gets a tag (`avanevis-r1`, `-r2`, ...). Never delete, overwrite, squash or force-push |
| Parakeet on Windows/Linux | New upstream release for both int8 (CPU) and fp32 (GPU) |
| Parakeet on macOS, Silero VAD, Speakrs | Same files as today, so nobody downloads them again |
| Existing Windows/Linux users | Repair downloads the new model (about 0.7 GB CPU, 2.5 GB GPU) before they can transcribe again |
| Not hosted | Summaries & Chat GGUF models (well over 100 GB), llama.cpp builds, Python wheels, and the old Parakeet ONNX files. The check in Task 4 still covers every download the app uses |

## What we host (about 6 GB)

The models belong to their authors. Our pages only redistribute them. Our commits are in `src/ai-addon/model-mirrors.json`.

| Our repository | Upstream and pinned commit | Files | Stated licence |
|---|---|---|---|
| `avanevis/parakeet-tdt-0.6b-v3-onnx` | `istupakov/parakeet-tdt-0.6b-v3-onnx` @ `12905fe4f1766394867ef901b8ef4673a1f4fe2b` | int8 and fp32 sets, 3.2 GB | CC BY 4.0 (NVIDIA; converted by istupakov) |
| `avanevis/parakeet-tdt-0.6b-v3-mlx` | `mlx-community/parakeet-tdt-0.6b-v3` @ `ed2b7e8c15f9aaa0b5772e2efb986255eaef7e15` | `config.json`, `model.safetensors`, 2.5 GB | CC BY 4.0 (NVIDIA; converted by mlx-community) |
| `avanevis/silero-vad-onnx` | `istupakov/silero-vad-onnx` @ `b3e3ee3cce4c11ceb63b1a0b229d916069c1ddf6` | `silero_vad.onnx`, 2.3 MB | MIT (Silero Team) |
| `avanevis/speakrs-models` | `avencera/speakrs-models` @ `67f963b6a1d94fcd4678948237b3cc8bd69bf1d8` | The 69 files in `speakrs-model-files.json`, 0.3 GB | MIT (segmentation, CNRS) and CC BY 4.0 (WeSpeaker, PLDA/VBx) |

Both licences allow redistribution with notices. Each page must credit the original and converting authors, include or link the licence text, link the pinned source, state "files unmodified by AvaNevis", list SHA-256 checksums with a verify command, and say the page is not endorsed by the authors. Reuse `legal/speakrs-model-pack/` for Speakrs. At the pinned Speakrs commit the model card states no licence; the current card does, and all our pinned files are unchanged there.

Free public storage is "best-effort" with no promised amount, which is why the upstream fallback stays.

## Parakeet comparison (2026-12-17)

457 public clips, about 63 minutes (LibriSpeech sample, AMI close and room microphones, FLEURS in five languages), through the app's own adapters with `onnx-asr` 0.12.0, ONNX Runtime 1.32.0 and the pinned VAD, on Windows 11. Word error rate, %:

| Audio | int8 current | int8 new | fp32 current | fp32 new |
|---|---|---|---|---|
| Clean English | 7.92 | 5.92 | 4.61 | 5.13 |
| Meeting, close mic | 14.10 | 9.52 | 9.21 | 9.40 |
| Meeting, room mic | 33.58 | 30.65 | 29.37 | 29.68 |
| German | 16.69 | 6.00 | 6.60 | 6.36 |
| French | 8.01 | 4.70 | 4.38 | 4.70 |
| Spanish | 5.03 | 4.40 | 5.24 | 5.13 |
| Polish | 12.84 | 7.43 | 6.35 | 6.35 |
| Ukrainian | 14.11 | 10.34 | 10.34 | 10.66 |
| **All** | **15.48** | **11.55** | **11.09** | **11.28** |

- int8: clear gain (95% interval -5.24 to -2.79 points), about 17% faster, peak memory 1.32 to 1.53 GB. No words from silence, noise or hum, and word times match the current model.
- fp32: no measurable gain (-0.04 to +0.47), and slightly worse on clean English. Adopted so Windows and Linux share one release. CPU and CUDA gave the same overall rates.
- fp16 scored 11.20 on CUDA with a 1.5 GB download. Deferred to v0.5.3 because it needs a new precision path.
- **Not established:** CUDA speed and VRAM (another test was using the GPU), Linux, and real long meetings.
- The upstream author changed these files three times on 16-17 December. Pin `12905fe` exactly and don't follow `main`.

## Tasks

### Task 1: Publish the copies

**Files:** `src/ai-addon/model-mirrors.json` (new: upstream repository and commit mapped to ours), `scripts/publish-model-mirror.py` (new), `docs/development/MODEL_HOSTING.md` (new runbook).

- File lists and checksums come from the existing lock files and `speakrs-model-files.json`; don't keep a second copy of them.
- The script downloads each file from upstream, checks size and SHA-256, uploads it with the model card and licence files, tags the commit, then downloads it again without a token and re-checks it. It refuses to replace or delete an existing file or tag.
- Use a fine-grained Hugging Face token limited to writing to `avanevis`, requested through the private secret card. Never store or log it, and revoke it afterwards.

### Task 2: Move Windows/Linux to the new Parakeet release

**Files:** `src/main/transcription-engine-catalog.js`, the four ONNX locks in `build/parakeet/`, `src/main/parakeet-setup.js`, `src/main/meeting-manager-client.js`, `src/main/transcription-engine-resolver.js`, `backend/meetings/normalization.py`, and their tests.

- `12905fe` becomes the model identity for all four ONNX adapters. Update file pins and lock digests, and remove `ONNX_MODEL_DOWNLOAD_REVISION`.
- Saved transcripts made with `8f23f0c` must stay valid in both the JS and Python checks. Today each adapter accepts only one revision.
- Jobs queued or failed under the old revision must move to the new one after Repair, not become stuck.
- A missing new model with an old one present must show as outdated with **Repair**. Bundled CPU installs would otherwise show as never set up.
- Remove the old model folder only after its replacement is verified, separately for `8f23f0c` (fp32) and `8f23f0c-int8`.
- Build on `5399120`, which changed how Repair reuses model files.

### Task 3: Our copy first, upstream second

**Files:** `src/ai-addon/download-helpers.js`, `src/main/parakeet-setup.js`, `src/ai-addon/diarization-setup.js`, `src/ai-addon/speakrs-pack-spec.js`, `src/ai-addon-state.js`, and their tests.

- One shared helper returns the download addresses in order, and both setup paths use it.
- Switch to upstream only when our copy answers HTTP 401, 403, 404, 410 or 5xx. Download errors need to expose the status code for this.
- Don't switch after a cancel, connection failure, full disk or checksum mismatch. Discard any partial file when switching.
- No new download hosts are needed. Keep the allowlist exact.
- Point the Speakrs `attribution` link at our page. The current link returns 404.

### Task 4: Check every download weekly

**Files:** `scripts/check-pinned-downloads.js` (new), `.github/workflows/ci.yml`.

- Add a job to the existing Monday schedule and manual runs. It checks every pinned address: both copies of the speech models, Summaries & Chat models, llama.cpp and Python wheels. It compares size, and SHA-256 where the host reports it, without downloading model files.
- A missing or changed file fails the job and names the address. Retry temporary errors first.
- Also run it before each release. Scheduled jobs only run from `master`, so the weekly check starts once v0.5.1 is merged.

### Task 5: Docs and release checks

**Files:** `THIRD_PARTY_NOTICES.md`, `docs/development/LOCAL_AI_MODEL_CATALOG.md`, `docs/development/contracts/local-ai.md`, `docs/development/V0_5_1_RUNTIME_UPGRADES.md`, `docs/releases/v0.5.1.md`, `todo.md`.

- Correct the notice that says Speakrs comes from an AvaNevis release, and tell users about the Repair download in the release notes.
- Checks stay short: focused tests, the full JS and Python suites, and one real run of the changed setup path. The earlier v0.5.1 release testing is not repeated.

## Results (2026-12-17, Windows 11)

| Check | Result |
|---|---|
| Publish, then download again without a login | 80 of 80 files match their pins |
| Second publish of the same files | Refused, as intended |
| `check-pinned-downloads.js` | 278 of 278 addresses available and unchanged |
| CPU Repair over a stand-in v0.5.0 model folder, through the app's setup code | `repair-required`, then `ready`. All files came from `avanevis`, and the old folder was removed |
| Transcription with those downloaded files, CPU | Correct text for eight clips in six languages |
| Our repository missing (401), our commit missing (404) | Both moved on to the original and passed the checksum |
| Speakrs files through the app's downloader | 69 of 69 from `avanevis` |
| JS and Python suites | Passed |

The Repair run used a placeholder for the bundled runtime and skipped the device probe; transcription was run separately.

**Not run:** the packaged app with these changes, GPU Repair with the new model, GPU speed and memory, Linux, macOS, and a long recording.

**Checked later on 2026-12-17:** GPU and CPU Repair from v0.5.0 and a short transcription on each passed in the packaged Windows app at `3fe48f2` ([Windows smoke](../../development/V0_5_QUALIFICATION.md#windows-x64-v051-smoke-2026-12-17)). On macOS, new setup from our copies and an existing `v0.5.0` Parakeet install passed on a local unsigned build ([macOS smoke](../../development/V0_5_QUALIFICATION.md#macos-apple-silicon-v051-smoke-2026-12-17)). With the new Windows/Linux model, GPU speed and memory, Linux and a long recording are still not run.

## Keeping it up to date

See the [model hosting runbook](../../development/MODEL_HOSTING.md).

## Risks

- **Late change to v0.5.1:** model identity, Repair and queued jobs all change after most release testing. The installers must be rebuilt.
- **GPU users download 2.5 GB for no measured gain:** accepted to keep one release. v0.5.0 GPU users already need Repair for v0.5.1.
- **Hugging Face outage:** both copies are on the same service, so setup fails until it recovers. Installed models keep working offline.
