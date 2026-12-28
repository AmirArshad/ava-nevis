# Local AI Add-ons Manual Checklist

Use this checklist when validating speaker identification or local summaries on target hardware.

## Privacy And Network

- [ ] Confirm no network activity occurs during transcription, diarization, or summary generation.
- [ ] Confirm network activity occurs only when the user explicitly starts Parakeet, Speakrs, or Summaries & Chat setup, or uses an external link. Account for scheduled update checks and any enabled automatic update downloads on Direct builds.
- [ ] Idle packaged app in a disposable profile for at least 5 minutes with connection capture: expect only GitHub update traffic on Direct builds and no app-initiated update traffic in Store builds. Check for any spellcheck dictionary request, including `redirector.gvt1.com` (`H-16`). Use the [H-9 qualification record](../../docs/development/V0_5_QUALIFICATION.md) for dated Linux, macOS and Windows (Direct and Store) capture results. Check that misspelled text has no underlines.
- [ ] Confirm Speakrs pinned model-file downloads occur only when the user explicitly starts **Speakrs** setup.
- [ ] Confirm no Hugging Face token is requested, stored, or logged by Speakrs or Summaries & Chat.
- [ ] Confirm bearer tokens, legacy `Authorization: token ...`, `token=` / `access_token=` / `api_key=` values, `X-Api-Key`, and URL credentials are redacted from setup/runtime errors.

- [ ] Confirm **Support AvaNevis** appears in Direct builds and opens the expected GitHub Sponsors page only when clicked. Confirm it stays hidden and keyboard-inaccessible in MSIX. For future Flathub and Mac App Store builds, verify visible and hidden respectively.

## Windows & macOS Speakrs Speaker Identification

- [ ] Use Windows 10/11 x64 with NVIDIA GPU (CUDA PTX JIT) or Apple Silicon macOS (CoreML-only; confirm Intel macOS is unsupported for speaker identification).
- [ ] Start speaker setup explicitly from Settings (no Hugging Face token field) and confirm pinned Speakrs 0.8 model files download under Electron `userData/ai-addons/models/diarization/speakrs`.
- [ ] Cancel speaker setup during download/validation and confirm setup returns to Not configured (or preserves a prior Ready install) and partial `.download` files are removed.
- [ ] Validate setup from Settings and confirm status becomes Ready.
- [ ] Record and transcribe a meeting with 2-4 speakers and confirm speaker-guided transcription uses `cuda` (Windows) or `coreml` (macOS) with no CPU fallback.
- [ ] Confirm normal transcript remains saved if diarization fails, and `*.speakers.json` is written when diarization succeeds without any token values.
- [ ] Confirm History shows a per-recording speaker-identification failure message if guided transcription falls back to normal transcription.
- [ ] Confirm current transcript and History transcript show speaker labels.
- [ ] Attempt a second diarization/summary run while one local AI backend is active and confirm the app serializes work instead of launching concurrent GPU-heavy processes.

## Summary Setup And Generation

- [ ] Start summary setup explicitly from Settings.
- [ ] Confirm Settings shows progress and **Cancel setup** while runtime/model setup is active.
- [ ] On Direct builds, cancel summary setup during runtime download and confirm partial `.download` files and newly staged runtime artifacts are removed.
- [ ] Cancel summary setup during validation after a previously ready install and confirm the existing model/runtime remain Ready.
- [ ] On Direct builds, confirm the pinned llama.cpp runtime downloads, verifies, and extracts before the model is marked ready.
- [ ] On Direct builds, confirm unsafe or unparseable ZIP/`tar.gz` runtime entries are rejected before extraction.
- [ ] On Direct builds, confirm runtime archives extract into a cleaned staging directory and summary execution uses the extracted `llama-cli` location with adjacent native libraries intact.
- [ ] On MSIX, confirm the bundled CUDA 13.5 llama.cpp loads with the matching system CUDA 13 Toolkit, and setup downloads only GGUF weights.
- [ ] Confirm the pinned GGUF model downloads through Hugging Face `huggingface_hub` HTTP with Xet disabled on Hugging Face-hosted artifacts and checksum-verifies before Ready.
- [ ] Confirm Hugging Face model downloads write temporary files only under the managed summary cache and checksum-verify before moving into place.
- [ ] Cancel summary setup during the Hugging Face model download and confirm the downloader subprocess exits, partial files are removed, and no Hugging Face token is used.
- [ ] Generate and regenerate a summary from History.
- [ ] Confirm `*.summary.json` and `*.summary.md` are written and referenced in meeting metadata.
- [ ] Confirm Summary tab reopens the saved summary after app restart.
- [ ] Confirm Copy and Save actions export the saved Markdown summary.
- [ ] Modify/regenerate a transcript and confirm stale summary warning appears until summary is regenerated.

## Long Meeting Validation

