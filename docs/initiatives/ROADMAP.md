# AvaNevis — Product Roadmap

This document outlines what's shipped, what's in flight, and what's planned. AvaNevis (formerly Meeting Transcriber) is a privacy-first local-only audio recorder and transcriber for Windows, Apple Silicon macOS, and Linux x86_64 Core Beta.

## Path to v1.0

**v0.5.6 is the current release.** The later versions below are proposed milestones, with room for smaller releases between them. See [current work](../../todo.md) and the delivery plan.

The test for v1.0 is whether someone can record a long conversation, isolate the few minutes that matter, check what was said and use the result without giving another app their whole library.

| Milestone | What the user can do | Release condition |
| --- | --- | --- |
| v0.5.x · Capture and distribution | Record with independent mic and desktop mute, import audio and transcribe locally in 70 languages with Parakeet v3, TinyASR or optional Qwen3-ASR. | v0.5.6 is released. Next is v0.5.7 (speed and larger updates, as a direct download). |
| v0.5.5 · Parity with the iPhone and iPad app | Get back a deleted recording for 30 days, see what the app could not use, and be asked before speaker names or edited text are replaced. Read a transcript that follows playback, with speakers told apart by colour and the recording facts in one compact row. Trust a recording screen that never moves without audio behind it. | An interrupted delete or restore leaves one whole recording on Windows, macOS and Linux, and v0.5.4 can still open the library. Each interface change is checked against the brand before it is built; the list is in `todo.md`. |
| v0.6.0 · A lighter app | The same app with a new interface that needs far less memory, on Windows, macOS and Linux. | Under 100 MB when idle with the window open. Every feature and the look stay. The library files do not change, so v0.5.7 can still open them. |
| v0.6.1 · Stores | Install from the Microsoft Store, the AUR or Homebrew, and from Flathub and the Mac App Store if their first steps pass. | No feature is cut for a store. |
| v0.6.2 · Private sync | Turn on [private sync](MEETING_OBJECTS_AND_PRIVATE_SYNC.md) to keep recordings, transcripts and summaries the same on your own devices, through storage you control. Edit the text of a transcript, with the original kept and restorable, and times, speakers and subtitles that stay true. Open and export subtitles for recordings that the mobile app transcribed with Apple's on-device engine. The iPhone and iPad app is released before it, without sync. | Sync is off until turned on, and the app works fully without it. It starts with iCloud Drive on macOS; Windows and Linux follow. No recording is lost or duplicated when two devices change it, when a device is offline, or when a sync is cut off. Deleted recordings stay recoverable for 30 days. Subtitle export works for a caption file whose engine is `apple-speech`. |
| v0.6.3 · Storage location and restore | Move recordings and Chat threads to a folder you choose, and restore a ZIP export. | A move is verified file by file before the old copy is removed. A damaged archive changes nothing. |
| v0.6.5 · Audio Centre | Mark a moment, trim a selection or split a recording into independent clips. Export audio or transcribe just one clip. Optional `v0.6.x` fast-follow: native toolbar/tray Start, Stop, Mute and device switching. | The original survives cancellation, crashes and deleting a clip. Playback, captions and citations start on the clip’s own timeline. |
| v0.7 · Reversible edits, cleanup & mini controller | Replace a recording, restore its previous version, compare speech presets, opt into automatic cleanup, and control capture from a cross-platform [toolbar mini controller](FEATURE_TOOLBAR_MINI_CONTROLLER.md) (anchored macOS/Windows popover and pinnable Mini-HUD on Linux Wayland/all OSes). Optionally use Apple's own on-device models on the Mac, for summaries first and then for speech, each after a comparison with the current model. | Recovery works before Replace is enabled. Old text cannot appear as evidence for edited audio. Toolbar controls match main-window capture and device state. |
| v0.8 · Review and reuse | Correct text, save a recurring Chat scope and turn checked passages into minutes, a decision record or a coding brief. | Review every source before copying or exporting. Basic excerpts work without a language model. |
| v0.9 · Local integrations | Let a coding agent search only the material selected for that session (Local MCP), plus an optional paired [Chromium browser extension](FEATURE_CHROMIUM_EXTENSION.md) for clean single-tab, multi-tab or desktop capture. | Read-only MCP access, visible consent, tested revocation and client setup. Keep Markdown export available independently. Browser extension stays opt-in and non-blocking for v1.0 (Chrome Web Store rollout may follow in v1.1). |
| v1.0 · Reliability | Upgrade, back up, restore and complete the whole workflow offline after setup. | Pass recovery, accessibility, privacy and packaged platform checks. Defer optional experiments that miss their gates. |

### How it fits together

- **Record and Import** show the selected inputs, cleanup choice and what happens next. Keep one primary action. A bookmark during capture saves a timestamp without running a model. Summaries stay on demand. The [toolbar mini controller](FEATURE_TOOLBAR_MINI_CONTROLLER.md) brings Start, Stop, live Mute, Bookmark and device selection to the macOS menu bar, Windows system tray and Linux panel/HUD without exposing the Library during screen shares.
- **Library** opens Audio Centre beside the transcript. Select text or drag across the waveform, loop it, then choose **Save as new recording** by default. **Replace recording** shows what will change and how to undo it. Splitting previews each output before saving.
- **Activity** shows progress and retry for each clip. Open a clip to listen, transcribe, ask in Chat or create a document using only that clip. Return to the source at the right timestamp when it still exists.
- **Settings** holds cleanup defaults and connected apps. Start a share from Library, see exactly what is included and stop sharing in one place. A connected client may forward text to its model provider. Pairing and revoking the optional [Chromium browser extension](FEATURE_CHROMIUM_EXTENSION.md) uses the same explicit opt-in consent model, with the local bridge disabled by default.
- **Discovery** starts with a short fictional recording on the website and in first-run help. Show the actual transcript, a timestamped answer and, as they ship, a clip and a brief. Label model requirements, supported platforms and which steps run locally.

