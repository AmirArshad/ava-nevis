# v0.5.3 Code Health — Extraction Map

Status: **second proposal, waiting for the owner's approval.** No code moves before that. The first proposal sent the hardest files to a backlog. The owner asked for a complete pass instead, so this version takes every file and says how.

This is slice `R.0` of the `v0.5.3` code-health phase in [todo.md](../../todo.md). It says, for each large file, what the file mixes, where each part goes, who owns the shared state, the order of the moves and the tests that pin behaviour first. The phase changes where code lives. It changes no behaviour.

The rules for a move are the [extraction rules](../initiatives/AVANEVIS_CODEBASE_REFACTOR.md#how-to-implement-each-extraction-read-this-first) and [abort conditions](../initiatives/AVANEVIS_CODEBASE_REFACTOR.md#abort-conditions) of the earlier refactor design. Line numbers in this page are from `release/0.5.3` at `80465465`.

## Sizes and targets

The goal: **no source file under `src/` or `backend/` over 1,500 lines, and no function over 250 lines,** with the exceptions listed at the end of this section.

| File | Lines now | Target | Slice | How |
|---|---|---|---|---|
| `src/renderer/app.js` | 20,425 | 1,000 or less | R.2 | 30 files by feature, then state moves to its owner, then the long functions split |
| `src/renderer/styles.css` | 11,019 | Replaced by 16 files, each 1,400 or less | R.3 | Cut at 15 points |
| `src/renderer/onboarding-wizard-helpers.js` | 1,744 | 1,000 or less | R.2 | Second helper module behind the same global |
| `src/main/transcription-service.js` | 5,311 | 1,000 or less | R.4 | Ten job files, then the queue and request core |
| `src/main/parakeet-setup.js` | 2,348 | 1,200 or less | R.4 | Plain moves, then `getStatus` and `setupParakeet` split |
| `src/main/recorder-service.js` | 3,026 | 800 or less | R.5 | State object first, then five job files, then `start-recording` split |
| `src/main.js` | 2,638 | 1,400 or less | R.5 | Lifecycle state object first, then eight files |
| `src/ai-addon/manifest-store.js` | 3,800 | 1,500 or less | R.10 | Four files behind the same exports |
| `src/ai-addon-state.js` | 2,264 | 800 or less | R.10 | Catalogue data moves out |
| `src/ai-addon/summary-setup.js` | 2,137 | 900 or less | R.10 | `setupSummaryModel` (1,282 lines) split by job |
| `src/main/history-qa-service.js` | 2,528 | 1,200 or less | R.11 | Helpers move, then server lifecycle and `askHistory` split |
| `src/main/meeting-manager-client.js` | 1,645 | 1,200 or less | R.11 | Normalisers and handlers move |
| `src/main/storage-export-service.js` | 1,642 | 1,100 or less | R.11 | Export plan and archive writing move |
| `backend/search/history_index.py` | 2,839 | 1,000 or less | R.6 | Three modules behind the same imports, and `_sync_connection` split |
| `backend/meeting_manager.py` | 1,773 | 1,400 or less | R.6 | `scan_and_sync_recordings` split, command line moves out |
| `backend/history_qa/retrieval.py` | 1,670 | 1,300 or less | R.6 | Test set first, then `retrieve_evidence` split |
| `backend/audio/streaming_post_processor.py` | 1,563 | 1,450 or less | R.7 | `finalize_capture` split |
| `backend/audio/{windows,macos,linux}_recorder.py` | 1,524 / 1,765 / 1,567 | 1,450 or less each | R.7 | Shared code moves to `base_recorder.py` |

Exceptions, each with a recorded ceiling instead of a split:

- `src/renderer/index.html` (2,614 lines) is markup. It cannot be split without a build step, which this app does not have.
- `scripts/benchmarks/v0_5_performance_baseline.js` (2,227) and `scripts/build-msix.js` (1,555) are developer tools, not product code.
- A function over 250 lines that is one table, one catalogue or one render template may stay whole with a one-line reason in this page.

## Rules that apply to every move

1. **One commit moves text and adds only what the move needs:** the new file's wrapper, `require` and export lines, and `<script>` or `<link>` tags. A logic change is its own commit with its own test.
2. **Text is cut and pasted by script,** never retyped. The move check from `R.1` runs on every move commit.
3. **A test that reads source is pointed at the new files.** It is not deleted or loosened.
4. **The public surface stays:** IPC channel names and payloads, the export keys of every imported file, the recorder output contract, Python command-line arguments and JSON output.
5. **Mutable state moves only together with every function that reads or writes it.** If one reader has to stay behind, the state stays too. A `let` is never passed by value into another file.
6. **If a move breaks a test it did not mean to change, revert it** and retry as a smaller move. If it still cannot be done safely, stop and ask the owner. Nothing is quietly left behind.

## Three techniques

Every change in this phase is one of these three. A commit uses exactly one.

**Technique 1 — plain move.** Text leaves one file and lands in another unchanged. The move check proves it.

**Technique 2 — state object, then move.** This is what makes the hardest files safe. Code that shares mutable variables cannot move as text, because a variable passed to another file becomes a copy. So the work is done in two commits:

1. *In place:* every shared `let` of the service becomes a property of one `state` object, and every read and write becomes `state.name`. A parser-based script does the rewrite, never a hand edit. The proof is a round trip: the same script turns `state.name` back into `name`, and the result must equal the file before the commit, byte for byte. The full tests run on this commit alone.
2. *Then:* jobs move to new files as plain moves. Each receives the one `state` object and the functions it calls. Where two jobs call each other, the service passes a one-line forwarding function.

After step 1 nothing is a closure variable any more, so step 2 is technique 1.

**Technique 3 — split a long function by job.** A test that pins the function's behaviour comes first, in its own commit, when the existing tests do not already cover each branch. Then the function becomes a short one that calls named steps, with every statement in its current order. The move check does not apply, so the reviewer reads these commits line by line.

## R.1 — Guard rails

- `tests/js/source-size-budget.test.js`: every source file over 1,500 lines today has a recorded ceiling at its current size. Every other source file under `src/`, `backend/` and `scripts/` fails the test when it passes 1,500 lines. A ceiling only goes down. Slices `R.2` to `R.7` lower the ceilings in the commit that shrinks the file.
- `scripts/check-move-only.js`: for one commit, every removed line must reappear as an added line, ignoring leading whitespace. Added lines that are not moved text must match a short allow list: file header comment, `'use strict'`, `require` and `module.exports` lines, factory wrapper and destructuring lines, `<script>` and `<link>` tags.
- Start-up smoke: launch the app from the tree and fail on any uncaught renderer error, on a renderer script that fails to parse, and on a missing script tag.

## R.2 — `src/renderer/app.js`

### What the file is

One classic script of 434 top-level functions, one class and 265 top-level declarations. All renderer scripts are loaded with `defer` and share one global scope, so a top-level function works the same from any file. The file mixes: helper imports and DOM references (lines 1–342), shared state (344–693), and then every feature of the app, with the Record, History and Summary code interleaved in lines 487–8755 and the later features in separate banner sections.

### How the split works

- New files are **plain scripts, not wrapped.** They hold function declarations, the `AudioVisualizer` class and the state that already sits next to a feature today.
- **All new files load before `app.js`,** in the order of the table below. `app.js` stays last and keeps the helper imports, the DOM references, the shared state at lines 296–693, `registerCleanup`, `runCleanup`, `init`, `loadAudioDevices`, `setupEventListeners`, `setupDevConsole`, the two top-level listeners, the `setupChatWorkspace()` call and the start-up block.
- This order is safe because nothing in a new file runs at load time except literal initialisers. I checked every top-level statement that moves: none reads a name from another file while loading. Functions run only after `app.js` has started the app, when every name exists.
- **Inside each new file, declarations keep the order they have in `app.js` today.** Tests that slice the source between two markers keep working on the joined source in most cases.
- The line ranges in the table are a partition of the base file. The builder generates the files from the base commit with a script, one feature area per commit. A comment that sits directly above a moved declaration moves with it.

### Moves

| Load order | New file in `src/renderer/` | Lines | Source lines in `app.js` |
|---|---|---|---|
| 1 | `history-list.js` | 647 | 487–661, 931–985, 1189–1325, 4017–4071, 4339–4563 |
| 2 | `ui-common.js` | 384 | 732–737, 752–766, 864–929, 987–1187, 2597–2632, 2831–2835, 2885–2912, 8722–8733, 8757–8771 |
| 3 | `summary-ui.js` | 735 | 739–750, 768–862, 2634–2748, 7180–7628, 7905–7968 |
| 4 | `activity-list.js` | 702 | 1327–2028 |
| 5 | `history-speakers.js` | 524 | 2030–2553 |
| 6 | `recording-controls.js` | 727 | 2555–2595, 5524–5821, 6111–6286, 8515–8720, 18264–18269 |
| 7 | `history-detail.js` | 896 | 2750–2770, 2914–2999, 3637–3680, 4566–4974, 7025–7178, 7777–7903, 8459–8513 |
| 8 | `navigation.js` | 348 | 2772–2829, 2837–2882, 3001–3223, 8735–8755 |
| 9 | `home-prompts.js` | 411 | 3225–3635 |
| 10 | `settings-tab.js` | 406 | 3682–3852, 12327–12483, 18472–18549 |
| 11 | `history-tags.js` | 265 | 4073–4337 |
| 12 | `recording-recovery.js` | 287 | 5823–6109 |
| 13 | `recording-session.js` | 878 | 6288–7023, 7632–7773 |
| 14 | `transcript-export.js` | 488 | 7970–8457 |
| 15 | `ai-addon-settings.js` | 1,140 | 8773–9172, 10356–11095 |
| 16 | `summary-model-library.js` | 1,181 | 9174–10354 |
| 17 | `transcription-engine-settings.js` | 1,229 | 11097–12325 |
| 18 | `gpu-settings.js` | 751 | 12485–13031, 13527–13602, 18135–18262 |
| 19 | `cuda-migration.js` | 490 | 13033–13522 |
| 20 | `update-ui.js` | 668 | 13604–14271 |
| 21 | `audio-visualizer.js` | 860 | 14273–15132 |
| 22 | `audio-player.js` | 238 | 15170–15407 |
| 23 | `audio-import.js` | 337 | 15410–15746 |
| 24 | `downloads-indicator.js` | 616 | 15748–16363 |
| 25 | `chat-view.js` | 915 | 16365–17279 |
| 26 | `chat-workspace.js` | 851 | 17281–18131 |
| 27 | `mic-preflight.js` | 200 | 18271–18470 |
| 28 | `storage-settings.js` | 365 | 18551–18915 |
| 29 | `onboarding-wizard-view.js` | 921 | 18918–19838 |
| 30 | `onboarding-wizard.js` | 569 | 19843–20411 |
| 31 | `app.js` | about 1,400 | Everything not listed above |

What each file holds:

- **`ui-common.js`:** placeholder, select, SVG, button-state and toast helpers, `renderMarkdownInto`, `addLog`, `setStatusBadge`.
- **`history-list.js`, `history-tags.js`, `history-speakers.js`, `history-detail.js`:** the meeting-detail cache and list, tag pickers and filter, the speaker panel with audio seek, and the open meeting (selection, title editing, transcript render, retry, copy, delete).
- **`activity-list.js`:** the Home activity queue, rename, completion toast and queue-state handling.
- **`recording-controls.js`, `recording-recovery.js`, `recording-session.js`:** the record button, mute, mode menu, timer, presence and hydration; the interrupted-capture banner and dialog; preflight, start, countdown, stop, discard and the transcription that follows a stop.
- **`summary-ui.js`, `summary-model-library.js`, `ai-addon-settings.js`:** summary generation and language confirmation; the model library cards; add-on progress, footprints and the Settings listeners.
- **`home-prompts.js`:** setup-prompt dismissal, the transcript gate and the Home add-on call to action.
- **`settings-tab.js`, `storage-settings.js`, `gpu-settings.js`, `cuda-migration.js`, `transcription-engine-settings.js`:** one file per Settings area. `settings-tab.js` also holds settings persistence.
- **`chat-view.js`, `chat-workspace.js`:** Chat state and rendering; threads, scope, sending and set-up. The cut at line 17280 keeps the two files in source order.
- **`onboarding-wizard-view.js`, `onboarding-wizard.js`:** wizard state and step rendering; open, close, navigation and set-up actions.
- **The rest:** `navigation.js` (tabs and keyboard shortcuts), `transcript-export.js`, `update-ui.js`, `audio-visualizer.js`, `audio-player.js`, `audio-import.js`, `downloads-indicator.js`, `mic-preflight.js`.

### Shared state

| State | Owner after `R.2` | Note |
|---|---|---|
| Helper imports, DOM references and the state at `app.js` lines 296–693 | `app.js` | 162 names. 87 are used by one file only, 29 by two and 46 by three or more. They stay in `app.js` during the moves. The 87 single-file names then move to their owner, see [After the moves](#after-the-moves). |
| `chatState` | `chat-view.js` | Also read by `chat-workspace.js`, `summary-model-library.js`, `cuda-migration.js`, `ai-addon-settings.js`, `history-tags.js`, `summary-ui.js`. |
| Distribution mode and the GPU and CUDA check results (`cachedDistributionMode`, `lastGpuCheckInfo`, `lastCudaCheckInfo`, `lastStoreSystemCudaStatus`) | `settings-tab.js` | Read by nine files. |
| Onboarding wizard state (14 names) | `onboarding-wizard-view.js` | Also read by `onboarding-wizard.js`, `transcription-engine-settings.js`, `settings-tab.js`. |
| `micPreflightController`, `micPreflightSnapshot` | `mic-preflight.js` | Also read by the two onboarding files. |
| `currentMeetingTranscriptGate` | `home-prompts.js` | Also read by `history-detail.js`, `summary-ui.js`. |
| `lastSummaryErrorEvent`, `lastHistoryQaErrorEvent`, `closeSummaryLanguageConfirmation` | `summary-ui.js` | The second is used only by `chat-workspace.js`. It stays where it is declared today. |
| `summaryDeviceCheck*` | `summary-model-library.js` | Also read by `ai-addon-settings.js`. |
| `triggerAudioImportFromUi` | `audio-import.js` | Also read by three files. |
| Update, visualiser, export-dialog and data-export state | The file of that feature | Used by that feature only. |

### Order of the commits

1. **Tests first.** A shared test helper returns the renderer source joined in `index.html` order. The 35 test files that read `app.js` use it. No assertion changes.
2. **A script-order test.** It checks that every script in `index.html` exists, that `app.js` is last, and that no top-level name is declared in two renderer scripts. Two functions with the same name in two scripts do not raise an error in the browser. The later one silently wins, so only a test catches it.
3. **The moves, from the most separate to the most entangled:** `audio-visualizer`, `update-ui`, `downloads-indicator`, `cuda-migration`, `gpu-settings`, `storage-settings`, `mic-preflight`, `audio-player`, `audio-import`, the two onboarding files, the two chat files, `transcription-engine-settings`, `summary-model-library`, `ai-addon-settings`, `settings-tab`, `transcript-export`, `history-tags`, `history-speakers`, `history-list`, `history-detail`, `activity-list`, `summary-ui`, `home-prompts`, `navigation`, `recording-recovery`, `recording-controls`, `recording-session`, `ui-common`.
4. After each move: the move check, the start-up smoke and the renderer tests.

Tests whose markers will sit in more than one file, and so need the joined source or a new anchor: `chat-navigation`, `summary-setup-prompts`, `speaker-setup-ux.behavioral`, `transcription-engine-renderer.behavioral`, `renderer-helper-characterization`, `ipc-contract-snapshot`, `downloads-indicator-helpers`, `mic-preflight-helpers`, `onboarding-wizard-helpers`, `perf-gpu-renderer`, `tag-interactions.behavioral`, and seven more with two files each.

### After the moves

These run once the 30 files exist, each as its own commit.

1. **State moves to its owner.** The 87 names declared in `app.js` that one file uses move to that file. They are DOM references and literal initialisers, so each is a plain move. A name that two or more files use stays in `app.js`, which is then the place for shared state only.
2. **Long functions split** with technique 3: `setupEventListeners` (546 lines) into one listener set-up function per feature, each in that feature's file; `renderSummaryModelLibrary` (672); `startRecording` (378); `checkGPUStatus` (371); `renderChatStream` (335); `setupAudioImport` (336); `renderActivityList` (306); `setupChatWorkspace` (290); `renderOnboardingTranscriptionStep` (286); `renderUpdateUi` (264). The `AudioVisualizer` class (844 lines) stays whole in its own file.
3. **`onboarding-wizard-helpers.js`** (1,744 lines, one wrapped module of pure helpers) gives its step-view builders to a new `onboarding-wizard-step-helpers.js`. The old global keeps every key by re-exporting them, so no caller changes.

Because the renderer has no DOM tests, each split in step 2 is checked by the start-up smoke from `R.1`, extended to open every tab and the onboarding wizard, and by one manual pass through the app at the gate.

## R.3 — `src/renderer/styles.css`

Later sections override earlier ones, so the file is cut in place and the pieces load in the same order. No rule moves past another rule. Every cut below sits between two top-level rules. The files go in `src/renderer/styles/` and `index.html` links them in this order. `styles.css` is removed.

| File | Source lines | Lines | Main sections |
|---|---|---|---|
| `01-foundation.css` | 1–527 | 527 | Tokens, reset, loading screen, app shell |
| `02-controls.css` | 528–990 | 463 | Cards, set-up section, buttons, legacy tabs |
| `03-recording.css` | 991–1769 | 779 | Recording section, visualiser, Home activity |
| `04-history.css` | 1770–2512 | 743 | Developer console, History layout, audio player |
| `05-transcript.css` | 2513–3382 | 870 | Transcript pane, footer |
| `06-settings.css` | 3383–4368 | 986 | Settings cards |
| `07-settings-controls.css` | 4369–5078 | 710 | Shared switch and the rest of Settings |
| `08-updates.css` | 5079–5774 | 696 | Update indicator, popover and card |
| `09-gpu-modal.css` | 5775–6112 | 338 | GPU call to action, modal, scrollbars |
| `10-visual-foundation.css` | 6113–7201 | 1,089 | The v2.9 visual layer, History search |
| `11-chat.css` | 7202–8600 | 1,399 | Chat workspace |
| `12-tags.css` | 8601–9627 | 1,027 | Recording tags |
| `13-settings-extras.css` | 9628–9834 | 207 | Search hint, GPU links, storage, export dialog |
| `14-downloads.css` | 9835–10104 | 270 | Downloads indicator |
| `15-cuda-migration.css` | 10105–10379 | 275 | CUDA migration card |
| `16-onboarding.css` | 10380–11019 | 640 | Onboarding wizard |

Proof: the 16 files joined in order are byte for byte the old file, checked by a test that stays in the suite. The 11 test files that read `styles.css` read the joined text through one helper. The content-security policy already allows local stylesheets.

## R.4 — `src/main/transcription-service.js`

### What the file is

`createTranscriptionService` is one function of 4,997 lines. Every job inside it reaches the same 70 injected dependencies, ten shared maps, sets and state objects, and two mutable variables. `registerIpc` inside it is 1,379 lines and holds eleven handlers. The jobs call each other in both directions, which is why this is not a plain move.

### How the split works

Each job becomes a file under `src/main/transcription/` that exports one `create…(context)` function. The function unpacks the names it needs from `context` at the top and then holds the moved functions with their bodies unchanged. The service calls each one once and passes the same map and set objects, so there is one shared reference and never a copy. Where job A needs a function from job B and B needs one from A, the service passes a one-line forwarding function. The export keys of the service and of the file do not change.

### Stage 1 — jobs nothing else calls back into

| New file | Source lines | Lines | Job |
|---|---|---|---|
| `qwen3-asr-temp.js` | 140–264 | 125 | Module-level temp-folder clean-up. A plain move. |
| `spawn-args.js` | 371–402, 414–533 | 152 | Store-mode checks, Python and diarization argument and environment builders |
| `temp-dirs.js` | 535–746 | 212 | Temp roots, sweeps and clean-up |
| `parakeet-probe-cache.js` | 765–905 | 141 | Probe fingerprint and cache |
| `diarization-artifacts.js` | 1345–1686 | 342 | Diarization availability and status, artifact and captions sidecar writes |
| `engine-setup-ipc.js` | 3891–4791 | 901 | Parakeet and Qwen3-ASR set-up, validate, remove and cancel handlers with their helpers |
| `job-ipc.js` | 4793–5267 | 475 | Diarize, finalize, cancel, resume, queue-state and retry handlers |

After stage 1 the file is about 3,100 lines.

### Stage 2 — the two job runners

| New file | Source lines | Lines | Job |
|---|---|---|---|
| `qwen3-asr-device.js` | 2412–2775, 3274–3321 | 412 | AVX2 and CUDA 13 detection, engine status, target options. Holds the two mutable variables with every function that reads them. |
| `parakeet-job.js` | 1688–2410 | 723 | Probe, temp folder, process and the Parakeet meeting job |
| `qwen3-asr-job.js` | 2777–3272 | 496 | Bootstrap validation, process and the Qwen3-ASR meeting job |

The queue calls the job runners and the job runners call back into the queue, so the service passes forwarding functions in both directions. The bodies move unchanged.

### Stage 3 — the queue and request core

What is left is the dependency list, the per-meeting control queue (lines 404–412), the queue and job state (lines 907–1343) and request resolution with finalize and resume (lines 3323–3887). Only two mutable variables exist in the whole service and stage 2 has already moved them, so the rest is shared through maps and sets, which are safe to pass. The core moves as two files, `queue-jobs.js` (admission, epochs, delete guards, status updates) and `request-resolution.js` (request staging, finalize, resume), with forwarding functions between them. The service file becomes the wiring: build the context, call each `create…` function once, return the same export keys.

Then technique 3 for the long functions: `runParakeetMeetingJob` (371 lines), `runQwen3AsrMeetingJob` (271), the `setup-transcription-engine` handler (250) and the `validate-transcription-engine` handler (219).

### `src/main/parakeet-setup.js` (2,348 → 1,200 or less)

68 top-level functions and two module variables. Target resolution and catalogue verification move to `src/main/parakeet/target.js` and `src/main/parakeet/catalog-verify.js` as plain moves behind the same exports. The two variables move with every function that uses them. Then `getStatus` (313 lines) and `setupParakeet` (357) split with technique 3.

### Tests that pin behaviour

`tests/js/transcription-service-admission.test.js` and the other tests that build the service with fake dependencies pass without edits. The IPC contract snapshot and the compute-queue membership tests scan every file under `src/main/`, so they follow the moves. One added test compares the export keys of the service object before and after.

## R.5 — `src/main.js` and `src/main/recorder-service.js`

One builder owns both, because the recorder split changes how `main.js` wires the service.

### `src/main/recorder-service.js` (3,026 → 800 or less)

The service function is 2,908 lines with 38 mutable variables that every job reads. This is the file technique 2 exists for.

1. **State object, in place.** The 38 variables become `state`. Round-trip proof and the full tests.
2. **Moves,** into `src/main/recorder/`:

| New file | Source lines | Job |
|---|---|---|
| `capture-recovery.js` | 410–947 | Interrupted-capture discovery, the recovery batch and its prompt state |
| `recovered-recordings.js` | 1705–1888 | Persisting a recovered recording and staging its transcription request |
| `stop-cancel.js` | 1102–1516 | Stop, cancel and the two waits |
| `quit-during-recording.js` | 1532–1703 | The quit workflow while a recording runs |
| `recorder-ipc.js` | 1935–2995 | The nine handlers |

3. **`start-recording` handler split** (about 790 lines) with technique 3: validate the request, resolve devices and arguments, spawn the recorder, wire its output, confirm start-up.

The 38 variables stay in one object owned by the service file. Giving each job its own state is not attempted.

Proof: the recorder tests, `tests/js/recorder-event-contract.test.js`, and a real recording on each platform. Linux is run from this machine. Windows and macOS are manual gates for the owner.

### `src/main.js` (2,638 → 1,400 or less)

1. **Four plain moves first:**

| New file in `src/main/` | Source lines | Job |
|---|---|---|
| `recording-path-guards.js` | 2371–2468 | The three safe-path checks, `validateAiMetadataPaths` and the two error summaries |
| `process-termination.js` | 2470–2523 | `terminateProcessBestEffort` |
| `managed-process-args.js` | 1389–1480 | Speaker-ID path, diarization validation, Python module and summary argument builders |
| `summary-device-memory.js` | 247–310 | `getSummaryDeviceMemory` with its four cache variables |

2. **Lifecycle state object, in place.** The 31 module variables (`mainWindow`, `isQuitting`, the service references, the quit and updater flags) become one `appState` object in `src/main/app-state.js`.
3. **Moves:**

| New file in `src/main/` | Source lines | Job |
|---|---|---|
| `quit-drain.js` | 499–640 | In-flight AI work checks and the drain before quit |
| `startup-cleanup.js` | 642–757 | The three scheduled clean-ups |
| `updater-wiring.js` | 1223–1345 | Updater service creation and its handlers |
| `startup-diagnostics.js` | 1483–1930 | Python and FFmpeg checks, deferred start-up tasks |
| `app-window.js` | 1941–2176 | Window, menu and macOS permission check |

`main.js` keeps the imports, the service wiring, `app.whenReady`, the `before-quit` handler and the two small handlers. `tests/js/ipc-contract-snapshot.test.js` passes unchanged. `tests/js/perf-cold-start.test.js` slices the start-up section by position and is pointed at the new file.

## R.10 — AI add-on files

`src/ai-addon-state.js` and `src/ai-addon/manifest-store.js` are hot files with one writer, so one builder does this slice in order.

### `src/ai-addon/manifest-store.js` (3,800 → 1,500 or less)

109 top-level functions and no mutable module state, so this is a plain move behind the same 62 export keys. A new file must never `require` `manifest-store.js` back. The order below prevents that.

| Order | New file in `src/ai-addon/` | Source | Lines |
|---|---|---|---|
| 1 | `manifest-paths.js` | The path, size and file primitives that the files below use: `bindFsMethod`, `loadManifest`, `safePathSegment`, the cache and runtime directory getters (lines 85–228 and 711–841 in part), `hashFileSha256`, `isPinnedSha256`, `isPinnedByteSize`, `linuxAllowlistedLibraryExists` | about 350 |
| 2 | `summary-runtime-cache.js` | Summary runtime validation and verification, lines 1515–2699, with its two fingerprint caches | about 1,170 |
| 3 | `summary-runtime-env.js` | `buildSummaryRuntimeEnv`, lines 2701–2984 | 284 |
| 4 | `speakrs-runtime.js` | Speaker-ID command-line path and spawn environment (lines 230–494) and cache checks (lines 1048–1434), with its fingerprint cache | about 640 |

The builder computes the exact membership of `manifest-paths.js` as everything files 2 to 4 use from the rest. Then technique 3 for `checkAiAddonSetupStatus` (385 lines) and `buildSummaryRuntimeEnv` (284).

### `src/ai-addon-state.js` (2,264 → 800 or less)

More than half of this file is frozen data: the summary runtime artifacts (lines 85–380), the retired models (1031–1161) and the model catalogue (1163–1370). The data moves to `src/ai-addon/catalog/summary-runtime-artifacts.js`, `retired-summary-models.js` and `model-catalog.js`, and the file re-exports the same keys. These are plain moves. The checks that pin catalogue hashes and sizes read the new files.

### `src/ai-addon/summary-setup.js` (2,137 → 900 or less)

`setupSummaryModel` is one function of 1,282 lines. Technique 3, in this order: resolve and check the artifact (lines 792–889), repair or install the runtime (1194–1318), download and verify the model files (1320–1868), validate and record the result (1870–1997). The download step is itself 549 lines and splits again into plan, fetch and verify. `installSummaryRuntime` (247 lines) moves to `src/ai-addon/summary-runtime-install.js` as a plain move.

This file was changed in the local-AI runtime phase, and its error paths decide whether a half-installed model is cleaned up. A test that pins each failure branch comes first.

## R.11 — History, Chat and storage services

### `src/main/history-qa-service.js` (2,528 → 1,200 or less)

1. Plain moves of the module-level helpers, re-exported under the same keys:

| New file in `src/main/history-qa/` | Source lines | Job |
|---|---|---|
| `chat-history.js` | 76–126 | Chat history turns for the prompt |
| `llama-server-binary.js` | 128–396 | Loopback port, spawn, file hash, binary lookup, health probe and abortable waits |

2. Technique 2 on the service function, then `llama-server-lifecycle.js` (eligibility, start, stop, unload, shutdown; lines 543–1184) and `qa-session.js` (`startTwoPhaseQaSession` and `runPythonStdinJson`; lines 1199–1617) move out.
3. Technique 3 on `askHistory` (677 lines): resolve scope and eligibility, retrieve, build the prompt, run the session, record the answer.

### `src/main/meeting-manager-client.js` (1,645 → 1,200 or less)

The module-level normalisers (lines 1–472) move to `src/main/meetings/normalize-records.js`, and `registerIpc` (181 lines) to `src/main/meetings/meeting-ipc.js`. Plain moves behind the same exports.

### `src/main/storage-export-service.js` (1,642 → 1,100 or less)

`buildExportPlan` (221 lines) and `exportUserDataZip` (289) move to `src/main/storage/export-plan.js` and `src/main/storage/export-archive.js`. The later storage-location and import phases add code here, so the split gives them a place to land.

## R.6 — Library and search

These are not text moves. One long function becomes a short one that calls named steps. The steps keep the statements in their current order. Existing tests pass unchanged.

**`_sync_connection` in `backend/search/history_index.py` (323 lines).** The steps, in order:

| New function | Source lines | Job |
|---|---|---|
| `_read_known_extra_dirs` | 1675–1681 | Read the extra folders recorded by the last sync |
| `_read_existing_index_rows` | 1694–1719 | Create the file-stat table if missing and read the indexed rows and signatures |
| `_collect_changed_snapshots` | 1721–1749 | Walk the meetings, skip unchanged ones on the fast stat path and snapshot the rest |
| `_resolve_stable_fingerprint` | 1755–1773 | Decide whether a reusable sync fingerprint may be stored |
| `_write_fresh_index` | 1775–1860 | Bulk insert for a fresh build, in one transaction |
| `_write_incremental_index` | 1861–1977 | Delete removed meetings, replace changed ones and refresh signatures, in one transaction |

Kept exactly: the first fingerprint is taken before `list_meetings()`, the second after the snapshots, and each write path stays in one `with conn:` block. The two write paths build the same row tuples. Merging that duplication is not part of this slice.

**`scan_and_sync_recordings` in `backend/meeting_manager.py` (274 lines).** New private methods on `MeetingManager`, so the class stays the test seam:

| New method | Source lines | Job |
|---|---|---|
| `_snapshot_known_meetings_for_scan` | 577–585 | Reconcile import transactions and snapshot known audio names and ids, under the metadata guard |
| `_recover_recorder_temps_for_scan` | 594–605 | Recorder temp recovery, with its warning |
| `_discover_scan_candidates` | 607–688 | Walk the audio files and build candidates, outside the metadata guard |
| `_commit_scan_candidates` | 693–826 | Re-check every candidate against live state, write placeholders, save once, and remove placeholders on failure |

Kept exactly: the scan-recovery guard wraps the whole method, the metadata guard is held only in the first and last step, and every call still goes through `meeting_scan.<name>` and `self.<name>` so the tests' patches keep working.

**`retrieve_evidence` in `backend/history_qa/retrieval.py` (338 lines).** Its branch order decides which evidence Chat sees, and no test set proves a split changed nothing. So the first commit adds one: a fixed small library and a list of questions, with the exact passages and order the function returns today. Then the function splits by job with technique 3: parse the question, choose the route, gather candidates, rank and trim. The test set stays in the suite.

**File splits, as plain moves behind the same imports.**

| File | New modules | What moves |
|---|---|---|
| `backend/search/history_index.py` (68 top-level definitions) | `backend/search/passages.py`, `backend/search/index_sync.py`, `backend/search/index_query.py` | Snippet and passage building (lines 258–688); fingerprint, scan context, snapshots and sync (801–1986); query and search (2335–2713). `history_index.py` keeps the schema, the connection and the public functions, and imports the rest so every existing import still works. |
| `backend/meeting_manager.py` | `backend/meetings/cli.py` | `main()` (275 lines) and its argument handling. `python -m backend.meeting_manager` keeps working through a three-line call. |

A test that patches a name on `history_index` keeps working only if the code that reads the name still looks it up there. The builder lists those patches first, and a function whose patched name would stop taking effect stays in `history_index.py`.

## R.7 — Recorder backend

**`finalize_capture` in `backend/audio/streaming_post_processor.py` (422 lines).** It runs on the stop-and-save path, so a mistake can lose a recording. The steps:

| New function | Source lines | Job |
|---|---|---|
| `_open_finalization_session` | 1165–1226 | Validate arguments, open or adopt the coordinator and check the capture state |
| `_normalize_capture_tracks` | 1267–1289 | Normalise the microphone track and, when present, the desktop track |
| `_plan_capture_mix` | 1309–1392 | Align frame counts, choose the primary track and decide on one-sided output and enhancement |
| `_write_final_audio` | 1401–1487 | Stream the mix through FFmpeg, compress, verify that it decodes and promote the file |
| `_cleanup_finalized_session` | 1498–1513 | Remove intermediate files and update the manifest |

Kept exactly: the `try`, both `except` handlers and the `finally` block stay in `finalize_capture`, with the stage markers called in the same order and the `before_cleanup` hook at the same point. Only straight-line blocks become functions.

**The three recorders.** All three define the same 18 names, among them `_send_json_message`, `_send_event_message`, `_send_warning_message`, `_send_error_message`, `input_listener`, the spool open, close and release methods and `main`. The builder diffs them and moves to `backend/audio/base_recorder.py` only what is identical apart from names: the four emitters, the shared command-line arguments and the shared start of `main()` (audit findings 15 and 16 of the recording area). Each recorder keeps importing the moved names, so they stay attributes of each recorder module. A function that a test patches on the recorder module, or that reads a patched name, does not move.

Proof: `tests/js/recorder-event-contract.test.js`, `tests/python/test_recorder_event_contract.py`, `test_recorder_mute_gate.py`, `test_linux_recorder.py`, `test_streaming_post_processor.py` and `test_recorder_temp_and_scan_recovery.py` pass unchanged. A real recording on Windows, then on macOS and Linux, is a manual gate.

## R.8 — Audit clean-up

The 21 findings marked "Refactor backlog" in the [audit record](V0_5_3_AUDIT.md), one per commit, after the splits so each lands in its final file. Findings 15 and 16 of the recording area are done in `R.7`.

| Area | Findings | Kind |
|---|---|---|
| Recording backend | 15, 16 | Unused helpers, repeated code (with `R.7`) |
| Library, search and Chat retrieval | 7, 8, 9, 11, 12 | 7 and 8 are slow paths and need a measurement first. The rest are duplicates and unused code. |
| Summaries, transcription and speaker ID | 15, 16, 17 | Duplicates and unused helpers |
| Main process and IPC | 10, 11, 13 | 13 is a slow path and needs a measurement first |
| AI add-ons, set-up and build | 9, 10 | Unused code |
| Renderer | 5, 6, 7, 12, 14, 15 | 5, 6 and 7 are slow paths and need a measurement first |

Order: unused code, then duplicates, then slow paths. A slow path is changed only when a measurement shows the gain. Otherwise the finding gets a written reason for waiting.

## What is not attempted

| Item | Why |
|---|---|
| Separate modules in the renderer | After `R.2` every file still shares one script scope. Turning each into a closed module means making every cross-file call explicit, with no DOM tests to catch a missed one. See question 1. |
| One state object per job in `recorder-service.js` and `main.js` | The single `state` object is enough to split the files. Dividing it by job is a design change with no size gain. |
| `index.html` and the two developer scripts | Listed as exceptions under the first table. |

## Lanes

The work is seven lanes instead of three. No two lanes edit the same file.

| Lane | Slices | Files |
|---|---|---|
| A | R.1 | Guard rails, before anything else |
| B | R.2, R.3 | `src/renderer/` |
| C | R.4 | `transcription-service.js`, `parakeet-setup.js` |
| D | R.5 | `main.js`, `recorder-service.js` |
| E | R.6, R.7 | Python backend |
| F | R.10 | `ai-addon-state.js`, `src/ai-addon/` |
| G | R.11 | `history-qa-service.js`, `meeting-manager-client.js`, `storage-export-service.js` |
| — | R.8, then R.9 | Audit clean-up and records, after all lanes |

Lanes B, C, D and E start together after `R.1`. Lanes F and G start when two of those finish, so at most four builders run at once.

## Questions for the owner

1. **Renderer modules.** This map leaves the renderer files sharing one scope, with state owned by the file that uses it. Closing each file into a module is the one item not attempted. Doing it safely needs DOM tests first, which means a decision on adding a DOM test library. Is the shared scope acceptable for this release?
2. **Manual gates grow.** `recorder-service.js` and the three recorders need a real recording on Windows and macOS before the push. Linux is run from the lead's machine. The phase cannot be pushed as passed without the owner's Windows and macOS runs, or it is pushed with those gates recorded as open.
3. **Seven lanes and four builders at once,** instead of three lanes. This also makes the phase roughly three times the size of the first proposal.
4. **Technique 3 commits are not proved by the move check.** There are about 30 of them. The reviewer reads each line by line, and `R.6`, `R.7`, `R.10` and the `start-recording` split are on paths where a mistake loses data or a model install.
5. **For the files added in this version** (`parakeet-setup.js`, `ai-addon-state.js`, `summary-setup.js`, `meeting-manager-client.js`, `storage-export-service.js`, and the `history_index.py` file split) this page gives the jobs and targets. Each builder writes the exact line list as its first step and the lead checks it before any move.