- [ ] Validate a 30-60 minute meeting with 2-4 speakers on Windows CUDA.
- [ ] Validate a 30+ minute Apple Silicon Parakeet v3 Metal transcription for transcript completeness, including the ends of chunks and the final segment.
- [ ] Validate a 1-2 hour transcript summary with the default profile.
- [ ] Validate Concise, Balanced, Detailed, and Action items profiles reuse the installed model.
- [ ] Record processing time, peak RAM/VRAM, model sizes, and quality notes.

## Speakrs Speaker Identification UI & Legacy Cleanup

- [ ] Settings shows Speakrs as the sole speaker-identification option (no engine selector or Hugging Face token field).
- [ ] New-user Record-tab banner **Label speakers automatically** opens Speaker Identification setup (no token field). It appears only once Parakeet is ready and can be dismissed.
- [ ] Legacy Pyannote installations (`manifest.diarization.engine === 'pyannote'`) normalize cleanly on load to Speakrs (`notConfigured`) without throwing, and obsolete `dependencies/diarization/` and `tokens/diarization-huggingface-token.bin` are cleaned up without touching recordings, transcripts, or historical `ai.diarization` metadata.
- [ ] Remove deletes Speakrs models and any legacy private ORT tree while preserving Parakeet and Summaries & Chat installations.
- [ ] Setup/Remove is rejected while setup is running or compute/preload/GPU-runtime work is pending. A job that starts after setup is queued must not begin exclusive deletion.
- [ ] Packaged missing bundled `speakrs-cli`: the Record banner and Settings show “Speaker Identification components are missing. Reinstall AvaNevis to restore them.” Set Up is disabled for Speakrs (it cannot restore the bundled binary). Do not tell the user to re-run speaker setup. No Python `FileNotFoundError` or traceback. Dev-mode missing CLI keeps the dev copy and does not show Reinstall AvaNevis.
- [ ] Windows Speakrs setup: no token field; downloads the pinned native Speakrs 0.8 model files; Ready; a new recording uses native CUDA guided transcription and writes `*.speakers.json` without token values.
- [ ] macOS Speakrs setup: Apple Silicon CoreML-only (no CPU fallback); no token field; Ready; a new recording uses `coreml` guided transcription and writes `*.speakers.json`.
- [ ] Settings > About credits Speakrs (Apache-2.0). Open third-party notices includes the Speakrs pack table and bundled `speakrs-cli`.

## Linux Core Beta and gated AI add-ons

- [ ] Verify on the H-9 Linux NVIDIA host that Speakrs uses the live driver gate (Turing or newer, 525.60.13 or newer). Set up the model pack, cancel and retry, and verify only the driver library is mapped.
- [ ] Test Summaries & Chat separately with a compatible CUDA 13 driver and the pinned CUDA 13.5 runtime. Verify Generate Summary and Chat, including runtime isolation, cancellation and preservation of an existing summary or Chat thread.
- [ ] On CPU-only Linux, verify recording and Parakeet CPU work while each unavailable AI add-on explains its own requirements.

The following Phase 0–5 rows document the historical pre-Task-5 Linux
unsupported behavior and must not be read as a permanent Linux-summary
deferral.

- [x] **Phase 0:** catalog status is `unsupported` (`tests/js/linux-platform-selection.test.js`).
- [x] **Phase 4:** Settings cards are visually greyed; Set Up / Install Model / Validate / Remove / Switch / token fields disabled from initial HTML and guarded again after status; Home AI add-on CTA starts disabled and does not offer setup; History Generate Summary stays disabled after startup status refresh; unsupported footprints show `Runtime: disabled`; Linux-specific future-version copy is shown. Evidence 2026-08-27: exact copy pinned in `linux-platform-selection.test.js`; `.ai-addon-card.is-unsupported` in `styles.css`; token/speaker-count hidden (`shouldOfferDiarizationSetupFields`); initial and status-driven gates covered in `ai-addon-ui-helpers.test.js` / `history-detail-helpers.test.js`; `generate-summary` rejects unsupported before spawning meeting-manager preflight. Live Settings chrome was not screenshot this session.
- [x] **Phase 5 packaged fail-closed (2026-08-28):** AppImage and pacman `AVANEVIS_SAFESTORAGE_SMOKE=1` payloads report `diarization.supported: false` and `summary.supported: false` with the Linux future-version reason strings. Setup/generate cannot start from those main-process gates. **Note (v0.5.3):** the smoke hook was removed with the unused token storage, so this row cannot be re-run.
- [x] **Phase 5 packaged Settings UI (Omarchy AppImage, 2026-08-28):** Speaker Identification and Meeting Summaries cards are `.is-unsupported` with **Unsupported** badges and the decision-12 status strings. Set Up / Install Model / Validate / Remove / engine radios / Home Set Up / History Generate Summary are `disabled`. Force-clicking Setup does not start a download. `generate-summary` IPC rejects with `Local summaries are not available on Linux in this version. They will return in a future Linux update.` Home add-on CTA stays `display: none`.
- [ ] **Windows/macOS regression row (pre-merge review 2026-08-28):** **Generate summary** in History starts `disabled` in the HTML and is enabled from add-on status. Confirm on Windows and macOS that it becomes clickable on a normal launch, **and** that it is still clickable when the status probe fails (temporarily break `getAiAddonStatus`, e.g. by pointing the add-on root at an unreadable path): clicking must show the setup message with an **Open AI Add-ons in Settings** button rather than doing nothing, and must not open Settings by itself. An authoritative `unsupported` status must still leave it disabled with the platform copy.
- [ ] **Historical v2.9 scope:** Linux summaries were initially deferred and later qualified separately under Task 6. Use the current H-9 rows above for v0.5.0.