Local MCP should be free and work on one computer without sign-in, a storage provider or a running network service. [Private sync](MEETING_OBJECTS_AND_PRIVATE_SYNC.md) addresses a different need, moving selected recordings between devices. It stays optional and is planned for v0.6.2.

## Implemented in v0.5.0

### Core

- **Dual audio capture** — microphone + desktop audio recorded in parallel and mixed after the recording stops. WASAPI loopback on Windows; native Swift helper on macOS using CoreAudio process taps on macOS 14.2+ with Swift/PyObjC ScreenCaptureKit fallback; Pulse/PipeWire on Linux.
- **Local transcription** — Parakeet v3 with automatic language detection, CPU `int8` or optional CUDA 13 on Windows and Linux, and Metal on Apple Silicon.
- **Local AI add-ons (optional)** — Speakrs speaker identification uses the NVIDIA driver on Windows/Linux or CoreML on Apple Silicon. Summaries & Chat uses `llama.cpp` CUDA 13.5 or Metal.
- **Local History search & grounded Chat (v3.0.0+)** — disposable SQLite FTS5 full-text search across transcripts and summaries without AI add-ons, plus threaded local Q&A with a 3-tier context router, optional recording-free General chat, clickable timestamp and `Title · Summary` citations (`llama-server` with `llama-cli` fallback), and manual/idle memory unload.
- **Import local audio** — add WAV, MP3 or Opus to History and queue local transcription while preserving the source file.
- **Recording history & transcript exports** — persisted under the user-data folder with a unique ID, browseable list, transcript viewer, synchronized audio playback, and `.md`/`.txt`/`.json`/`.srt`/`.vtt` exports.
- **Cross-platform installers & in-app updater (v3.0.0+)** — Windows NSIS, macOS DMG/ZIP, and Linux x86_64 AppImage/pacman/experimental `.deb` packages with bundled runtimes and differential in-app updates (plus copyable `pacman`/`apt` commands for system packages and manual `.dmg` fallback for ad-hoc macOS builds).
- **GPU acceleration** — Separate CUDA 13 feature gates on Windows and Linux and Metal/MLX on Apple Silicon.
- **Opus compression** — ~95% size reduction vs WAV (≈ 23 MB for a 40-minute recording), with WAV fallback if ffmpeg fails or output verification fails.
- **Explicit model setup** — model weights download only after the user starts setup: in Settings, or from first-launch setup starting with v0.5.1.
- **macOS feature parity** — full parity with Windows including 48 kHz target sample rate (shared soxr VHQ in spool finalization; macOS capture still uses separate mix/align paths in `macos_recorder.py`).

### Audio quality

- 48 kHz target sample rate end-to-end on all platforms.
- soxr VHQ resampling via shared `backend/audio/processor.py` (Windows and Linux capture rates, and shared spool finalization); macOS capture uses separate mix/align paths.
- Gentle mic enhancement (DC-offset removal, light normalization). Desktop audio is left untouched.
- Stereo output with per-channel processing.

### UI / UX (latest UI overhaul)

- **Premium dark theme** with vertical icon rail (Record / Chat / History / Settings), top-bar app pane, Inter + JetBrains Mono typography, and violet/sky accents on a layered obsidian background.
- **Expressive dual-channel waveform visualizer** with sample interpolation, peak-hold caps, glow, and DPR-aware rendering — running off `requestAnimationFrame` rather than the recorder's 5 FPS level events.
- **Custom audio scrubber** built on the native `<audio>` element with rAF-driven progress updates for stutter-free seeking.
- **Markdown transcript rendering** in the History viewer (headings, lists, links, inline code, blockquotes, bold/italic) with `[mm:ss - mm:ss]` timestamp lines styled as accent pill chips. The raw `.md` is preserved as the source of truth for copy and save.
- **Inline recording rename** in both History detail and Activity, backed by the `update-meeting` IPC and `MeetingManager.update_meeting` that mutates only the title — filenames stay anchored to the recording ID.
- **Export Transcript** via Electron's native save dialog with sanitized default filenames and `.md`, `.txt`, `.json`, `.srt`, and `.vtt` formats, available from History detail.
- **Multi-select + bulk delete** for the history list, plus full-text History search, tag filters, relative-time recording timestamps, and a developer console drawer for inspecting backend logs.
- **Slimmer waveform container** (28 px high, denser buffer, gentler glow and peak cap) for a less-dominant visualizer.

### Reliability / data integrity

