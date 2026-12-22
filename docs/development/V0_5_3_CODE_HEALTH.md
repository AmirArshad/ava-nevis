# v0.5.3 Code Health — Extraction Map

Status: **scope settled with the owner on `2026-12-21`.** The decisions are in [Decisions](#decisions). The first draft sent the hardest files to a backlog. The owner asked for a complete pass instead, so this version takes every file and says how.

This is slice `R.0` of the `v0.5.3` code-health phase in [todo.md](../../todo.md). It says, for each large file, what the file mixes, where each part goes, who owns the shared state, the order of the moves and the tests that pin behaviour first. The phase changes where code lives. It changes no behaviour.

**Part A is implemented.** See [Part A result](#part-a-result) for the sizes, the corrections to this map and what was left. **Part B is implemented.** See [Part B result](#part-b-result).

The rules for a move are the [extraction rules](../initiatives/AVANEVIS_CODEBASE_REFACTOR.md#how-to-implement-each-extraction-read-this-first) and [abort conditions](../initiatives/AVANEVIS_CODEBASE_REFACTOR.md#abort-conditions) of the earlier refactor design. Line numbers in this page are from `release/0.5.3` at `80465465`.

## Sizes and targets

The goal: **no source file under `src/` or `backend/` over 1,500 lines, and no function over 250 lines of its own,** with the exceptions listed at the end of this section. A function's own lines are its lines minus the lines of functions nested inside it, so a service factory or a module wrapper is judged by its parts.

| File | Lines now | After part A | After part B | Slice | How |
|---|---|---|---|---|---|
| `src/renderer/app.js` | 20,425 | 1,450 or less | 1,000 or less | R.2 | 30 files by feature, state to its owner, then `setupEventListeners` and the other long functions split |
| `src/renderer/styles.css` | 11,019 | Replaced by 16 files, each 1,400 or less | — | R.3 | Cut at 15 points |
| `src/renderer/onboarding-wizard-helpers.js` | 1,744 | 1,000 or less | — | R.2 | Second helper module behind the same global |
| `src/main/transcription-service.js` | 5,311 | 1,000 or less | — | R.4 | Job files in three stages |
| `src/main/parakeet-setup.js` | 2,348 | 1,500 or less | 1,500 or less | R.4 | Plain moves, then `getStatus` and `setupParakeet` split |
| `src/main/recorder-service.js` | 3,026 | 800 or less | — | R.5 | State object first, then five job files, then `start-recording` split |
| `src/main.js` | 2,638 | 1,500 or less | — | R.5 | Lifecycle state object first, then nine files |
| `src/ai-addon/manifest-store.js` | 3,800 | 1,500 or less | — | R.10 | Four files behind the same exports |
| `src/ai-addon-state.js` | 2,264 | 1,500 or less | — | R.10 | Catalogue helpers, then catalogue data, move out |
| `src/ai-addon/summary-setup.js` | 2,137 | 1,900 or less | 1,200 or less | R.10 | `setupSummaryModel` split by job into step files |
| `src/main/history-qa-service.js` | 2,528 | 1,500 or less | 1,200 or less | R.11 | Helpers and server lifecycle move, then `askHistory` split into step files |
| `src/main/meeting-manager-client.js` | 1,645 | 1,200 or less | — | R.11 | Normalisers and handlers move |
| `src/main/storage-export-service.js` | 1,642 | 1,200 or less | — | R.11 | State object, then export plan and archive writing move |
| `backend/search/history_index.py` | 2,839 | 1,200 or less | — | R.6 | Four modules behind the same imports; `_sync_connection` split in part B |
| `backend/meeting_manager.py` | 1,773 | 1,500 or less | 1,500 or less | R.6 | Command line moves out; `scan_and_sync_recordings` split |
| `backend/history_qa/retrieval.py` | 1,670 | 1,400 or less | — | R.6 | Question parsing moves out; `retrieve_evidence` split after a test set |
| `backend/audio/streaming_post_processor.py` | 1,563 | 1,400 or less | — | R.7 | Track reading and normalising move out; `finalize_capture` split |
| `backend/audio/windows_recorder.py`, `linux_recorder.py` | 1,524 / 1,567 | 1,500 or less | — | R.7 | Shared command-line code moves out |
| `backend/audio/macos_recorder.py` | 1,765 | 1,650 or less | 1,650 or less | R.7 | The same move does not bring it under 1,500. It keeps a ceiling unless the builder finds a plain move for its capture-thread methods. Done after part B, on a Mac: [1,430 lines](#the-macos-recorder). |

A file split in place does not get shorter. Where a target needs it, the steps of a split function go to a new file, and the section for that file says which.

Exceptions, each with a recorded ceiling instead of a split:

- `src/renderer/index.html` (2,614 lines) is markup. It cannot be split without a build step, which this app does not have.
- `scripts/benchmarks/v0_5_performance_baseline.js` (2,227) and `scripts/build-msix.js` (1,555) are developer tools, not product code.
- A function over 250 own lines that is one table, one catalogue or one render template may stay whole with a one-line reason in this page.

### Every function over the limit today

Measured with a parser on the base commit, by own lines. Part B takes all of them.

| Function | File | Own lines | Lane |
|---|---|---|---|
| `setupSummaryModel` | `src/ai-addon/summary-setup.js` | 1,110 | F |
| `buildUpdateViewModel` | `src/renderer/update-notification-helpers.js` | 519 | B |
| `buildBackendGpuGuidance`, `buildStoreGpuStatusViewModel` | `src/renderer/gpu-status-helpers.js` | 386, 288 | B |
| `finalize_capture` | `backend/audio/streaming_post_processor.py` | 384 | E |
| `setupQwen3Asr` | `src/main/qwen3-asr-setup.js` | 376 | C |
| `checkGPUStatus`, `startRecording`, `renderModelCard`, `renderOnboardingTranscriptionStep`, `renderUpdateUi`, `renderChatStream` | `src/renderer/app.js` | 365, 363, 299, 275, 264, 251 | B |
| `askHistory` | `src/main/history-qa-service.js` | 355 | G |
| `_sync_connection` | `backend/search/history_index.py` | 323 | E |
| `getStatus` | `src/main/parakeet-setup.js` | 290 | C |
| `start` | `src/renderer/mic-preflight-helpers.js` | 278 | B |
| `main`, `scan_and_sync_recordings` | `backend/meeting_manager.py` | 275, 274 | E |
| The body of `createTranscriptionService` | `src/main/transcription-service.js` | 272 | C, gone after part A |
| `resolveWindowsFeature` | `src/main-process/gpu-runtime-resolver.js` | 268 | C |
| `buildOnboardingTranscriptionStepView`, `buildOnboardingAddonsStepView` | `src/renderer/onboarding-wizard-helpers.js` | 265, 251 | B |
| `buildSummaryRuntimeEnv` | `src/ai-addon/manifest-store.js` | 264 | F |

Part B also splits the functions that are long in total but hold nested callbacks, where the sections below name them: the `start-recording` handler, `setupEventListeners`, `renderSummaryModelLibrary`, `retrieve_evidence`, the job runners and the set-up handlers.

## Rules that apply to every move

1. **One commit moves text and adds only what the move needs:** the new file's wrapper, `require` and export lines, and `<script>` or `<link>` tags. A logic change is its own commit with its own test.
2. **Text is cut and pasted by script,** never retyped. The move check from `R.1` runs on every move commit.
3. **A test that reads source is pointed at the new files.** Its assertions do not change. Only the file it reads, the anchor it slices from or the module it patches changes. It is not deleted or loosened. Acceptance lines that say "tests pass unchanged" mean this.
4. **The public surface stays:** IPC channel names and payloads, the export keys of every imported file, the recorder output contract, Python command-line arguments and JSON output.
5. **Mutable state moves only together with every function that reads or writes it.** If one reader has to stay behind, the state stays too. A `let` is never passed by value into another file.
6. **If a move breaks a test it did not mean to change, revert it** and retry as a smaller move. If it still cannot be done safely, the code stays where it is, the file keeps a ceiling, and the reason is written in this page and in the phase report. The other lanes carry on. Nothing is left without a written reason.

## Three techniques

Every change in this phase is one of these three. A commit uses exactly one.

**Technique 1 — plain move.** Text leaves one file and lands in another unchanged. The move check proves it. A group of functions inside a service function moves the same way: the new file wraps them in one `create…(context)` or `register…(ipcMain, context)` function that unpacks the names they use, and the bodies do not change.

This phase overrides two points of the earlier refactor design. New renderer files are plain scripts and are not wrapped under a global of their own, because the code they hold shares state with `app.js`. And a test may be pointed at a new file, under rule 3.

**Technique 2 — state object, then move.** This is what makes the hardest files safe. Code that shares mutable variables cannot move as text, because a variable passed to another file becomes a copy. So the work is done in two commits:

1. *In place:* every shared `let` of the service becomes a property of one state object, and every read and write becomes a property access. A parser-based script with scope analysis does the rewrite, never a hand edit. The object gets a name that nothing in the file uses yet (`recorderState`, `appState`, `qaState`, `exportState`), because `recorder-service.js` already has a parameter called `state`. A shorthand property `{ name }` becomes `{ name: recorderState.name }`.
   Two proofs, both needed. The round trip: the script turns the property accesses back into names, and the parsed tree must equal the parsed tree of the file before the commit. That shows the rewrite is reversible, but not that it is complete. The free-identifier check from `R.1` shows the rest: every name in the file still resolves to a declaration, a parameter or a known global. The full tests run on this commit alone.
2. *Then:* jobs move to new files as plain moves. Each receives the one `state` object and the functions it calls. Where two jobs call each other, the service passes a one-line forwarding function.

After step 1 nothing is a mutable closure variable any more, so step 2 is technique 1. The free-identifier check runs on every move commit too. It is what catches a moved function that lost a name, including in an error branch that no test runs.

**Technique 3 — split a long function by job.** A test that pins the function's behaviour comes first, in its own commit, when the existing tests do not already cover each branch. Then the function becomes a short one that calls named steps, with every statement in its current order. The move check does not apply, so the reviewer reads these commits line by line.

## R.1 — Guard rails

- `tests/js/source-size-budget.test.js`: every source file over 1,500 lines today has a recorded ceiling at its current size. Every other source file under `src/`, `backend/` and `scripts/` fails the test when it passes 1,500 lines. A ceiling only goes down. Slices `R.2` to `R.7` lower the ceilings in the commit that shrinks the file.
- `scripts/check-move-only.js`: each move commit carries a small manifest: source file, line ranges on the parent commit, target file. The script rebuilds each target from the parent commit and the ranges and compares it with the committed file exactly, apart from the indentation of a block that changed nesting depth. Every line in a target that is not moved text, and every changed line left in the source, is printed as wiring for the reviewer: wrapper, unpacking, `require`, exports, forwarding functions, `<script>` and `<link>` tags. It also fails if a moved range leaves a copy behind.
- `scripts/check-free-identifiers.js`: for every JavaScript file under `src/` except `src/renderer/`, every identifier resolves to a declaration in scope, a parameter or a known global. It runs in the suite. The renderer shares one scope across scripts, so there the check runs on the joined renderer source.
- `scripts/check-state-object-roundtrip.js`: the technique 2 proof described above.

- `tests/js/function-length-budget.test.js`: no function in `src/` or `backend/` over 250 own lines. Functions over the limit today are listed by name with their current length, and a listed length only goes down. The list is keyed by function name, not file, so a move does not trip it. The JavaScript side needs a parser as a development-only dependency, which is not packaged with the app. The Python side uses the standard `ast` module through the existing Python test run.
- Start-up smoke: launch the app from the tree, open every tab and the onboarding wizard, and fail on any uncaught renderer error, on a renderer script that fails to parse, and on a missing script tag. It follows the four existing tests that load `index.html` in Electron, and runs the same way they do on a machine without a display.
- **Ceilings are kept per lane.** `tests/js/budgets/` holds one file of file ceilings and function lengths per lane, so no two lanes edit the same budget file. A test file that two lanes must touch is edited in different places by each, and the lead resolves the merge.

## R.2 — `src/renderer/app.js`

### What the file is

One classic script of 434 top-level functions, one class and 265 top-level declarations. All renderer scripts are loaded with `defer` and share one global scope, so a top-level function works the same from any file. The file mixes: helper imports and DOM references (lines 1–342), shared state (344–693), and then every feature of the app, with the Record, History and Summary code interleaved in lines 487–8755 and the later features in separate banner sections.

### How the split works

- New files are **plain scripts, not wrapped.** They hold function declarations, the `AudioVisualizer` class and the state that already sits next to a feature today.
- **All new files load before `app.js`,** in the order of the table below. `app.js` stays last and keeps the helper imports, the DOM references, the shared state at lines 296–693, `registerCleanup`, `runCleanup`, `init`, `loadAudioDevices`, `setupEventListeners`, `setupDevConsole`, the two top-level listeners, the `setupChatWorkspace()` call and the start-up block.
- This order is safe because nothing in a new file runs at load time except literal initialisers. I checked every top-level statement that moves: none reads a name from another file while loading. Functions run only after `app.js` has started the app, when every name exists.
- **Inside each new file, declarations keep the order they have in `app.js` today.** Tests that slice the source between two markers keep working on the joined source in most cases.
- The line ranges in the table are a partition of the base file. The builder generates the files from the base commit with a script, one feature area per commit. A comment that sits directly above a moved declaration moves with it. Seven comments sit just outside a range in the table and belong to the range below them: lines 2884, 4565, 7630, 7775, 13524, 15409 and 19840.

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

1. **Tests first.** A shared test helper returns the source of `app.js` and of the files split from it, joined in `index.html` order. It leaves out the wrapped `*-helpers.js` modules, because one test asserts that the helpers are not defined inline. The 35 test files that read `app.js` use it. No assertion changes.
2. **A script-order test.** It checks that every script in `index.html` exists, that `app.js` is last, and that no top-level name is declared in two renderer scripts. Two functions with the same name in two scripts do not raise an error in the browser. The later one silently wins, so only a test catches it.
3. **The moves, from the most separate to the most entangled:** `audio-visualizer`, `update-ui`, `downloads-indicator`, `cuda-migration`, `gpu-settings`, `storage-settings`, `mic-preflight`, `audio-player`, `audio-import`, the two onboarding files, the two chat files, `transcription-engine-settings`, `summary-model-library`, `ai-addon-settings`, `settings-tab`, `transcript-export`, `history-tags`, `history-speakers`, `history-list`, `history-detail`, `activity-list`, `summary-ui`, `home-prompts`, `navigation`, `recording-recovery`, `recording-controls`, `recording-session`, `ui-common`.
4. After each move: the move check, the start-up smoke and the renderer tests.

A trial run of the split as tabled left 39 tests failing in 9 files, all because a slice or an anchor no longer finds its text. The builder points each at the right file or anchor as part of the move that breaks it: `audio-visualizer.behavioral`, `parakeet-record-state.behavioral`, `summary-model-library-renderer`, `record-banner-helpers`, `chat-navigation`, `summary-setup-prompts`, `speaker-setup-ux.behavioral`, `transcription-engine-renderer.behavioral`, `renderer-helper-characterization`. Others whose markers sit in more than one file and may need the same: `ipc-contract-snapshot`, `downloads-indicator-helpers`, `mic-preflight-helpers`, `onboarding-wizard-helpers`, `perf-gpu-renderer`, `tag-interactions.behavioral`, `ai-addon-ipc`, `cuda-migration-helpers`, `file-export-ipc`, `history-refresh.behavioral`.

### After the moves

These run once the 30 files exist, each as its own commit.

Steps 1 and 3 are part A. Step 2 is part B, and it also takes the helper-module functions in the table under [Sizes and targets](#sizes-and-targets).

1. **State moves to its owner.** The 87 names declared in `app.js` that one file uses move to that file. They are DOM references and literal initialisers, so each is a plain move. A name that two or more files use stays in `app.js`, which is then the place for shared state only.
2. **Long functions split** with technique 3: `setupEventListeners` (546 lines) into one listener set-up function per feature, each in that feature's file; `renderSummaryModelLibrary` (672); `startRecording` (378); `checkGPUStatus` (371); `renderChatStream` (335); `setupAudioImport` (336); `renderActivityList` (306); `setupChatWorkspace` (290); `renderOnboardingTranscriptionStep` (286); `renderUpdateUi` (264). The `AudioVisualizer` class (844 lines) stays whole in its own file.
3. **`onboarding-wizard-helpers.js`** (1,744 lines, one wrapped module of pure helpers) gives its step-view builders to a new `onboarding-wizard-step-helpers.js`. The old global keeps every key by re-exporting them, so no caller changes.

Because no test drives the renderer's own logic through a DOM, each split in step 2 is checked by the start-up smoke from `R.1`, extended to open every tab and the onboarding wizard, and by one manual pass through the app at the gate.

## R.3 — `src/renderer/styles.css`

Later sections override earlier ones, so the file is cut in place and the pieces load in the same order. No rule moves past another rule. The files go in `src/renderer/styles/` and `index.html` links them in this order. `styles.css` is removed.

| File | Source lines | Lines | Main sections |
|---|---|---|---|
| `01-foundation.css` | 1–526 | 526 | Tokens, reset, loading screen, app shell |
| `02-controls.css` | 527–989 | 463 | Cards, set-up section, buttons, legacy tabs |
| `03-recording.css` | 990–1768 | 779 | Recording section, visualiser, Home activity |
| `04-history.css` | 1769–2511 | 743 | Developer console, History layout, audio player |
| `05-transcript.css` | 2512–3381 | 870 | Transcript pane, footer |
| `06-settings.css` | 3382–4368 | 987 | Settings cards |
| `07-settings-controls.css` | 4369–5077 | 709 | Shared switch and the rest of Settings |
| `08-updates.css` | 5078–5773 | 696 | Update indicator, popover and card |
| `09-gpu-modal.css` | 5774–6111 | 338 | GPU call to action, modal, scrollbars |
| `10-visual-foundation.css` | 6112–7201 | 1,090 | The v2.9 visual layer, History search |
| `11-chat.css` | 7202–8599 | 1,398 | Chat workspace |
| `12-tags.css` | 8600–9626 | 1,027 | Recording tags |
| `13-settings-extras.css` | 9627–9833 | 207 | Search hint, GPU links, storage, export dialog |
| `14-downloads.css` | 9834–10103 | 270 | Downloads indicator |
| `15-cuda-migration.css` | 10104–10378 | 275 | CUDA migration card |
| `16-onboarding.css` | 10379–11019 | 641 | Onboarding wizard |

Every cut is on the first line of a comment, outside any rule and outside any open comment. An earlier draft cut one line later, inside the banner comments, which would have made the browser drop the first rule of 13 files while the byte-for-byte check still passed.

Proof: the 16 files joined in order are byte for byte the old file, and each file on its own starts and ends outside any rule and any comment. Both are checked by a test that stays in the suite. The 11 test files that read `styles.css` read the joined text through one helper. The content-security policy already allows local stylesheets.

## R.4 — `src/main/transcription-service.js`

### What the file is

`createTranscriptionService` is one function of 4,997 lines. Every job inside it reaches the same 70 injected dependencies, ten shared maps, sets and state objects, and two mutable variables. `registerIpc` inside it is 1,379 lines and holds eleven handlers. The jobs call each other in both directions, which is why this is not a plain move.

### How the split works

Each job becomes a file under `src/main/transcription/` that exports one `create…(context)` function. The function unpacks the names it needs from `context` at the top and then holds the moved functions with their bodies unchanged. The service calls each one once and passes the same map and set objects, so there is one shared reference and never a copy. Where job A needs a function from job B and B needs one from A, the service passes a one-line forwarding function. The export keys of the service and of the file do not change.

### Stage 1 — jobs with no two-way calls

| New file | Source lines | Lines | Job |
|---|---|---|---|
| `qwen3-asr-temp.js` | 140–264 | 125 | Module-level temp-folder clean-up. A plain move. |
| `spawn-args.js` | 371–402, 414–533 | 152 | Store-mode checks, Python and diarization argument and environment builders |
| `temp-dirs.js` | 535–746 | 212 | Temp roots, sweeps and clean-up |
| `parakeet-probe-cache.js` | 765–905 | 141 | Probe fingerprint and cache |
| `diarization-artifacts.js` | 1345–1686 | 342 | Diarization availability and status, artifact and captions sidecar writes |
| `engine-setup-ipc.js` | 3891–4791 | 901 | Parakeet and Qwen3-ASR set-up, validate, remove and cancel handlers with their helpers |
| `job-ipc.js` | 4793–5267 | 475 | Diarize, finalize, cancel, resume, queue-state and retry handlers |

The last two are the two halves of the body of `registerIpc`. Each half becomes a `register…(ipcMain, context)` function, and `registerIpc` calls them in the same order, so the handlers register in the order they do today. `engine-setup-ipc.js` uses functions from stage 2 files and `diarization-artifacts.js` uses one from the queue; both receive them through the context.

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

### `src/main/parakeet-setup.js` (2,348 → 1,500 or less)

68 top-level functions and two module variables. Target resolution and catalogue verification move to `src/main/parakeet/target.js` and `src/main/parakeet/catalog-verify.js` as plain moves behind the same exports. The two variables move with every function that uses them. Then `getStatus` (313 lines) and `setupParakeet` (357) split with technique 3. The same lane takes `setupQwen3Asr` in `src/main/qwen3-asr-setup.js` and `resolveWindowsFeature` in `src/main-process/gpu-runtime-resolver.js` in part B.

### Tests that pin behaviour

`tests/js/transcription-service-admission.test.js` and the other tests that build the service with fake dependencies pass without edits. `tests/js/parakeet-runtime.test.js` (lines 163–171) asserts strings in the source of `transcription-service.js` and is pointed at the new files. The IPC contract snapshot and the compute-queue membership tests scan every file under `src/main/`, so they follow the moves. One added test compares the export keys of the service object before and after.

## R.5 — `src/main.js` and `src/main/recorder-service.js`

One builder owns both, because the recorder split changes how `main.js` wires the service.

### `src/main/recorder-service.js` (3,026 → 800 or less)

The service function is 2,908 lines with 39 mutable variables that every job reads. This is the file technique 2 exists for.

1. **State object, in place.** The 39 variables become `recorderState`. Four shorthand properties (line 1915 and three at line 2109) are written out in full. Both proofs and the full tests.
2. **Moves,** into `src/main/recorder/`:

| New file | Source lines | Job |
|---|---|---|
| `capture-recovery.js` | 410–947 | Interrupted-capture discovery, the recovery batch and its prompt state |
| `recovered-recordings.js` | 1705–1888 | Persisting a recovered recording and staging its transcription request |
| `stop-cancel.js` | 1102–1516 | Stop, cancel and the two waits |
| `quit-during-recording.js` | 1532–1703 | The quit workflow while a recording runs |
| `recorder-ipc.js` | 1935–2995 | The nine handlers |

3. **`start-recording` handler split** (about 790 lines) with technique 3: validate the request, resolve devices and arguments, spawn the recorder, wire its output, confirm start-up.

The 39 variables stay in one object owned by the service file. Giving each job its own state is not attempted.

Proof: the recorder tests and a real recording on each platform. `tests/js/recorder-event-contract.test.js` (lines 159–161) asserts text in the source of `recorder-service.js` that moves to `recorder-ipc.js`, and is pointed there. Linux is run from this machine. Windows and macOS are manual gates for the owner.

### `src/main.js` (2,638 → 1,500 or less)

1. **Three plain moves first:**

| New file in `src/main/` | Source lines | Job |
|---|---|---|
| `recording-path-guards.js` | 2371–2468 | The three safe-path checks, `validateAiMetadataPaths` and the two error summaries |
| `process-termination.js` | 2470–2523 | `terminateProcessBestEffort` |
| `managed-process-args.js` | 1389–1480 | Speaker-ID path, diarization validation, Python module and summary argument builders |

2. **Lifecycle state object, in place.** The 31 module variables (`mainWindow`, `isQuitting`, the service references, the quit and updater flags) become one `appState` object in `src/main/app-state.js`.
3. **Moves:**

| New file in `src/main/` | Source lines | Job |
|---|---|---|
| `summary-device-memory.js` | 247–310 | `getSummaryDeviceMemory` with its four cache variables. It reads the quit flag, so it moves after the state object. |
| `quit-drain.js` | 499–640 | In-flight AI work checks and the drain before quit |
| `startup-cleanup.js` | 642–757 | The three scheduled clean-ups |
| `updater-wiring.js` | 1223–1334 | Updater service creation |
| `startup-diagnostics.js` | 1502–1930 | Python and FFmpeg checks, deferred start-up tasks |
| `app-window.js` | 1941–2176 | Window, menu and macOS permission check |

`main.js` keeps the imports, the service wiring, `app.whenReady`, the `before-quit` handler and the two small handlers. It also keeps every statement that runs when the file loads, in its current place: the loop that registers the updater handlers (lines 1336–1345) and the packaged-build FFmpeg `PATH` change, the `PYTHONWARNINGS` setting and the three start-up logs (lines 1483–1501). A moved file must not run anything when it is required. The FFmpeg branch runs only in packaged builds, so no test on a development tree would notice it moving. `tests/js/ipc-contract-snapshot.test.js` passes unchanged. `tests/js/perf-cold-start.test.js` slices the start-up section by position and `tests/js/ai-addon-ipc.test.js` (line 377) evaluates a slice of `main.js` that starts at the summary device-memory variables. Both are pointed at the new files.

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

### `src/ai-addon-state.js` (2,264 → 1,500 or less)

More than a quarter of this file is frozen data: the summary runtime artifacts (lines 85–380), the retired models (1031–1161) and the model catalogue (1163–1370), 635 lines together. The data is built with helpers that live in the same file (`deepFreeze`, `buildSummaryArtifact`, `SUMMARY_PROFILES` and others), so a data file cannot simply require `ai-addon-state.js` back.

1. The helpers the data needs move first to a leaf file, `src/ai-addon/catalog/catalog-helpers.js`, which requires nothing from `ai-addon-state.js`.
2. The data moves to `src/ai-addon/catalog/summary-runtime-artifacts.js`, `retired-summary-models.js` and `model-catalog.js`.
3. `ai-addon-state.js` requires all four and re-exports the same keys.

These are plain moves. The checks that pin catalogue hashes and sizes read the new files. `tests/js/renderer-helper-characterization.test.js` is shared with lane B.

### `src/ai-addon/summary-setup.js` (2,137 → 1,200 or less)

`setupSummaryModel` is one function of 1,282 lines. Technique 3, in this order: resolve and check the artifact (lines 792–889), repair or install the runtime (1194–1318), download and verify the model files (1320–1868), validate and record the result (1870–1997). The download step is itself 549 lines and splits again into plan, fetch and verify. The steps go to new files under `src/ai-addon/summary-setup/`, which is what brings the file to its target. `installSummaryRuntime` (247 lines) moves to `src/ai-addon/summary-runtime-install.js` as a plain move.

This file was changed in the local-AI runtime phase, and its error paths decide whether a half-installed model is cleaned up. A test that pins each failure branch comes first.

## R.11 — History, Chat and storage services

### `src/main/history-qa-service.js` (2,528 → 1,200 or less)

1. Plain moves of the module-level helpers, re-exported under the same keys:

| New file in `src/main/history-qa/` | Source lines | Job |
|---|---|---|
| `chat-history.js` | 76–126 | Chat history turns for the prompt |
| `llama-server-binary.js` | 128–396 | Loopback port, spawn, file hash, binary lookup, health probe and abortable waits |

2. Technique 2 on the service function, then `llama-server-lifecycle.js` (eligibility, start, stop, unload, shutdown; lines 543–1184) and `qa-session.js` (`startTwoPhaseQaSession` and `runPythonStdinJson`; lines 1199–1617) move out.
3. Technique 3 on `askHistory` (677 lines): resolve scope and eligibility, retrieve, build the prompt, run the session, record the answer. The steps go to `src/main/history-qa/ask-history-steps.js`.

### `src/main/meeting-manager-client.js` (1,645 → 1,200 or less)

The module-level normalisers (lines 1–472) move to `src/main/meetings/normalize-records.js`, and `registerIpc` (181 lines) to `src/main/meetings/meeting-ipc.js`. Plain moves behind the same exports.

### `src/main/storage-export-service.js` (1,642 → 1,200 or less)

Both functions sit inside the service function, and `exportUserDataZip` reads and writes `activeExport` (line 545). So this is technique 2: the service's mutable variables become `exportState`, then `buildExportPlan` (221 lines) and `exportUserDataZip` (289) move to `src/main/storage/export-plan.js` and `src/main/storage/export-archive.js`. The later storage-location and import phases add code here, so the split gives them a place to land.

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
| `backend/search/history_index.py` (68 top-level definitions) | `backend/search/index_common.py`, `passages.py`, `index_sync.py`, `index_query.py` | First the helpers and constants that more than one of the others needs, into `index_common.py`, which imports nothing from `history_index`. Then snippet and passage building (lines 258–688); fingerprint, scan context, snapshots and sync (801–1986); query and search (2335–2713). `history_index.py` keeps the schema, the connection and the public functions, and imports the rest so every existing import still works. |
| `backend/history_qa/retrieval.py` | `backend/history_qa/query_parsing.py` | `parse_temporal_constraints`, `match_entities` and `normalize_scope` (lines 470–815) |
| `backend/meeting_manager.py` | `backend/meetings/cli.py` | `main()` (275 lines) and its argument handling |

Three rules for these Python moves:

- **No import cycle.** A new module never imports the module it came from. What both need goes to the leaf module first.
- **Patches follow the code.** Tests patch names on `history_index`, among them `_read_utf8_and_hash`, `INDEX_FINGERPRINT_VERSION` and `_get_meeting_manager_cls`. A patch only works on the module where the code looks the name up. When a function moves, the tests that patch a name it reads patch the new module instead. The assertion does not change. The builder lists every such patch before moving.
- **One copy of `meeting_manager`.** The app starts `meeting_manager.py` as the main script with `backend/` on the path. If `cli.py` imported `meeting_manager`, Python would load a second copy of the module, with its own sentinel objects. So `cli.py` imports nothing from it: `meeting_manager.py` calls `cli.main(MeetingManager, …)` and passes the class and the constants in. The command-line arguments and JSON output do not change. `main` is then split by command with technique 3 in part B.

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

**The three recorders.** All three define the same 18 names. The four emitters (`_send_json_message` and the others) are already three-line wrappers over `backend/audio/recorder_stdout.py`, and `tests/python/test_recorder_event_contract.py` (lines 43–55 and 296) requires them to be defined in each recorder's source. They stay. What moves is the command-line code the three `main()` functions repeat (audit findings 15 and 16 of the recording area): the shared arguments and the shared start of `main()` go to a new `backend/audio/recorder_cli.py`, and each `main()` calls it. Each `main()` is then split by step with technique 3 in part B. A function that a test patches on the recorder module, or that reads a patched name, does not move.

`TrackFrameReader` and the track normalising helpers of `streaming_post_processor.py` (lines 141–495) move to `backend/audio/capture_tracks.py` as a plain move, re-imported under the same names.

Proof: `tests/js/recorder-event-contract.test.js`, `tests/python/test_recorder_event_contract.py`, `test_recorder_mute_gate.py`, `test_linux_recorder.py`, `test_streaming_post_processor.py` and `test_recorder_temp_and_scan_recovery.py` pass with their assertions unchanged. A real recording on Windows, then on macOS and Linux, is a manual gate.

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
| Separate modules in the renderer | After `R.2` every file still shares one script scope. Turning each into a closed module means making every cross-file call explicit, with no DOM tests to catch a missed one. Decided with the owner: a later release. |
| One state object per job in `recorder-service.js` and `main.js` | The single `state` object is enough to split the files. Dividing it by job is a design change with no size gain. |
| `index.html` and the two developer scripts | Listed as exceptions under the first table. |

## Two pushes

The phase lands in two parts, each with its own full test run, review and push.

| Part | What it holds | Proof |
|---|---|---|
| A | `R.1`, then every technique 1 and technique 2 commit of `R.2` to `R.7`, `R.10` and `R.11`: file splits and state objects | The move check, the round-trip check, the free-identifier check, the size test and the full suite. The reviewer reads the wiring. |
| B | Every technique 3 commit (the long functions), then `R.8` and `R.9` | A pinning test before each split and the full suite. The reviewer reads every commit line by line. |

Part B starts on the owner's go after part A is pushed. A lane's technique 3 work always comes after its moves, so each function is reshaped in its final file.

## Lanes

No two lanes edit the same source file. Budget files are per lane. At most four builders run at once.

| Lane | Slices | Files |
|---|---|---|
| A | R.1 | Guard rails, before anything else |
| B | R.2, R.3 | `src/renderer/` |
| C | R.4 | `transcription-service.js`, `parakeet-setup.js` |
| D | R.5 | `main.js`, `recorder-service.js` |
| E | R.6, R.7 | Python backend |
| F | R.10 | `ai-addon-state.js`, `src/ai-addon/` |
| G | R.11 | `history-qa-service.js`, `meeting-manager-client.js`, `storage-export-service.js` |
| — | R.8, then R.9 | Audit clean-up and records, at the end of part B |

Lanes B, C, D and E start together after `R.1`. Lanes F and G take the first two free places. The same lanes run again for part B.

## Decisions

Settled with the owner on `2026-12-21`.

| Question | Decision |
|---|---|
| Closed modules in the renderer? | No. The files share one scope in this release, with state owned by the file that uses it. Closed modules are a later item and need DOM tests first. |
| Recorder checks on Windows and macOS | The phase is pushed with those two recorded as open manual gates. Linux is run by the lead before the push. |
| One push or several? | Two, as above. |
| Builders at once | Four. |
| The three long functions on data-loss paths (`finalize_capture`, the `start-recording` handler, `setupSummaryModel`) | Reshaped in part B. Each gets a test that pins every failure branch first, in its own commit. |
| Function length | A test enforces 250 lines, with recorded exceptions that only shrink. |
| A split that turns out unsafe | It is left, the reason is recorded, and the lane carries on. |

For the files added in the second draft (`parakeet-setup.js`, `ai-addon-state.js`, `summary-setup.js`, `meeting-manager-client.js`, `storage-export-service.js` and the `history_index.py` file split) this page gives the jobs and targets. Each builder writes the exact line list as its first step and the lead checks it before any move.

## Part A result

Implemented in slices `R.1` to `R.7`, `R.10` and `R.11`: 92 move commits (51,862 lines), 4 state-object commits, and the test and wiring commits around them.

| File | Before | After part A | Target |
|---|---|---|---|
| `src/renderer/app.js` | 20,425 | 1,221 | 1,450 |
| `src/renderer/styles.css` | 11,019 | 16 files, largest 1,398 | 1,400 each |
| `src/renderer/onboarding-wizard-helpers.js` | 1,744 | 448 | 1,000 |
| `src/main/transcription-service.js` | 5,311 | 361 | 1,000 |
| `src/main/parakeet-setup.js` | 2,348 | 1,096 | 1,500 |
| `src/main/recorder-service.js` | 3,026 | 697 | 800 |
| `src/main.js` | 2,638 | 1,412 | 1,500 |
| `src/ai-addon/manifest-store.js` | 3,800 | 1,377 | 1,500 |
| `src/ai-addon-state.js` | 2,264 | 942 | 1,500 |
| `src/ai-addon/summary-setup.js` | 2,137 | 1,874 | 1,900 |
| `src/main/history-qa-service.js` | 2,528 | 1,149 | 1,500 |
| `src/main/meeting-manager-client.js` | 1,645 | 1,050 | 1,200 |
| `src/main/storage-export-service.js` | 1,642 | 676 | 1,200 |
| `backend/search/history_index.py` | 2,839 | 703 | 1,200 |
| `backend/meeting_manager.py` | 1,773 | 1,498 | 1,500 |
| `backend/history_qa/retrieval.py` | 1,670 | 1,019 | 1,400 |
| `backend/audio/streaming_post_processor.py` | 1,563 | 1,189 | 1,400 |
| `backend/audio/windows_recorder.py` | 1,524 | 1,497, later 1,417 | 1,500 |
| `backend/audio/linux_recorder.py` | 1,567 | 1,492 | 1,500 |
| `backend/audio/macos_recorder.py` | 1,765 | 1,721 | 1,650, missed |

Files still over 1,500 lines under `src/` and `backend/`: `summary-setup.js` (part B), `macos_recorder.py` and `index.html`.

### Left, with the reason

- **The running-state and level methods of `macos_recorder.py`.** A test replaces two of them on the recorder, and the only way to move them is a new base class for the recorder. macOS could not be run where part A was built, and the file would still be over 1,500 lines. It kept a ceiling of 1,721 until the split after part B, see [The macOS recorder](#the-macos-recorder).
- **`UPDATER_IPC_CHANNELS` and `checkMacOSPermissions` stay in `main.js`.** The first is used by the registration loop that stays there. The contract snapshot test read the second there. Part B removed it as unused (audit finding 11 of the main process area).

### Still open

- **Audit finding 15 of the recording area** (unused in-memory helpers and duplicate thresholds in `streaming_post_processor.py`) is not done by `R.7`. It needs code deleted, which a move commit may not do. Done in `R.8`.
- **A forced shutdown does not signal the process group of `llama-server`.** `src/main/history-qa/llama-server-lifecycle.js` imports `signalProcessTree` from a module that does not export it. The bug is older than this phase. The server itself is still killed. It is listed under `KNOWN_LOST` in `scripts/check-free-identifiers.js`, and the entry goes with the fix, slice `3.23`.
- **Crash recovery loses desktop audio.** Two faults meet. When only the app dies, the macOS recorder should stop and save by itself, but it fails on a closed output pipe before it does, so the capture is left for recovery. The recorders also write `includeDesktop` to the capture manifest only when a recording stops. After a crash the key is missing, and `finalize_capture` in `backend/audio/streaming_post_processor.py` reads a missing key as "no desktop track". A recording of microphone and desktop audio is recovered with the microphone only, and the capture is then deleted. Two copies of one interrupted capture that differed only in that key showed it: with the key, the desktop speech was in the recovered file. The offset between the two tracks is also written only at stop, so a fix has to cover both. The old tree and `v0.5.2` have the same code, and so do the Windows and Linux recorders, where it was read and not run. Slice `3.21` fixes it.

### Part A on macOS

Run on Apple Silicon (macOS 26.7.4) at `1213e436`, with a separate user data folder and synthetic speech and tones as the desktop audio. The old tree is `8814691c`.

| Check | Result |
|---|---|
| `npm run test:all` | At `1213e436` it stopped at three failed JS tests (2,211 passed, 11 skipped), so the Python suite was run on its own: 1,199 passed, 11 skipped. The three fail on the old tree too, because they pinned Windows but not the arch. With those tests fixed the whole command passes |
| Move check over the whole range | 92 move commits, 0 failed. Every name resolves except the recorded exceptions, one of them `signalProcessTree` |
| State-object check on the four state-object commits | Pass: 39, 31, 7 and 2 variables |
| Lines in `src/` outside the renderer that name macOS, Metal or MLX | The same in both trees, except for wiring: `app-window.js` now receives `__dirname`, and one function name is passed on to `recorder/` |
| Record, mute, unmute, stop, transcribe from source | Pass, and the old tree gives the same result, there with a different FFmpeg build (8.0.1, where the new tree used the bundled 8.1.2). The CoreAudio tap delivered the desktop audio, both muted sources left silence, and all 20 checked words of the desktop speech reached the transcript |
| Record, History, search, Chat and Settings | No renderer error. A Chat question on Metal got an answer with a citation. Cancel and unload worked |
| Cancel a recording | Nothing left behind |
| Quit while recording | Saved, and transcribed on the next start. The old tree does the same |
| Kill while recording, alone and with its recorder | Recovery was offered and saved a recording of the right length, but without the desktop audio. See [Still open](#still-open) |
| `npm run build:mac:dir` and the packaging verifier, ad-hoc signed | Pass with `plist` 5.0.1. The app and helper plists match the released `v0.5.2` app except for the `asar` hash, which matches the file. The entitlements match, and every JS, CSS and HTML file in `src/` and every Python file in `backend/` is in the package |
| Record, mute, stop, transcribe in the packaged app | Pass, with the bundled helper, Python and FFmpeg |

Not run: a signed and notarized build, macOS permission prompts for the packaged app under its own identity, and the ScreenCaptureKit fallback. Speaker Identification runs by itself after a transcription. It completed in the packaged app, where its result was not assessed. From source it failed on both trees because the Speakrs command-line tool was not available there.

### Review of part A

An independent review compared the old and new trees and found no change in behaviour. It found five gaps in the tests, all closed before the push:

| Gap | Closed by |
|---|---|
| No test ran `src/main.js`, so broken wiring there passed every check | `tests/js/main-startup.test.js`. Nine planted faults each fail it |
| A copy of a state object was not always caught | `tests/js/shared-state-objects.test.js` |
| The test that recorder stderr must not drive events read two files | It reads `recorder-service.js` and all of `src/main/recorder/` |
| The Parakeet isolated-launcher test read three files | It reads `transcription-service.js` and all of `src/main/transcription/` |
| The cold-start test checked a fixed list of new files | It checks every file `main.js` requires, except five services that loaded a heavy module before the split |

### Corrections to the map

- **`parakeet-setup.js`** gave three files. `resolveTarget` and `getStatus` call each other, so both are in `src/main/parakeet/status.js`.
- **`transcription-service.js`:** `qwen3-asr-temp.js` starts at line 138, `parakeet-probe-cache.js` at 762 and the control queue at 402. `spawn-args.js` ends its first range at 400 and `job-ipc.js` ends at 5266. `resolveParakeetBundledSitePackages` (1676–1686) went to the Parakeet job. The device and request files also call each other. The queue moved before the job runners.
- **`history_index.py`:** `search_history_index` stays, because it calls the connection, sync and rebuild code. `passages.py` starts at line 214. Names that tests patch are not imported back, so an old patch fails with an error and does not pass silently.
- **`retrieval.py`:** `query_parsing.py` also takes the word lists and patterns that only the parsing uses.
- **The recorders:** `linux_devices.py` and `macos_pcm.py` hold platform helpers. The Linux file needed one to reach its target.
- **`ai-addon-state.js`:** all runtime artifact tables moved (lines 85–776), not only the first one, because the model catalogue uses them.
- **`history-qa-service.js`:** each of the first two files also takes one constant that only it uses, and `qa-session.js` starts at 1186. `storage-export-service.js` gave its sanitising and naming helpers to the plan and archive files.
- **Renderer:** 83 single-owner names moved, not 87.
- **State object names:** `recorderState`, `appState`, `qaState` and `storageState`. `exportState` was already taken.

## Part B result

Every function over the limit is under it, and no function budget is left. Behaviour is unchanged. The comparisons ran against `4c72466a`, the last commit of part A.

### Functions

Own lines, without nested functions. Where the total is the point, both are given as own/total.

| Function | Before | After | Where the steps are |
|---|---|---|---|
| `setupSummaryModel` | 1,108 | 152 | `src/ai-addon/summary-setup/`, eight files |
| `buildUpdateViewModel` | 519 | 106 | same file |
| `buildBackendGpuGuidance` | 386 | 43 | same file |
| `buildStoreGpuStatusViewModel` | 288 | 31 | same file |
| `finalize_capture` | 384 | 161 | same file |
| `setupQwen3Asr` | 376 | 181 | same file |
| `checkGPUStatus` | 365 | 89 | same file |
| `startRecording` | 363 | 215 | same file |
| `askHistory` | 355 | 112 | `src/main/history-qa/ask-history-queue.js`, `ask-history-steps.js`, `retrieval-context.js` |
| `_sync_connection` | 323 | 62 | same file |
| `renderModelCard` | 299 | 75 | same file |
| `getStatus` (Parakeet) | 290 | 130 | same file |
| mic check `start` | 278 | 201 | same file |
| `renderOnboardingTranscriptionStep` | 275 | 14 | same file |
| `main` (meetings command line) | 275 | 46 | same file |
| `scan_and_sync_recordings` | 274 | 42 | `backend/meetings/scan_sync.py` |
| `resolveWindowsFeature` | 268 | 114 | same file |
| `buildOnboardingTranscriptionStepView` | 265 | 205 | same file |
| `buildSummaryRuntimeEnv` | 264 | 84 | same file |
| `renderUpdateUi` | 264 | 16 | same file |
| `buildOnboardingAddonsStepView`, `renderChatStream` | 251, 251 | 46, 58 | same files |

The functions that were long only in total:

| Function | Before | After |
|---|---|---|
| The `start-recording` handler | 133/787 | 64/134, in `recorder/start-recording.js`, `start-output.js`, `start-exit.js` |
| `renderSummaryModelLibrary` | 92/672 | 88/145 |
| `setupEventListeners` | 145/546 | 44 |
| `checkAiAddonSetupStatus` | 215/385 | 111/122 |
| `runParakeetMeetingJob`, `runQwen3AsrMeetingJob` | 77/371, 99/271 | 26/29, 30/33 |
| `setupParakeet` | 188/357 | 132/171 |
| `retrieve_evidence` | 58/338 | 58/117 |
| `renderActivityList` | 63/306 | 46/49 |
| `setupChatWorkspace` | 52/290 | 11 |
| The engine set-up and validate handlers | 192/249, 164/218 | 12/12 each |
| `setupAudioImport` | 31/336 | 31/286 |

### Files

| File | Before part B | After | Target |
|---|---|---|---|
| `src/renderer/app.js` | 1,221 | 752 | 1,000 |
| `src/ai-addon/summary-setup.js` | 1,874 | 360 | 1,200 |
| `src/main/history-qa-service.js` | 1,149 | 594 | 1,200 |
| `src/main/recorder/recorder-ipc.js` | 1,130 | 317 | — |
| `src/main/parakeet-setup.js` | 1,096 | 1,191 | 1,500 |
| `src/main/qwen3-asr-setup.js` | 1,329 | 1,383 | 1,500 |
| `src/ai-addon/diarization-setup.js` | 1,343 | 808 | — |
| `src/ai-addon/manifest-store.js` | 1,377 | 1,409 | 1,500 |
| `backend/meeting_manager.py` | 1,498 | 1,253 | 1,500 |
| `backend/audio/streaming_post_processor.py` | 1,189 | 1,379 | 1,400 |
| `backend/history_qa/retrieval.py` | 1,019 | 1,111 | 1,400 |
| `backend/search/index_sync.py` | 1,159 | 1,238 | — |
| `backend/audio/macos_recorder.py` | 1,721 | 1,430 | 1,500 |

A file split in place grows a little, because each step has a header and its own parameters. Still over 1,500 lines under `src/` and `backend/`: only `index.html`, which is markup. `macos_recorder.py` left the list after part B, see [The macOS recorder](#the-macos-recorder).

### Left whole, with the reason

- **The three recorder `main` functions.** They are under the limit. They share the cancel flag and module variables on the path that discards or saves a recording, and tests read those blocks by position. The macOS one was looked at again on a Mac and left for the same reasons.
- **The device, memory and 0% progress steps, and the adoption of a shared runtime, in `setupSummaryModel`.** Their order against the first saved state is what the set-up relies on, so they stay in the main function.
- **The microphone check and the Parakeet prompt in `startRecording`.** They return from the middle of the function, before or after the state leaves `idle`, and the attempt object only exists for the second group.
- **`setupAudioImport`** is reshaped only in part. The rest shares variables of its closure.
- **`AudioVisualizer`** is a class, and none of its methods is near the limit.

### One difference in timing

In `askHistory` each step is now awaited, which adds one turn of the promise queue. In a comparison of 30,905 generated cases, 126 differ. In all of them the cancel or unload is called from inside another call of the same question, which the app does not do.

### Audit clean-up (`R.8`)

The result of each of the 21 findings is in the [audit record](V0_5_3_AUDIT.md#refactor-backlog-results). Seventeen are done, some of them only for the parts that were really the same. Four wait, because a measurement showed no gain worth the change.

### Review of part B

An independent review compared the old and new trees and found no change in behaviour. It ran 4,000 generated captures with injected faults through the old and the new `finalize_capture`, with the same results, files and audio. It had these findings:

| Finding | Result |
|---|---|
| The renderer now removes its listener for recovery changes when the page unloads. The old code never did | Kept. It is audit finding 15 of the renderer area, and the one intended difference |
| No test saved a recording whose desktop audio began before the microphone | Closed. A test saves one for macOS and for Linux and checks where the desktop audio lands |
| Twelve cancel checks could be removed without a failing test | Closed. Five of them, in four places, guarded a step that no test cancelled: an engine that is not ready, the CUDA search in a Store build, the start of a validation, and the last check before Chat loads its model. Each place has a test now. The other seven repeat a check beside them that catches the same cancel |
| Two statements in this page were out of date | Corrected |

The new tests pass on the part A tree too, so they pin the old behaviour.

### Faults found and not fixed

All of them are older than this phase and give the same result before and after part B. All of them are fixed in Phase 3 of `v0.5.3` (decided `2026-12-22`), as slices `3.4`, `3.7`, `3.12`, `4.9` and `3.22` to `3.28` in [todo.md](../../todo.md). Those that touch saved work or can block the user:

- **A finished Parakeet transcript can be deleted** when the library saves it but the reply to the main process is lost. A test pins today's result. Slice `3.12`.
- **A stop or quit during the first seconds of a recording start** can leave the start call without an answer. The ready time-out can also end a recorder that is already stopping. Slice `3.22`.
- **A cancelled re-check of a summary model** turns a model that had failed its check back into ready. A cancel during the runtime download can drop the record of a finished model part and keep its file. Slice `3.24`.
- **Chat:** a server that fails to launch can leave the model shown as loading, and a first question that fails leaves an empty "New chat". Slices `3.23` and `3.4`.
- **A recording that recovery finalises directly** is accepted even when its capture was marked as discarded. No screen calls it that way today. Slice `3.7`.

### Part B on Linux

Run on CachyOS with an NVIDIA GPU from the final tree and from `4c72466a`, each with its own user data folder and virtual audio devices.

| Check | Result |
|---|---|
| Record microphone and desktop, mute each, stop, transcribe | Same in both trees. Each mute is visible in the levels per second |
| Cancel, History and search, Settings, two Chat questions, summary | Same in both trees, no renderer error |
| Quit while recording | Saved and transcribed on the next start, in both trees |
| Kill while recording, then recover | Recovered with the microphone only in both trees. This is the fault slice `3.21` fixes |

The test speech plays in a loop, so the two runs recorded different parts of it. In the final run the short recording from the quit check gave "No speech transcribed", because a loud test tone covers the speech. The old transcriber gives the same text for all four files, and with the tone filtered out all of its speech is found.

Windows and macOS follow.

### Part B on Windows

Run on Windows 11 x64 with an NVIDIA RTX 4070 on `2026-12-22`, after 3A was built, from source and in the packaged app. The two were not compared with an older tree step by step, because nothing in them pointed to the refactor.

| Check | Source | Packaged |
|---|---|---|
| Record, mute each source, stop, transcribe, cancel, quit while recording, kill and recover | Passed | Passed |
| First start: set-up opens, nothing is downloaded | Passed | Passed |
| Import, and export as Markdown, text, JSON, SRT, VTT and ZIP | Passed | Not run: the file dialogs cannot be driven |
| Parakeet on the GPU and on the CPU, Qwen3-ASR on the GPU | Passed | Passed |
| Speaker identification | Not available: the program is not built in a source tree | Passed |
| Summary and Chat with cited answers, model released afterwards, one model process at a time | Passed | Passed |
| History, rename, tag, speaker name, search, delete | Passed | Passed |
| Settings, Downloads, storage and GPU state | Passed | Passed |
| Closing the window while recording: a question, then minimised, and the recording goes on | Passed | Not run |

No error reached the console. The recordings are in the [recorder check](../../tests/manual/recording-smoke-checklist.md#v053-recorder-check-slices-32-to-332).

### Part B on macOS

Run on Apple Silicon (macOS 26.7.4) with synthetic speech and quiet tones, each tree with its own user data folder. Part A is `4c72466a`, part B is `2553e5d4`, and the last column is the tree after [the macOS recorder](#the-macos-recorder) was split.

| Check | Part A | Part B | After the split |
|---|---|---|---|
| `npm run test:all` | Pass: 2,214 JS and 1,199 Python tests, 11 skipped in each | Pass: 2,888 and 1,567, 11 skipped in each | Pass: 2,888 and 1,610, 11 skipped in each |
| From source: record, mute and unmute each source, stop, transcribe | Pass | Same | Same |
| Muted parts, read per second from the saved file | Silent, and the other source carries on | Same | Same |
| Tracks line up: a tone heard only by the microphone against one only in the desktop audio | Within 0.1 s | Same | Same |
| Cancel | Nothing left behind | Same | Same |
| Quit while recording | Saved, and transcribed on the next start | Same | Same |
| Kill the app alone, and the app with its recorder, then recover | Microphone only, the fault slice `3.21` fixes | Same | Same |
| History, search, Settings, a Chat question on Metal with a citation, a cancelled question, a summary | Pass, no renderer error | Same | Same |
| `npm run build:mac:dir` and the packaging verifier, ad-hoc signed | Passed in the [part A run](#part-a-on-macos) | Pass | Pass, with the new files in the package |
| Packaged app: record, mute, stop, transcribe | Passed in the part A run | Pass | Same |
| Packaged app: cancel, quit while recording, both kills | Not run | Same as from source | Same |
| The same build signed with the Developer ID and the hardened runtime, not notarized: packaging verifier, strict signature check, and record, mute, stop, transcribe | Not run | Not run | Pass |
| Swift ScreenCaptureKit fallback, forced: record, mute, stop, transcribe | Not run | Not run | Pass, both tracks line up |
| PyObjC ScreenCaptureKit fallback, forced | Does not start | Not run | Does not start, same error. See [below](#an-older-fault-in-the-last-macos-fallback) |

No fault caused by part A or part B was found.

Not run: a notarized build, because the credentials are not on the test machine, and the packaged app's own permission prompts, because they need a person and a reset of the privacy settings.

### The macOS recorder

`macos_recorder.py` was left in part A because it could not be run there. With a Mac at hand it was split after part B, in this order:

1. **Tests first.** `tests/python/test_macos_recorder_lifecycle.py` pins how a recording starts, stops, cancels and fails: the messages to the app, the order in which threads, spools and manifest are closed, and what is left on disk. The recorder, its spools and its manifest are real, and the devices are fakes. The tests pass on the part A tree too, and each of 29 planted faults fails one.
2. **One small step.** The warning in the method that closes the spools went to a method of its own, so every message to the app stays in `macos_recorder.py`.
3. **Two plain moves,** checked by the move check.

| File | Lines | Job |
|---|---|---|
| `backend/audio/macos_recorder.py` | 1,430 | Start, stop and cancel, the two capture threads, their failures, every message to the app, the command line |
| `backend/audio/macos_capture_spools.py` | 237 | The capture spools: open, write desktop audio, close for the mix, release |
| `backend/audio/macos_capture_state.py` | 81 | Running state, wake-up events, live mute, levels |

The two new files are base classes of `MacOSAudioRecorder`. The part A objection to a base class was that a test replaces two of the methods on the recorder. It does so on the object, which still wins over a base class. All attributes are still set in one place, the recorder's `__init__`. The capture threads and `_finalize_from_capture_spools` stayed: they send messages, and tests read them in that file.

An independent review compared the old and new trees and found no change in behaviour. It ran 5,000 generated sessions with injected faults and 300 with real encoding through both, with the same messages, order, files and audio. Its findings were gaps in the new tests, all closed before the push: a desktop track that fails only at stop, a helper that dies just before stop, late failures of either capture thread, the alignment of the tracks, the recorded samples themselves, and that the capture threads wake only after the recorder has stopped.

### An older fault in the last macOS fallback

**The PyObjC ScreenCaptureKit fallback cannot start.** `backend/audio/screencapture_helper.py` reads `content.displays` as a list, but PyObjC gives a method, so the start fails with `'objc.bound_selector' object is not subscriptable`. A recording with desktop audio then reports `DESKTOP_START_FAILED` and saves nothing. It only matters when the bundled Swift helper is missing, because the helper has its own ScreenCaptureKit fallback, which works. `4c72466a` gives the same error, and `v0.5.2` has the same line.

Slice `3.28` removed the fallback on `2026-12-22`, with its tests and the seven PyObjC packages only it needed. `macos_recorder.py` is now 1,344 lines. Checked on Apple Silicon from source, with PyObjC blocked:

- With the helper: desktop only, and microphone plus desktop, both save a recording that holds a test tone played by the Mac.
- Without the helper: the recorder fails with `NO_DESKTOP_AUDIO_BACKEND`, names the missing helper and leaves no file.