## Linux v2.9 Speakrs (CachyOS x86_64 + RTX 4070 — Task 5)

> **Superseded in v0.5.0 (H-7):** Linux Speakrs is driver-only. It needs no managed CUDA 12 runtime, un-greys when the live `nvidia-smi` reading passes (`>= sm_75`, driver `>= 525.60.13`), and `speakrs-cli` runs with no `LD_LIBRARY_PATH`. Rows below that mention the managed CUDA 12 preflight, the ORT/wheel closure or `runtimes/speakrs-ort` are v2.9 history. The current acceptance row is **v0.5.0 driver-only Speakrs** below.

Core Beta Omarchy remains fail-closed for add-ons. On the accepted CachyOS + RTX 4070 profile, Speakrs may un-grey only after managed CUDA 12 preflight succeeds. Linux mode is CUDA-only and Speakrs-only: Pyannote has no visible card or token UI, while summaries stay greyed `unsupported`. Do not treat CI CPU fixture smoke as this row.

- [x] **Packaged setup:** Set Up Speakrs downloads the Task 4 model pack + ORT/wheel closure; Ready only after full-hash validation. `SPEAKRS_MODE=cuda`. No Hugging Face token field. Evidence 2026-09-03 is in the compatibility matrix.
- [x] **Validate / repair:** Validate and repair re-hash catalog pins (not `install.json` hashes) and remain Ready only when CUDA preflight still passes. Evidence 2026-09-03: missing ResNet repaired to Ready.
- [x] **Guided transcription:** A new recording uses CUDA guided transcription and writes `*.speakers.json` without token values. Whisper device is recorded separately from `diarization.device`. Evidence 2026-09-03: persisted CUDA/float16 fixture and CUDA sidecar.
- [x] **Normal-transcript fallback (RE-OPENED 2026-09-03 by adversarial review):** Guided failure persists an ordinary transcript plus diarization error metadata; it does not discard the meeting. **Packaged CachyOS rerun 2026-09-03:** with `features.diarization.status: "error"` recorded before transcription after moving the managed ResNet aside while the Ready manifest remained, meeting `20260903_125307` saved an ordinary CUDA/`float16` transcript, no `.speakers.json`, and concise `ai.diarization` (`status: "error"`, model `speakrs-community1-vbx`, `completedAt`, `error: "Speakrs model pack is not installed."`, `segmentsPath: null`). History showed the per-recording error line exactly once; the unavailable progress line appeared exactly once. Earlier failed fixtures remain historical in the compatibility matrix.
- [x] **Never-installed negative case (new, required — this is the regression the review caught):** With Speakrs removed, the packaged CachyOS rerun 2026-09-03 captured `features.diarization.status: "notConfigured"` for meeting `20260903_124835`, and captured `"downloading"` while a Speakrs pack setup was in flight for meeting `20260903_124956`. Both produced ordinary CUDA/`float16` transcripts; neither meeting has an `ai.diarization` key in `meetings.json`, History has no "Speaker identification failed for this recording" banner, and the transcription progress logs have no "Speaker identification is unavailable" line. **macOS arm64 rerun 2026-09-04:** fresh packaged profile meeting `20260904_093701` recorded `notConfigured` / Speakrs `cliPresent: true`, completed normal MPS/`float16` transcription, has no `ai` key, and produced no `*.speakers.json`; UI had no failure banner or speaker labels. **Windows x64 rerun 2026-09-04:** fresh packaged profile meeting `20260904_120000` recorded `notConfigured` / Speakrs `cliPresent: true`, completed normal CUDA/`float16` transcription, has no `ai` key, and produced no `*.speakers.json`; UI had no failure banner, unavailable line, or speaker labels.
- [x] **Cancel / quit:** Fresh rebuilt `linux-unpacked` run on 2026-09-03 observed the packaged `speakrs-cli` child in its POSIX process group. Cancel returned `{ success: true, cancelled: true }`, left the meeting failed with `Cancelled by user`, removed guided temp output, and left `busyCount: 0`; sending quit during a live Speakrs child exited the app and both child processes with no lingering CLI or guided Python process.
- [x] **Remove / Speakrs-only UI:** Remove deleted only `models/diarization/speakrs` and `runtimes/speakrs-ort`; managed CUDA and Whisper caches stayed (2026-09-03). **Superseded DOM evidence:** Pyannote cards could paint because `display:flex` beat `hidden`; after rebuilding, Settings visibly showed Speakrs only, Pyannote text/cards were not painted or keyboard-reachable, and Home also contained no visible Pyannote. The historical summary-unavailable styling in that run predates the reactivated Task 6 lane. Main-process Linux Pyannote rejection remains in place.
- [x] **Fail-closed preflight:** On the rebuilt packaged app, removing the managed CUDA tree and restarting produced `checkCUDA.runtimeLoadable: false` / `statusCode: "missingLibraries"` and a diarization card with `status: "unsupported"` plus the managed CUDA 12/GPU reason; no CPU fallback was offered. Non-ready probe statuses and non-x64 admission remain covered by `linux-cuda-transcription-admission.test.js`.
- [x] Record hashes, device, sidecar schema, and child-process cleanup in `docs/development/V2_9_DEPENDENCY_COMPATIBILITY.md`. Evidence for the 2026-09-03 packaged Linux rerun, the 2026-09-04 macOS negative case, and the 2026-09-04 Windows x64 meeting `20260904_120000` is recorded there; the earlier `20260903_110001` metadata omission remains a superseded historical failure. Task 5 is accepted.