- **Atomic, locked meeting metadata writes** — `FileLock`-based cross-process locking, atomic temp-file + `os.replace()`, transactional add behavior (originals removed only after metadata is saved).
- **Corrupt metadata recovery** — corrupt `meetings.json` files are backed up as `meetings.corrupt.*.json` and the app recovers gracefully.
- **Filesystem rescan / import** — on launch the app rescans the recordings folder and re-imports any meetings present on disk but missing from metadata, preserving suffixed IDs like `meeting_20260107_104555_1`. History search filters metadata only until you refresh.
- **Structured stdout JSON event contract** — recorder startup, levels, warnings, errors, and completion are emitted as JSON on stdout; stderr is debug-only. The Electron parser is fully migrated to the JSON contract. Failed captures return `success: false` without a bogus output path.
- **Security and compute hardening (May 2026)** — IPC path guards, sensitive-text redaction, trusted update downloads, single GPU compute queue with wall-clock timeouts, recording lifecycle guards (`RECORDER_BUSY`), and expanded regression tests. See [CODE_REVIEW_REMEDIATION_2026-05.md](../completed/CODE_REVIEW_REMEDIATION_2026-05.md) and root `AGENTS.md`.
- **Recording awareness (v2.5.0)** — authoritative `starting` / `recording` / `stopping` / `idle` lifecycle from the recorder service; always-visible in-app pill + elapsed clock; macOS static saturated menu-bar icon + `REC` + Dock badge; Windows taskbar overlay while minimized; hourly best-effort native reminders (click-to-open via retained notification objects — Electron has no Action Center cold-activation API); single-instance relaunch focuses the running app; recording-aware close copy.
- **Long-recording safety (v2.5.0)** — durable `{stem}.capture/` track spools (not whole-session RAM); bounded multi-pass stop finalization; interrupted-session recovery (`Recover Now` / `Later`); Node `statfs` disk probes with periodic low-space warnings (never auto-stop); structured stop stages in the UI. See [LONG_RECORDING_SAFETY.md](LONG_RECORDING_SAFETY.md).
- **Back-to-back recording & transcription queue (v2.6.0)** — Start unlocks after pending persist; main-owned FIFO transcription jobs; Home Activity list; discard capture; cancel/resume pending work; between-job GPU/preload admission. See [FEATURE_BACKGROUND_TRANSCRIPTION_QUEUE.md](FEATURE_BACKGROUND_TRANSCRIPTION_QUEUE.md).
- **Speakrs speaker identification** — rename speakers without replacing their saved names on subsequent runs.
- **Linux Core Beta (v2.8.0)** — Omarchy 4 and CachyOS x86_64 Hyprland/Wayland + PipeWire support, with AppImage, pacman, and experimental `.deb` packaging. See [LINUX_EXPERIMENTAL.md](../guides/LINUX_EXPERIMENTAL.md).

### Branding

- **Renamed from Meeting Transcriber to AvaNevis** — display name, window title, tray tooltip, dialogs, NSIS shortcut and installer header, macOS Info.plist permission descriptions, Python permission and CLI strings, NPM package name, renderer localStorage keys, and the MLX cache directory all read AvaNevis. Installers ship as `AvaNevis-Setup-<version>.{exe,dmg,AppImage,pkg.tar.zst,deb}`. Public releases publish from `AmirArshad/ava-nevis` (replacing the former internal `AmirArshad/meeting-transcriber` repository).

### Historical milestones

- **v2.7.0 (August 2026)** — Exclusive Speakrs / Pyannote speaker identification. New users default Speakrs (token-free); existing Pyannote installs stay until the user switches. Soak notes: [SPEAKRS_BENCHMARKS.md](../development/SPEAKRS_BENCHMARKS.md). [Release notes](../releases/v2.7.0.md).
- **v2.6.0 (July 2026)** — Back-to-back recording and background transcription queue shipped (Phase 1 + Phase 2 polish). Hardware smoke signed off on macOS; Windows queue/recorder smoke covered in pre-tag checks.
- **v2.5.0 (July 2026)** — Recording awareness (Release 1) and long-recording safety (Release 2) shipped: presence indicators, durable capture spools, bounded finalization, interrupted-session recovery. Hardware smoke signed off on Windows and macOS.
- **July 2026** — Codebase refactor complete (Phases 0–8 + 5B): Pattern C services under `src/main/`, AI-addon and main-process helper facades, Python `meetings/` package, shared `recorder_stdout.py`. Soft-cap accepted for `src/renderer/app.js`. See [AVANEVIS_CODEBASE_REFACTOR.md](AVANEVIS_CODEBASE_REFACTOR.md).
- **May 2026** — Code review remediation merged to `master`: Phases 1–6 (security, recording lifecycle, local AI queue/timeouts, performance). Phase 7 backlog tracked in root `todo.md` and [TODO_ARCHIVE_2026-05-20_CODE_REVIEW_REMEDIATION.md](../completed/todo-archives/TODO_ARCHIVE_2026-05-20_CODE_REVIEW_REMEDIATION.md).
- **v2.2.0** — Recording reliability and macOS desktop audio fixes in packaged builds, plus May 2026 security/stability remediation (lifecycle guards, path safety, compute queue timeouts, license notices in releases).
- **v2.1.0** — Local AI add-on reliability hardening: setup/install resilience, cancellation/recovery improvements, offline/cache behavior tightening, and archive extraction performance/safety updates.
- **v2.0.0** — AvaNevis rebrand and local AI add-ons delivered: optional speaker diarization, optional transcript summaries, History transcript/summary experience, and setup/validation flows.
- **v1.7.0** — macOS support with Metal GPU acceleration, cross-platform 48 kHz parity (Windows soxr VHQ; macOS mix/align paths), Intel Mac CPU fallback (`faster-whisper` int8), 100% feature parity across platforms.
- **v1.6.1** — Transcription reliability fixes, automatic meeting recovery via filesystem scan, Cantonese added to UI.
- **v1.6.0** — Background recording stability for 60+ minute sessions, ~75% less CPU when minimized, Google-Meet-quality audio improvements.
- Earlier — Combined Start/Stop/Transcribe button, audio visualizer first version, Opus compression, professional installer, model preloading.