### v0.5.0 driver-only Speakrs (CachyOS x86_64 + RTX 4070 — H-7)

- [x] **Driver-only setup and run (2026-12-11):** In a disposable packaged profile with no `ai-addons/cuda` tree and a decoy `libcuda.so.1` on the ambient `LD_LIBRARY_PATH`, Speaker ID showed `supported: true`, Set Up reached Ready, and an imported `speakrs-two-speaker-16k.wav` completed guided diarization (`device: cuda`). `/proc/<pid>/maps` of every `speakrs-cli` showed only the driver's `/usr/lib/libcuda.so.620.85.02` (plus `libnvidia-ptxjitcompiler` during setup validation), no `.so.12`, and no decoy; its environment had no `LD_LIBRARY_PATH`. Evidence: `docs/development/V0_5_QUALIFICATION.md` H-7 section.
- [x] **Upgrade continuity:** A seeded leftover managed CUDA 12 tree (no older CUDA 12 Summaries & Chat runtime) was removed at the next start. Existing speaker names and `ai.diarization` metadata stayed byte-identical through that start and through a second Speaker ID run on another recording.
- [ ] **Fail-closed on other hardware:** a pre-Turing GPU or a driver older than `525.60.13` shows Speaker ID unsupported with the driver/GPU reason and no CPU fallback (unit-tested only; no such host here).

## Historical v2.9 Linux Qwen summaries (CachyOS x86_64 + RTX 4070 — Task 6)

The runtime decision and packaged inference evidence are recorded, including
the quit-during-metadata row. Reuse the existing Windows/macOS summary flow
and shared queues. Do not substitute CPU, Vulkan, SYCL, ROCm, cloud, or
ambient `LD_LIBRARY_PATH` behavior.

- [x] Pin and document the Qwen GGUF and Linux CUDA llama.cpp runtime: immutable HTTPS URLs, exact sizes and SHA-256 values, licenses, archive layout, Qwen3.5 compatibility, reasoning-disabled flags, and the complete verified shared-library closure. Catalog and evidence: [`V2_9_DEPENDENCY_COMPATIBILITY.md`](../../docs/development/V2_9_DEPENDENCY_COMPATIBILITY.md).
- [x] Setup is explicit and local-only: managed `userData` cache, allowlisted downloads, safe staged extraction, full-hash validation, no Hugging Face/diarization token access, and cancellation cleanup that preserves any prior valid install. Automated structural coverage and packaged setup/Ready evidence passed.
- [x] Status remains `unsupported` unless Linux x86_64 NVIDIA detection, managed CUDA admission, runtime/model integrity, and packaged-path validation all pass. Generation uses `aiComputeActionQueue` and the shared GPU resource queue, with wall-clock cancellation and quit cleanup. Packaged status/generation evidence passed on 2026-09-03.
- [x] Packaged CachyOS + RTX 4070 acceptance: a measured 305-second idle interval preserved summary `ready` status; a controlled quit during metadata finalization preserved the newly generated JSON/Markdown sidecars and `meetings.json` metadata (`completed`, `balanced`, model, `generatedAt`, `sourceTranscriptHash`, and both sidecar paths). The app, `meeting_manager`, summary, and lock-helper children all exited. Full hashes, runtime paths, CUDA/device details, cancellation, and the earlier approximately 15-second / 6,250 MiB inference evidence are in the compatibility matrix. The CUDA-probe quit row is accepted; Task 5 and the Linux-AI lane were accepted on 2026-09-04.
- [x] Quit during the in-queue CUDA probe: on the rebuilt packaged app, a delayed `nvidia-smi` wrapper stalled a live probe behind a three-level tree (`python(cuda_probe)` → `sh(wrapper)` → `sleep`), and quit was issued through the app's own tray `Quit AvaNevis` item over `com.canonical.dbusmenu` — a native click handler path, not CDP. Four consecutive runs quit 138–206 ms into the live probe window; exact-PID snapshots before and after each quit show the app, probe, wrapper, and `sleep` grandchild all gone with zero survivors in the probe's process group. Drain was clean (`AI_ADDON_SETUP_CANCELLED` at the post-probe abort check, ~1 s exit, no drain-timeout or GPU-repair warning), `meetings.json` and both sidecars stayed byte-identical with no `.tmp` leftovers, and a post-quit relaunch still reported summary `ready` with the meeting `completed`. Regression lock: `Linux CUDA probe owns a process group so quit reaches nvidia-smi descendants` in `tests/js/linux-cuda-gpu-runtime-service.test.js`.

### v2.9 renderer refresh regression

- [ ] At desktop and narrow widths, Speaker Identification and Summaries & Chat retain their full unsupported reason copy without truncation.
- [ ] Unsupported badges, cards, engine radios, setup/validate/remove actions, and **Generate summary** in History retain disabled styling with a visible disabled state.
- [ ] Keyboard focus never lands on disabled Linux add-on controls; enabled navigation and Settings controls retain a visible focus ring.
- [ ] Reduced-motion mode does not alter unsupported visibility or enable any add-on control.

## Failure Modes

- [ ] With no summary model, **Generate summary** shows a setup message with an **Open AI Add-ons in Settings** button, stays on the recording and does not start generation.
- [ ] Runtime missing `llama-cli` keeps summary setup out of Ready.
- [ ] Checksum mismatch keeps summary setup out of Ready and explains the mismatch.
- [ ] Untrusted summary/runtime download host keeps setup out of Ready.
- [ ] Unsafe ZIP entries that escape the extraction directory are rejected before extraction.
- [ ] Summary generation failure leaves transcript files unchanged.
- [ ] A long diarised recording (two hours or more, with timestamped speaker lines) summarises with the default profile and never shows "Local summary server returned HTTP 400".
- [ ] With a model whose runtime needs Repair, **Generate summary** and a Chat question both refuse with "This model needs Repair before it can run." and a button that opens Repair in Settings. No model process starts.
- [ ] A retired model, or a model on a device where Repair is unavailable, still generates on its installed runtime.
- [ ] **Per-model runtime folder (Windows, macOS):** With an install whose runtime sits only in `ai-addons/models/summary/<id>/runtime/<platform>-<arch>` (no shared `b13368` folder), an active model shows **Repair** and refuses to run until repaired; a retired model on the same layout still generates. Repair downloads the pinned build into the shared folder and removes the per-model folder after it validates.
- [ ] A failed summary shows a plain sentence with a next step and a Details line holding only error type, prompt tokens, context size, model and runtime build. No transcript text and no server text appears in the UI or the log.
- [ ] Cancel a running summary and confirm its `avanevis-summary-*` temp folder is removed straight away, not at the next launch.

## Historical v3.1 Summaries & Chat Model Library, Tags, Speaker Naming & Streaming Chat

- [ ] **Model library (Settings → AI Add-ons → Summaries & Chat):** Download Qwen3.5 9B and a second model (e.g., Qwen3.5 4B or Gemma 4 E4B on Apple Silicon), confirm shared runtime reuse, switch **Default** with **Set as default**, and confirm **Inkling 2 Mini** stays gated (`Unavailable`).
- [ ] **Memory fit & single-slot switching:** Verify memory fit guidance displays cleanly, switch models between Chat threads and **Prepare summary**, confirm the prior model process releases memory before the next loads, and confirm **Free memory** / Chat **Unload** release the resident server.
- [ ] **Model removal:** Remove a non-default model and then the default model (choosing a replacement when 2+ remain); confirm saved summaries and Chat conversations remain readable and disk space is reclaimed.
- [ ] **Recording tags & templates:** Assign tags from Record, Import, an open recording on Home and in History, and Prepare summary; filter History and Chat by tag; generate a summary and verify the tag-specific sections and non-blocking tag-mismatch **Regenerate** banner after changing tags.
- [ ] **Speaker naming:** Use **Name speakers** in the message on Home, or the speakers button (**3 speakers**) above the transcript on Home and in History, with timestamped voice previews; verify names propagate to History, FTS5 search, Chat citations, summaries, and `.md`/`.txt`/`.srt`/`.vtt` exports without modifying the raw `.md` transcript on disk.
- [ ] **Streaming Chat & honest recovery:** Ask a question with live streaming (`Stop` cancels cleanly), verify clickable `[Title · MM:SS]` citations seek playback, and verify date-filter / `no_matching_excerpts` / `insufficient_evidence` notices offer actionable recovery buttons (**Search all recordings**, **Reset filters**, **Retry**).

## v3.2 Model Compatibility, General Chat, Format Picker & Structured JSON Export