---

## Current release: v0.5.6 (next target: v0.5.7, then v0.6.0)

- **v0.5.6 (December 31, 2026)** — People choose the languages they record in and the app picks the model for each: 70 languages, 31 of them new, with TinyASR as a third engine that needs no graphics card. A finished recording can be transcribed again in another language or with another model, one window after an update lists every better model and every Repair, and History is now Library. See the [v0.5.6 release notes](../releases/v0.5.6.md) and [qualification record](../development/V0_5_QUALIFICATION.md#v056-checks-on-four-computers-2026-12-30).
- **v0.5.5 (December 29, 2026)** — A deleted recording can be restored for 30 days, the app asks before a new transcript replaces speaker names or edited text, and the recording screen says when no audio is arriving and how much time is left. The Record page lists recent recordings, the transcript follows playback, video files can be imported, and Parakeet and Qwen3-ASR lose and double fewer words. See the [v0.5.5 release notes](../releases/v0.5.5.md) and [qualification record](../development/V0_5_QUALIFICATION.md#v055-phase-6-windows-2026-12-29).
- **v0.5.4 (December 25, 2026)** — The set-up asks which languages you record in, a summary follows the language of the recording or one of 40 you choose, and Chat answers in the language of your message and finds recordings in other languages. The recorder keeps microphone and desktop audio in step in more cases on Windows, Linux and macOS, Parakeet v3 no longer writes garbled text on x64 processors without VNNI, and the `.deb` package asks for the full sound library. See the [v0.5.4 release notes](../releases/v0.5.4.md) and [qualification record](../development/V0_5_QUALIFICATION.md#v054-phase-5-check-of-the-signed-build-on-macos-2026-12-25).
- **v0.5.3 (December 23, 2026)** — Long summaries no longer fail with an HTTP 400 error, crash recovery keeps the desktop audio, audio recorded after one source is lost is kept, and a muted microphone no longer covers a recording with hiss. Many smaller fixes in recording, transcription, search, Chat and export from a full code audit, a trimmed summary model list, `Electron 46.0.0-beta.7`, and the largest source files split up. See the [v0.5.3 release notes](../releases/v0.5.3.md) and [qualification record](../development/V0_5_QUALIFICATION.md#v053-phase-6-qualification).
- **v0.5.2 (December 18, 2026)** — Optional **Qwen3-ASR** (`0.6B` `Q8_0` and `1.7B` `Q4_K`) local multilingual transcription via CrispASR `v0.8.60` (52 languages and dialects including Persian/Farsi, legacy non-AVX2 CPU safety, self-hosted `avanevis` mirrors, optional local custom vocabulary, and bidirectional RTL/LTR transcripts), collapsible onboarding engine cards, unified **Settings → Transcription** switcher, and Windows/Linux CUDA 13 status detection fixes. See the [v0.5.2 release notes](../releases/v0.5.2.md) and [Persian accuracy record](../development/qwen3-asr-accuracy.md).
- **v0.5.1 (December 17, 2026)** — Guided first-launch setup, **Record audio only** before Parakeet is installed, global top-bar **Downloads** indicator, clear Chat empty state, unified **Upgrade from CUDA 12 to CUDA 13** card, cross-platform performance optimizations, self-hosted speech models under `avanevis` with a refreshed Windows/Linux Parakeet v3 model (`12905fe`), long-summary JSON truncation fix, and runtime upgrades (`Python 3.14.11`, `Electron 46.0.0-beta.5`, `llama.cpp b13171`, `q8_0` KV cache for four models on Windows CUDA). See the [v0.5.1 release notes](../releases/v0.5.1.md) and [runtime upgrades record](../development/V0_5_1_RUNTIME_UPGRADES.md).
- **v0.5.0 (December 14, 2026)** — Parakeet v3 with 25 European languages replaces Whisper, with CPU `int8` by default on Windows and Linux, optional CUDA 13 and Metal on Apple Silicon. Adds live microphone and desktop mute, ZIP64 export, token-free Speakrs as the only speaker identification engine, and Developer ID signed, notarized macOS builds. See the [v0.5.0 release notes](../releases/v0.5.0.md) and [qualification record](../development/V0_5_QUALIFICATION.md).
- **v0.4.1 (December 2, 2026)** — Live byte-level Parakeet and Hugging Face summary download progress, summary card progress/cancel lifecycle fixes, CI Dependabot optimization, and clean security audits. See the [v0.4.1 release notes](../releases/v0.4.1.md).
- **v0.4.0 (December 1, 2026)** — Python `3.13.18` runtime migration across all platforms, `mlx-whisper 0.4.3` on Apple Silicon, `ONNX Runtime 1.32.0`, `Speakrs 0.8.1` (`Rust 1.100.1`), `summary-language-v5` unlocking all catalog models across 11 languages, and updated qualification records. See the [v0.4.0 release notes](../releases/v0.4.0.md) and [v0.4.0 qualification record](../development/V0_4_QUALIFICATION.md).
- **v0.3.2 (November 30, 2026)** — First public release on `AmirArshad/ava-nevis` following the internal 3.x series. See the [v0.3.2 release notes](../releases/v0.3.2.md).

### Earlier internal v3.2.0 release

- **v3.2.0 (November 29, 2026)** — 3-tier local Chat context router (direct full-transcript fit, follow-up carry-over, rolling compaction) with recording-free **General chat** (`scope.type = 'none'`) and `Title · Summary` citations; expanded 10-model Summaries & Chat library across Compact/Balanced/High-Capability tiers on unified `llama.cpp` `b12631` (enabling Inkling 2 Mini and adding Bonsai 2 9B, Bonsai 2.5 27B, Ministral 3 14B, Gemma 4 26B-A4B, and Qwen 3.8 27B); refined 12 GB VRAM fit checks (`likely_fits` / `tight` / `needs_more_memory`) and **Unload & Continue** prompts; ≥5-second speaker voice samples; always-available **Summary format** picker; schema-v1 **Structured JSON** (`.json`) transcript export; and CPython/npm/Python/Rust security updates. See the [v3.2.0 release notes](../releases/v3.2.0.md) and [v3.2 qualification record](../development/V3_2_QUALIFICATION.md).

### Earlier v3.1.0 release

- **v3.1.0 (November 22, 2026)** — Streaming grounded Chat with smart date/entity/tag retrieval, follow-up continuity, and actionable recovery notices; 11 canonical recording tags with dedicated per-tag summary templates; non-destructive inline speaker naming with timestamped voice previews across History, Activity, and Prepare summary; the multi-model Summaries & Chat library (Qwen3.5 9B/4B, Gemma 4 E4B/12B, gated Inkling 2 Mini) with device-fit checks and single-slot memory release; UI polish; and Phase 5 dependency/security updates. See the [v3.1.0 release notes](../releases/v3.1.0.md) and [v3.1 qualification record](../development/V3_1_QUALIFICATION.md).

### Earlier v3.0.0 release

- **v3.0.0 (November 21, 2026)** — Local SQLite FTS5 History search, grounded local Chat with timestamp citations, caption-scale timing sidecars with `.srt`/`.vtt` exports, differential in-app auto-updater, bundled CPython `3.11.18+20261110`, and decoupled recovery locking. See the [v3.0.0 release notes](../releases/v3.0.0.md) and [v3.0 qualification record](../development/V3_0_QUALIFICATION.md).

### Earlier v2.12.0 release

Published November 19, 2026. Import WAV, MP3 and Opus into History and transcribe them through Activity, alongside keyboard access to History recordings and qualified dependency updates. See the [release notes](../releases/v2.12.0.md) and [qualification record](../development/V2_12_QUALIFICATION.md).

### Earlier v2.11 release

Speakrs 0.7 added native CUDA and CoreML execution and asynchronous secure token
storage. Existing Speakrs users enable the new models through Repair. See the
[v2.11 release notes](../releases/v2.11.0.md).

### Earlier v2.10 releases

The [v2.10.1 release notes](../releases/v2.10.1.md) cover the maintenance
patch (History fixes, faster post-stop finalization, and the October 2026
dependency/security maintenance). The [v2.10 release notes](../releases/v2.10.0.md)
cover the feature scope it builds on:

- optional English-only Parakeet on Windows CUDA, Apple Silicon Metal and Linux
  managed CUDA 12, with integrity checks and durable capture/recovery selections;
- Whisper Large v3, Small as the default/minimum new choice, and Persian removed
  from new language selections while pending requests retain their saved choices;
- confirmed transcript-language Qwen summaries for 11 supported languages, local
  input/output checks and current-transcript speaker provenance;
- Settings navigation, enable/disable wording, AI log timestamps, rail branding,
  click-away meeting rename and app-focused recording/navigation shortcuts;
- dependency/audit maintenance and guarded retry/recovery fixes.

Implementation, review fixes and CI are complete; remaining manual acceptance
was confirmed by the user on 2026-10-03. See [`todo.md`](../../todo.md), the
v2.10 plan index and
[qualification record](../development/V2_10_LINUX_RELEASE_QUALIFICATION.md).
Tagged installers are built and published by the release workflow.

Further inference-default changes, alternative summary models and additional
language removals were dropped from v2.10. The microphone investigation closed
with current gain behavior retained; no reset root cause or performance win is
claimed. The [v2.9 notes](../releases/v2.9.0.md) and
[compatibility matrix](../development/V2_9_DEPENDENCY_COMPATIBILITY.md) remain
historical evidence.

## The v0.5 releases in detail

### v0.5.1 — Onboarding, UX polish & runtime upgrades (released `2026-12-17`)

Shipped as Direct installers on `2026-12-17` ([release notes](../releases/v0.5.1.md), [qualification](../completed/todo-archives/TODO_ARCHIVE_2026-12-31_V0_5_0_TO_V0_5_6.md#released-v051--onboarding-ux-polish--runtime-upgrades)). Waves 2–4 App Store submissions are decoupled to run post-release from the published `v0.5.1` tag (or `v0.5.2`).

- **Guided first-time onboarding wizard (FTUE).** Short, skippable first-launch setup: an NVIDIA check when something needs attention, Parakeet v3, microphone and capture preferences, then optional hardware-gated add-ons (Speakrs speaker identification and Summaries & Chat). Store-safe: explicit download consent, skippable at any step, and model weights only in Store builds.
- **Pre-recording Parakeet warning & Record banner priority.** Warn before starting a recording if Parakeet isn't installed yet (**Set up Parakeet** or **Record audio only** so audio capture is never blocked). Show one Record setup banner at a time in strict priority: non-dismissible **Parakeet** first, then the dismissible **Speaker Identification** and **Summaries & Chat** banners.
- **Chat empty state without a model.** Disable the Chat composer when no Summaries & Chat model is installed and show a clear inline card with **Set up Summaries & Chat** on compatible GPUs or a hardware-requirement notice on unsupported devices (removing the silent jump to Settings).
- **Global pinned download progress indicator.** Pin a compact Downloads indicator with an elegant progress bar across all tabs until active model/runtime downloads complete; clicking expands per-download progress, speed/ETA, **Cancel**, and **View in Settings**.
- **Unified CUDA 12 → CUDA 13 migration card.** Combine the separate repair and legacy CUDA 12 uninstall steps in one guided **Upgrade from CUDA 12 to CUDA 13** card at the top of Settings → AI Add-ons (keeping standalone Uninstall/Repair controls as fallback; real CUDA 12 install check deferred to `v0.5.3`).
- **Performance.** Lower idle memory, faster cold start, faster long-recording transcription and near-instant History on large libraries. Measured on macOS arm64.
- **Runtime upgrades.** Bundled Python `3.14.11`, `llama.cpp b13171`, `q8_0` KV cache for four models on Windows CUDA (kept off on macOS and Linux for `v0.5.1`), long-summary JSON truncation fix, and `semver@7.8.6` security override (`GHSA-rfgr-cjwv-66j6`). FFmpeg, macOS/Linux KV-cache measurement, held runtime upgrades, and `backend/` bytecode defer to `v0.5.3`. See [the results](../development/V0_5_1_RUNTIME_UPGRADES.md).
- **Self-hosted speech models and a newer Parakeet.** Speech models download from our own copies first and the original authors second. Windows and Linux move to a newer Parakeet v3 release, so existing users need one Repair. See the plan and results.

### v0.5.2 — Multilingual ASR (Farsi focus)

Shipped on `2026-12-18` ([release notes](../releases/v0.5.2.md)).

- **Optional multilingual transcription engine (`H-10` — Qwen3-ASR).** Add local transcription for Farsi (Persian) and other languages outside Parakeet v3's 25 European languages behind a removable engine-adapter boundary, offering both the lightweight (`0.6B`) and larger (`1.7B`) model options during onboarding and in Settings.

### v0.5.3 — Summary fixes, code health & bug fixes

Shipped on `2026-12-23` ([release notes](../releases/v0.5.3.md)). It holds the maintenance and qualification items deferred out of `v0.5.1` (`2026-12-16`). Storage location and Import/Restore moved to [`v0.6.3`](#v063--storage-location--backup-restore) and the runtime upgrades to [`v0.5.4`](#v054--runtime-upgrades--recorder-timing) on `2026-12-22`.

The work ran in six phases, including a code-health phase that splits the largest source files before the remaining fixes, each closed by a full test run and an independent review. See [the archive](../completed/todo-archives/TODO_ARCHIVE_2026-12-31_V0_5_0_TO_V0_5_6.md#released-v053--summary-fixes-code-health--bug-fixes) for status.

- **CRITICAL — Fix local summary HTTP 400 failures and opaque error reporting on `llama-server`.** Parse and surface `llama-server` HTTP 400 error bodies, fail fast with a clear Repair notice when a summary runtime needs Repair, and fix long diarised meeting chunk budgeting / token estimation so timestamped chunks never overflow `n_ctx`.
- **Local AI LLM catalogue cleanup & new Mistral Nano / Lite models.** Trim superseded/redundant models of similar sizes from the Summaries & Chat catalogue and evaluate the new Mistral models. Four models are retired and keep working where they are installed. Mistral 5 Nano and Flash Preview were left out because they are too large for the device tiers.

- **Fix legacy per-model Summaries & Chat runtime adoption during Repair** (found in the `v0.5.1` Windows live-update smoke): verify extracted Windows/macOS summary runtime files so stale per-model `models/summary/<id>/runtime/` folders (e.g. `b9173` CUDA 12) are never adopted as a current shared runtime (`b13171` CUDA 13.5) and always upgrade via Repair.
- **Small fixes from the `v0.5.1` Windows smoke**, such as a dropped first word in a speaker turn, private paths left in the ZIP export, and the stale desktop / blank pinned taskbar icon after an upgrade. The full list is in [the archive](../completed/todo-archives/TODO_ARCHIVE_2026-12-31_V0_5_0_TO_V0_5_6.md#released-v053--summary-fixes-code-health--bug-fixes).
- **Bug fixes from a full code audit**, in recording, recovery, History, export, Search, Chat, transcription and set-up.
- **Deep hardware, summary & accessibility qualification** (Linux `tmpfs`/`ENOSPC` & GPU-hidden stress checks, macOS 25-language `bfloat16` WER & forced mic-stall check, `llama-server` vs `llama-cli` A/B summary quality, and formal HiDPI/focus accessibility pass).

### v0.5.4 — Runtime upgrades & recorder timing

Shipped on `2026-12-25` ([release notes](../releases/v0.5.4.md), [qualification record](../development/V0_5_QUALIFICATION.md#v054-phase-5-check-of-the-signed-build-on-macos-2026-12-25)). It was built on macOS, then checked in the packaged app on macOS and Windows, on Linux in WSL with made-up sound devices, and briefly on a CachyOS desktop. Moved out of `v0.5.3` on `2026-12-22`, so the summary fixes reach users sooner. The runtime and recorder work needs checks on real hardware. The language and set-up fixes were added on `2026-12-23`. The set-up, Retry and summary fixes and the language work (one language from recording to summary and Chat, 40 summary languages, your languages in the set-up) are built and checked on macOS since `2026-12-24`.

- **Bundled FFmpeg stays at `8.1.2`** (decided `2026-12-24`). No source offers `8.1.4` for all three systems, and all three move together or not at all. The pinned macOS file is now tested on macOS 15 in a hosted job, which a new FFmpeg must pass. The upgrade moves to a later release.
- **`q8_0` KV cache beyond Windows CUDA.** Measured on Metal on `2026-12-25`: it stays off on macOS, because the app's own summaries missed two of the limits written down before the run. The measurement on Linux CUDA moves to a later release.
- **Half-size (`fp16`) Parakeet for GPU**, a 1.5 GB download instead of 2.5 GB. Not in `v0.5.4`: speed and VRAM still need measuring, in a later release.
- **Held runtime & packaging upgrades**, looked at again on `2026-12-24` and still held: `onnx-asr 0.13.0`, Python `3.15` and `H-10` Stage 2 `backend/` bytecode (measured: at most 60 ms a call). `@electron/asar 4.3.4` has been in the app since `v0.5.2`.
- **Recorder timing.** A sound source that stalls and comes back stays in step with the other one: built on `2026-12-24` for Linux, for Windows (where the end of a short sound is now recorded too) and for macOS desktop audio through ScreenCaptureKit, which is measured on real hardware. Windows was checked in the packaged app on `2026-12-25`, where one fault in the new code was found and fixed, and Linux in WSL on a real PipeWire server with made-up devices, with one 20-second recording on real devices on CachyOS. The macOS microphone keeps its limit: a fix was built and measured, and taken out again because it could add silence without a gap.
- **Transcribe saved recordings with any installed model.** A recording saved without a transcript works with the engine chosen in Settings, Parakeet v3 or Qwen3-ASR.
- **Languages from recording to summary and Chat** (design approved `2026-12-24`). The set-up asks which languages you record in and suggests the engine that fits. A summary is in the language of the recording unless another one is chosen, no summary is refused because of its language, and Chat answers in the language of the message. A correct transcript no longer fails with a false language mismatch.
- **Clearer set-up.** The summary set-up button opens Summaries & Chat, and the prompt for a missing transcription model no longer assumes Parakeet.
- **Right text from Parakeet v3 on the processor.** On x64 processors without VNNI the processor model could give garbled text without an error since `v0.5.1`. The app now tests the processor first and calculates exactly where that is needed. Checked in an emulation, not yet on such a computer.
- **Chat keeps what it can prove.** When only the last paragraph of an answer has no source, the rest is shown with a note.
- **Linux `.deb`.** The package asks for the full sound library, so the app starts on Ubuntu 24.04 or newer without the desktop packages.

### v0.5.5 — Parity with the iPhone and iPad app

Shipped on `2026-12-29` ([release notes](../releases/v0.5.5.md), [qualification record](../development/V0_5_QUALIFICATION.md#v055-phase-6-windows-2026-12-29)). It was planned on 2026-12-25, before private sync. Where the two apps differ, the better design wins; the desktop keeps its own look. The task list is in [the archive](../completed/todo-archives/TODO_ARCHIVE_2026-12-31_V0_5_0_TO_V0_5_6.md#v055--parity-with-the-iphone-and-ipad-app).

- **Nothing is lost silently.** Recently Deleted for 30 days, a question before a new transcript replaces speaker names or edited text, a "Needs attention" block in History, and limits on imported audio.
- **An honest recording screen.** It says when no audio is arriving, how much recording time is left and what happened after Stop.
- **Easier to read.** Compact recording facts, a transcript that follows playback, speakers told apart by colour, plain error messages, and one bundled face for titles and transcripts with a second one for Persian and Arabic script.
- **Recent recordings on the Record page.** The ten latest recordings on the first screen, running work first. A click opens a recording beside the list with everything History can do. Added by the owner on 2026-12-26.
- **Import a video.** Choose a video file and the app takes the audio out of it and transcribes that. The video itself is never changed, moved or copied. Added by the owner on 2026-12-26.
- **Downloads.** The original source is used when our copy cannot be reached, and exact size and licence are shown first.
- **Choice and care.** A switch for the automatic update check (on by default), and a one-time note that other people may need to agree to being recorded.
- **Files from the mobile app.** Subtitles export for recordings transcribed with Apple's on-device engine.

## Planned

### v0.5.7 — Speed, memory and larger updates

The list is in [`todo.md`](../../todo.md).

### v0.6.0 — A lighter app

The interface moves from Electron to GPUI, a Rust toolkit that draws the window itself. Features, look and library files stay the same. The list is in [`todo.md`](../../todo.md).

### v0.6.1 — Stores

The Microsoft Store, the AUR and Homebrew, then Flathub and the Mac App Store. Each of the last two starts with a step that can end it: a sandbox trial for Apple, a question to the community for Flathub. Beside them come small improvements: playing the moment that a summary names, stronger colours for people who use increased contrast, and fixes from people who try the app for the first time. The list is in [`todo.md`](../../todo.md).

### v0.6.3 — Storage location & backup restore

Moved out of an earlier v0.5.5 plan on 2026-12-25. It follows private sync (v0.6.2) and works with it: the storage location is for the local library, and the sync folder is separate.

Moved out of `v0.5.3` on `2026-12-22`. It has a release of its own because it moves user data. The design is locked in section 6.7 of the v0.5.0 plan.

- **Changeable storage location & ZIP64 Import/Restore.** Move recordings and Chat threads to a folder you choose, and restore a `v0.5.0+` ZIP64 export (Merge by default, with a separate confirmed option to replace all local data). A move is verified file by file before the old copy is removed, and the search index stays in the app folder.

### Supporting work

Continue qualification alongside the product milestones. Additional models and store approvals have independent schedules.

### Summaries & Chat

- **24+ GiB CUDA Inkling 2 Mini & high-capability host qualification.** Inkling 2 Mini, Gemma 4 26B-A4B, and Qwen 3.8 27B passed Apple Silicon Metal 32k qualification on `b12631`; complete native 24+ GiB Windows/Linux CUDA host checks.
- **Summary language checks.** Since v0.5.4 (`summary-language-v6`) a summary can be written in any of 40 languages with every catalog model. Quality still needs checking per language and platform.

### Packaging & Distribution (`v0.5.0` / `v0.5.1` Direct → post-`v0.5.1` App Stores)

- **Direct releases and store-architecture readiness.** Ships Windows NSIS, notarized macOS DMG, and Linux AppImage/pacman/deb with `distributionMode` store compliance implemented and CPU-verified. See the [current qualification and remaining gates](../development/V0_5_QUALIFICATION.md).
- **Microsoft Store (`MSIX`, post-`v0.5.1`).** Free individual Partner Center registration, MSIX packaging alongside NSIS, store-managed updates, per-feature Windows CUDA detection, and a bundled Parakeet CPU adapter for certification VMs.
- **AUR (`avanevis-bin`) & Flathub (`Flatpak`, post-`v0.5.1`).** Claim `avanevis-bin` using [AUR_PACKAGE_GUIDE.md](../guides/AUR_PACKAGE_GUIDE.md) and [AUR_PACKAGING_AND_AUTOMATION.md](AUR_PACKAGING_AND_AUTOMATION.md), then publish an offline reproducible Flatpak under domain-verified `com.avanevis.AvaNevis`.
- **Apple Developer ID notarized DMG (`v0.5.0`) → Mac App Store (`MAS`) prototype (post-`v0.5.1`).** The H-9 record covers hosted signing and local Gatekeeper evidence. Verify in-app updating on the published v0.5.0 build and run the App Sandbox feasibility prototype before App Store Connect submission.

---

## Future enhancements

Revisit after the core workflow is dependable:

- **Echo and advanced capture.** Test [acoustic echo cancellation](FEATURE_ECHO_CANCELLATION.md) with separate, synchronized mic and desktop sources. Keep [per-app capture](MACOS_AUDIO_ARCHITECTURE.md) experimental. Disk spooling already exists.
- **Live captions and alerts.** First prove local streaming can keep up without harming capture, recovery or the model queue. Assess keyword alerts only after captions work reliably.
- **More output formats.** Add PDF or DOCX if users need formatted delivery beyond editable Markdown and existing transcript and subtitle exports. Prioritize accurate sources over a larger template library.

- **Linux expansion.** Broader desktop/hardware validation beyond the supported Core Beta hosts, including the still-open Ubuntu desktop recording/`safeStorage` smoke. Reference: [LINUX_SUPPORT.md](LINUX_SUPPORT.md).
- **Optional private meeting-object sync** to user-controlled storage (never to a hosted AvaNevis backend). See [Meeting objects and private sync](MEETING_OBJECTS_AND_PRIVATE_SYNC.md); planned for v0.6.2.
- **Local inference performance** (recording finalization, Parakeet and llama.cpp). Most of the earlier candidates landed in v0.5.0 and v0.5.1. The [v2.10 investigation](LOCAL_INFERENCE_PERFORMANCE.md) keeps the history, and [todo.md](../../todo.md) tracks what is left, such as a quantized KV cache on Linux and macOS.
- **Windows Authenticode signing** — qualify the signed Windows installer with the release credentials.
- **A statistics page**, on the desktop and in the iPhone and iPad app, after private sync; no version yet. Recordings, hours, transcripts, summaries and chats, by model and by device. It counts what is in the library now: a delete lowers the numbers, there is no lifetime tally, and nothing is tracked. Decided by the owner on 2026-12-26.
- **Library instead of History:** decided on 2026-12-30 and shipped in `v0.5.6`. The sentences with "AvaNevis History" in saved transcripts stay, because both apps read them.
- **Companion mobile apps** (iOS / Android) for remote review.
- **Localized UI** (Spanish, French, etc.).
- **Translating a whole transcript** into another language, line by line. A summary in another language than the recording came first, in `v0.5.4`.
- **Semantic search** across transcripts.
- **Device and model presets** beyond audio cleanup defaults.

---

## Feature requests

1. Check this roadmap and [GitHub Issues](https://github.com/AmirArshad/ava-nevis/issues) first.
2. Open or join a [GitHub Discussion](https://github.com/AmirArshad/ava-nevis/discussions) for new ideas.
3. 👍 react to issues you want prioritized.
4. PRs welcome — see [BUILD_INSTRUCTIONS.md](../development/BUILD_INSTRUCTIONS.md) and run `npm run test:all` before opening one.

---

## Versioning

- **Major (X.0.0)** — Breaking changes or major new features.
- **Minor (1.X.0)** — New features, backwards compatible.
- **Patch (1.2.X)** — Bug fixes and minor improvements.

**Current release version:** v0.5.6 (next planned target: v0.5.7, then v0.6.0). Hardware acceptance and its limits are recorded separately from CI.

The v2.0 rebrand introduced a new Electron `productName`, which changes the user-data folder. Existing Meeting Transcriber installs won't see their old recordings until the user manually moves the data folder, so that release used a major version bump.

---

**Maintainer:** [@AmirArshad](https://github.com/AmirArshad)