- [ ] **Compact installed-first 11-model catalog & device fit:** Run **Check this device** in **Settings → AI Add-ons → Summaries & Chat**; confirm **Installed** (default first), **In progress** / **Needs attention** (when applicable), **Available**, and a collapsed memory-restricted disclosure render with plain fit badges (**Verified fit**, **Compatible**, **Tight fit**, **Needs more memory**) across all 11 curated models (including `Qwen4-35B-A3B`), 12 GB GPUs (`12,282 MiB`) classify `gemma-4-12b` and `bonsai-2.5-27b-q2-0` as **Compatible** while hard-blocking `qwen4-35b-a3b`, and the legacy hidden footprint element stays hidden.
- [ ] **Unload-before-download & check prompt:** While a Chat model is loaded in memory, trigger **Download**, **Check setup**, or **Set as default** on another model; confirm the **Unload loaded model?** modal appears, **Cancel** preserves focus without tearing down the list, and **Unload & Continue** releases VRAM before proceeding.
- [ ] **3-tier Chat router, `Title · Summary` citations & General chat:** Verify full-transcript fit on a 1–3 recording scope, conversational follow-up resolution (`"Go deeper..."`), `Title · Summary` citation pills opening the History Summary tab, and **No recordings (General chat)** / **Clear recording context** / **Ask without recordings** answering locally with zero citations and mode-switch history isolation.
- [ ] **Compact adaptive Speakers drawer (≥5 s voice samples) & Summary format picker:** Verify History **Speakers** renders compact single-line rows (timestamp preview button without a stacked `Sample` sub-label, using a ≥5 s speech segment when available), opens by default only for 1–2 speakers when at least one is unnamed, auto-collapses for 3+ speakers with named chips + `+N` overflow + `N unnamed`, preserves manual expand/collapse per recording attempt (resetting on re-transcription), and confirm **Prepare summary** always shows **Summary format** for both tagged and untagged recordings without modifying the recording's saved tag.
- [ ] **Structured JSON (`.json`) export:** Export a recording via **Save transcript as → Structured JSON (`.json`)** with **Include speaker labels** both checked and unchecked; confirm `schemaVersion: 1` (`avanevis-transcript`), valid caption cues (or graceful `missing`/`stale` degradation), completed summary data, speaker-hash omission when speakers are excluded, and zero host filesystem paths.

## v0.5.3 second half of Phase 3: transcription, set-up, search, Chat, export and installer

Run this once per platform with a test profile, from source or in a packaged app. A line is ticked when it passed on Windows; the result line at the end says what is open elsewhere.

- [x] Cancel the Parakeet set-up and a summary model set-up during the download. Both end at once, nothing is shown as an error, and no file or record of the cancelled set-up is left.
- [x] Import a recording of about 15 minutes, cancel its transcription, cancel once more, then select **Retry transcription**. The second cancel changes nothing, and the new transcription finishes.
- [x] Search for a word of the transcript, and for a word that is not there.
- [x] Ask the first question of a new chat and stop it. No "New chat" stays in the list. Enter and a held Enter key do not stop a running answer.
- [x] Ask a question, get an answer with a source, then stop a second question while it is being written. The first answer stays, and the text of the second question is back in the box.
- [x] Open a summary in a right-to-left language and ask Chat a question in it. Headings, lists and numbers run right to left, and `some_file_name` keeps its underscores.
- [x] Identify the speakers of a recording, leave one interrupted recording unrecovered, and export the ZIP. No file in it holds a folder of this computer, and the result names the interrupted recording.
- [x] Quit in the middle of an export of some gigabytes. The app ends, and no ZIP and no temporary file is left.
- [x] Run Repair on the summary model, cancel it, and run it again. The model works after both.
- [x] End the app from the task manager while a Chat model is loaded. No `llama-server` is left, at the latest after the next start.
- [x] Record two people who take short turns. The first word of each turn is in the transcript, once. For Windows and macOS: marked done by the owner on `2026-12-23`; no measurements were recorded.
- [x] Rename a speaker, then search for the new name.
- [x] Windows: pin an older AvaNevis to the taskbar and upgrade. The pin and the desktop shortcut show the new icon. Marked done by the owner on `2026-12-23`; no measurements were recorded.

**Windows result (`2026-12-22`):** Windows 11 with an NVIDIA GPU, from source, at `2ec35d2e`, with Parakeet on the CPU, Bonsai 2 9B and Speakrs. All ticked lines passed. The Persian summary was a hand-written file, because no summary model writes Persian; the Persian Chat answer was real. The installer, unsigned, ran in Windows Sandbox: from `v0.4.1`, from `v0.5.2` as a silent update and for all users, and as a clean install. Each time Windows gave the new icon for the desktop, Start menu and pinned shortcuts, a deleted desktop shortcut stayed deleted after the silent update, and the uninstall left no app file and kept the user data. The pins there were made by copying the shortcut, so a pin made by hand is still open. The export was run again on the final code, with a chat file that Windows refuses to read. The check for a leftover server changed after these runs and is covered by automated tests only.

**macOS result (`2026-12-23`):** Apple Silicon, signed app built from `c65408ae`. All lines that do not name Windows passed, with Parakeet, Qwen3-ASR 0.6B, Bonsai 2 9B and Speakrs. That includes the search for a renamed speaker. The two people with short turns were synthetic voices, so that line stays open for real ones. The Persian summary was a hand-written file. After the app was ended with a loaded model, one `llama-server` was left, and the next start ended it. The cancelled Repair was run again on `0911e1eb` with a damaged runtime, because the first time it was finished before the cancel: it stopped after 1.8 s and still asked for Repair, and after the second Repair the model answered a question.

**Windows result (`2026-12-23`):** packaged app from `0911e1eb` with Speakrs. Renaming a speaker and searching for the new name passed. Short turns were tried with synthetic voices only: with two similar voices all 12 first words were there, with two clearly different ones 11 of 12. For two real people the owner marked the line as done.

**Linux result (`2026-12-23`):** CachyOS with an RTX 4070, packaged app from `a8387897`, with Parakeet, Bonsai 2 9B for the cancelled set-up, Qwen3.5 9B and Speakrs. All lines that do not name Windows passed, except the short turns. The import that was cancelled and retried had 25 minutes of audio, and the export that was quit had 3.5 GB. The two people with short turns were synthetic voices. Every turn was in the transcript, but Parakeet misheard the start of one ("Ray" for "Great") and of the sentence after it, so that line stays open. The Arabic summary was a hand-written file, the Arabic Chat answer was real. The runtime was damaged on purpose, and its Repair was cancelled in the download: it stopped after 0.1 s and still asked for Repair. A second Repair, started by the test and not with the button, downloaded the runtime again, and after a restart the model answered. Repair with the button was run on files that were already whole; Chat could be used right after it. After the app was ended with a loaded model, one `llama-server` was left, and the next start ended it.

## v0.5.3 last fixes of Phase 3

Run this once per platform with a test profile, from source or in a packaged app. A line is ticked when it passed on Windows.

- [x] Choose Qwen3-ASR, restart the app, and import a recording before you open Settings. It can be confirmed after about a second.
- [x] Import a long recording with Qwen3-ASR and cancel it while it runs. It ends at once as cancelled, with no `crispasr` or `ffmpeg` process and nothing in the temporary folder. The recording stays.
- [x] Play a recording and delete another one. The first one keeps playing, and only the deleted one loses its check mark.
- [x] Open the audio file of one recording in a program that locks it, then export the ZIP. The export succeeds and names that recording, and the ZIP opens.
- [x] Ask Chat a question with a month in it. The answer says which period was searched. **Search everything** asks the same question again without the period.
- [x] Make one short recording with microphone and desktop audio, and read its transcript.
- [x] macOS: make one recording and stop it. It ends without an error. Passed `2026-12-23`.

**Windows result (`2026-12-22`):** Windows 11 with an NVIDIA GPU, from source, at `1dd3852f` with Electron `46.0.0-beta.7`, Parakeet on the CPU, Qwen3-ASR 0.6B and Bonsai 2 9B. All ticked lines passed. The job that was cancelled had 90 minutes of audio.

**macOS result (`2026-12-23`):** Apple Silicon, signed app built from `c65408ae`. All lines passed, the macOS line in all three capture modes. The job that was cancelled had 94 minutes of audio, was answered in 0.1 s and left no process. For the export, one audio file was made unreadable instead of locked, because macOS does not lock files that way.

**Linux result (`2026-12-23`):** CachyOS with an RTX 4070, packaged app from `a8387897`. All lines that do not name macOS passed. The job that was cancelled had 3 hours of audio: it ended after 0.3 s as cancelled and left no process and no temporary file. For the export, one audio file was made unreadable instead of locked, as on macOS.

## v0.5.1 Onboarding, Downloads, Chat And CUDA 13 Upgrade

Use a disposable profile for each first-launch row. Run the shared rows on packaged Windows Direct, macOS and Linux builds. Rows that need a Store MSIX, macOS or a real CUDA 12 install say so.

### First-launch setup

- [ ] **Fresh profile:** First launch opens setup. Steps are **Set up local transcription**, **Audio & capture defaults**, **Optional local AI add-ons** and **You're ready to record**, with a matching “Step N of M”. On some Windows and Linux systems **Check NVIDIA GPU & CUDA setup** comes first (see below). No download starts before a setup button is pressed.
- [ ] **Skip:** On separate fresh profiles, leave setup from each step with **Skip setup**, the close button, Esc and a click outside the dialog. The app is usable at once, nothing downloads, and setup does not return at the next launch.
- [ ] **Existing users:** With Parakeet installed, a saved or earlier recording (even one since deleted), Speaker Identification ready or a summary model installed, setup does not open after the update.
- [ ] **Run again:** **Settings → About → Run setup again** opens setup, including the transcription step when Parakeet is ready. Closing it returns focus to the button.
- [ ] **Sizes and adapters:** The transcription step shows the download size and free disk space needed for the selected adapter. A new install defaults to CPU on Windows and Linux, and offers NVIDIA GPU only when the GPU and driver qualify. An existing install that needs repair keeps its own adapter.
- [ ] **Microphone test:** **Test mic** shows a live level. It stops when you change step or close setup. On macOS, also check the microphone permission prompt.
- [ ] **Add-ons:** Speaker Identification and Summaries & Chat start only from their own buttons and show their size first. Unsupported hardware shows the requirement and no setup button.
- [ ] **Close during a download:** Close setup while Parakeet downloads. The download continues in the Downloads indicator and finishes as Ready.
- [ ] **NVIDIA & CUDA step (Windows/Linux):** It appears for a pre-Turing GPU, a driver too old for CUDA 13 or a leftover CUDA 12 install. It does not appear with no NVIDIA GPU or with a GPU that is ready.
- [ ] **Windows Store MSIX:** With a compatible GPU but no CUDA 13 Toolkit or cuDNN 9, the CUDA step explains what to install and **Re-check system CUDA** updates it. Setup downloads model weights only.
- [ ] **macOS:** No CUDA step, adapter choice or CUDA wording appears.
- [ ] **Keyboard and screen reader:** Focus stays inside setup and moves to each step title, and the step change is announced.

### Downloads indicator

- [ ] **Every tab:** Start a Parakeet and a Speaker Identification setup. The top bar shows the count and progress on every tab. The popover shows size, speed and time left for each, and **View in Settings** opens the matching section.
- [ ] **Cancel:** Cancel from the popover. The row shows “Cancelling…” and then clears, partial files are removed and an earlier Ready install still works.
- [ ] **Failure:** Disconnect the network during a download. The failure stays visible with a plain message until you select **Dismiss** or a retry from Settings or setup starts.
- [ ] **Reload:** Reload the window during a download. The row returns with working progress and **Cancel**.
- [ ] **Check setup:** Running **Check setup** does not add a row.

### Chat and summaries without a model

- [ ] **Compatible hardware:** Chat shows a **Set up Summaries & Chat** card, and the composer and starter prompts are disabled. Settings opens only when you select the button. While the model downloads, the button reads **View progress**.
- [ ] **Damaged install:** With the summary model's files missing, the card reads **Repair Summaries & Chat**.
- [ ] **Unsupported hardware:** Chat states the requirement and offers **Search History**. There is no setup button and **New chat** is disabled.
- [ ] **After setup:** Chat becomes usable without a restart.

### Parakeet model update

- [x] **Update from v0.5.0:** On Windows and Linux, Parakeet asks for Repair on CPU and on GPU. After Repair, transcription works and old transcripts still open. Apple Silicon keeps its model and needs no Repair. *Windows CPU and GPU Repair and transcription passed `2026-12-17` ([results](../../docs/development/V0_5_QUALIFICATION.md#windows-x64-v051-smoke-2026-12-17)). macOS opened a `v0.5.0` install as Ready without Repair. Linux CPU `int8` and GPU `fp32` (`12905fe`) setup, `v0.5.0` GPU Repair and transcription passed `2026-12-17` ([results](../../docs/development/V0_5_QUALIFICATION.md#linux-x86_64-v051-smoke-2026-12-17)).*

### CUDA 12 to CUDA 13 upgrade

Automated tests cover the plan and its order. These rows need a real install made by a release that used CUDA 12. Back up the profile first.

- [ ] **Windows Direct (real CUDA 12 install):** The card is at the top of **Settings → AI Add-ons** and lists what will be removed, what will be downloaded and the free space needed. **Upgrade to CUDA 13** repairs Parakeet and then each listed Summaries & Chat model. Each works on CUDA 13 afterwards, and the card reports completion and can be dismissed.
- [ ] **Linux (real CUDA 12 install):** Same as Windows. The shared `ai-addons/cuda` tree is removed last, after every model is repaired.
- [ ] **Cancel and retry (real CUDA 12 install):** Select **Cancel after current step**. Models not upgraded yet keep their files. From v0.5.3 they do not start a summary or a Chat answer until repaired: both show "This model needs Repair before it can run." A model whose Repair is unavailable on the device still runs on CUDA 12. **Retry upgrade to CUDA 13** runs only the remaining steps.
- [ ] **Failure (real CUDA 12 install):** Disconnect the network during a step. The upgrade stops there, later steps do not run and the shared Linux runtime stays.
- [ ] **Busy app (real CUDA 12 install):** The upgrade does not start while a recording, transcription, summary, Chat answer or another setup is running.
- [ ] **Windows Store MSIX (leftover CUDA 12 install):** The card gives guidance and **Open GPU Acceleration** only. It has no upgrade button and downloads nothing.
- [ ] **No card:** macOS and profiles without a CUDA 12 install never show it.
