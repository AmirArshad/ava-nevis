# IPC contract

The channel ownership table below is canonical. A channel rename or payload change updates its owning `src/main` service, `src/preload.js`, every renderer call site, and characterization/source-scan tests. Keep `src/main.js` a composition root and preserve the export key sets of `main-process-helpers` and `ai-addon-setup`.

### Renderer conventions

`libraryCopyNoteSeen` (page setting, not exported) hides the note of the Microsoft Store version that an uninstall deletes the library. **Close** sets it, and so does an export from the note once a file was chosen. The note shows only for `storeChannel: 'microsoft-store'`, with at least one recording and never while one runs. An action of `showQuestionDialog` with `onPress` keeps the window open. `getTranscriptActionGate` answers for a summary apart (`summaryAvailable`, `summaryReason`): over a kept transcript a summary waits for a transcription that waits or runs, Copy and Chat do not.

A `.btn` without child elements is an inline block trimmed to its capitals. A rule that sets its vertical padding without a `min-height` must add `(1lh - 1cap) / 2`.

The page that was called History until v0.5.5 is called **Library** wherever a person reads or hears it
(`tests/js/visible-words.test.js`). Code, IPC, DOM ids and these contracts still say History. "AvaNevis History" and the
sentences "Open History to continue with this recording." and "… keep this recording in history." inside saved notes stay
word for word, because the mobile app and older versions match them.

The first page is called **Record**, in the app and in every text (owner, `2026-12-31`). Code and styles say `home`.

Plain HTML/CSS/JS — no React or Vue. The scripts share one global scope: one file per feature area (`history-list.js`, `recording-session.js`, `chat-view.js`, `settings-tab.js` and others), then `app.js`, which loads last and holds the shared state, `init` and the listener set-up. State that one file uses is declared in that file. State that two or more files use is in `app.js`, or in the file of its feature when it was declared there. A file must not read a name of a later script while it loads, and a top-level name may exist only once across the scripts (`tests/js/renderer-script-order.test.js`, `scripts/check-free-identifiers.js`). Put new pure logic in `src/renderer/*-helpers.js` with a matching `tests/js/*-helpers.test.js`. IPC only through `window.electronAPI`.

**Settings shows one area at a time (`v0.5.7`).** Each child of `.settings-content` with the class `settings-area` is one area with one link; `showSettingsArea` (`settings-areas.js`) shows it and hides the others, which stay in the page, so their jobs and listeners go on. The page starts with General and keeps the last area in memory only. General holds Appearance, Notifications and Start-up; the first two are made by `appearance.js` and `work-notices.js`. Live regions of an area that can be hidden stand outside the areas (`languages-announcer`, `cuda-migration-live`).

Every way into Settings from elsewhere goes through `openSettingsAtPlace` (`settings-areas.js`), never through `scrollIntoView` alone: it shows the area, unfolds what is around the target, scrolls and gives the focus with an outline (`is-jump-target`) until the focus leaves. `openSettingsAtSummaryAddon` opens the Summaries & Chat card, `openSettingsAtDiarizationAddon` the Speaker Identification card, `openSettingsAtTranscription` the Transcription area or the line of a model, `openSettingsAtGpu` GPU Acceleration, and `returnToSettingsControl` leads back to a control that was used before. `openSettingsAtAiAddons` is only for the area as a whole, such as the CUDA upgrade. The focus goes to the one button that sets up or repairs, else to the heading, never to Cancel or Remove. On the first opening the cards are drawn late, so a jump does not scroll smoothly and lands again after `initSettingsTab.promise`, unless the user has left Settings or moved the focus; after a scroll of the user only the focus lands. A new way in gets a row in `tests/fixtures/electron/settings-areas.js`.

The links show what an area needs from every job, also of a hidden area: a triangle for a repair or a failed download and the share of the running downloads, both in words for a screen reader. `renderSettingsLinkSigns` runs with the downloads list, the add-on status, the languages page and the update state; the words are in `settings-areas-helpers.js`. In Summaries & Chat the models that need the person and the one that is downloading stand first, in `#summary-model-attention`.

**Windows of the page (`v0.5.6`).** A window locks the page only through `lockBehindWindow` in `window-lock.js`, which returns its unlock. Of windows over one another only the newest can be used and lies on top; whatever the order in which they close, the newest that is left can be used, and the page once none is. Elements marked `data-over-windows` (`#app-toast`, `#downloads-indicator-popover`) are direct children of `body`, lie above every window and are never locked. A window that locks the page has no `aria-modal`, because it would hide messages from some screen readers, and no Tab trap: the page wraps Tab by itself. Over a window, messages stand at the top left, where they cover no button that goes on, and Escape closes an open downloads list first, then the message that has the focus, and otherwise acts on the window. An error stays until it is dismissed. Closing the list or a message puts the focus back into the window, and a press beside a window that closes the list does not close the window. The list offers no "View in Settings" there. A question that comes by itself asks `isPageLocked()` first and waits; the unlock calls `askWaitingRecoveryQuestion`. Transcript export, data export, summary language and the two questions of the summary model library lock nothing yet and keep their own Tab traps.

Styles are `src/renderer/styles/01-…` to `23-…`, linked in the order of their numbers because later rules override earlier ones. Colours are written only as tokens in `01-foundation.css` (the dark look), `22-light-look.css` and `23-more-contrast.css` (`tests/js/fixed-colors.test.js`). The light look follows `prefers-color-scheme`.

**More contrast (`v0.5.7`).** When the system asks for it (`prefers-contrast: more`), `23-more-contrast.css` gives the tokens of both looks stronger values. There is no switch in the app. A rule that reads one of its own tokens (`--line-strength`, `--faded-strength`, `--bar-empty`, `--discard-ink`) has its usual value as the fallback. `appearance.js` makes the recording traces read their colours again when the setting changes. Windows contrast themes (`forced-colors`) are something else: the system takes away grounds, gradients and shadows. A state or a bar that shows only through one of those needs its rule in `24-contrast-themes.css` (the steps of the set-up: `16-onboarding.css`) and its selector in `CHOSEN` of `tests/fixtures/electron/more-contrast.js`, which also takes pictures with `--forced --every --pictures=<dir>`.

**Times in a summary (`v0.5.7`).** A time in a summary is a button when a line of the present transcript starts there and the time stands alone in brackets or after the last label in brackets (`splitAtLineTimes` in `history-search-helpers.js`); in running text it can be a time of day. It plays through `seekMeetingAudio` and the play button of the player; tab, scroll place and focus stay. Without `audioPath` it is plain text. Copied, saved and exported text is unchanged.

**A failure on the page (`v0.5.5`)** is a plain sentence with the next step, and the raw text behind "Details" with "Copy". `describeError` in `src/renderer/error-message-helpers.js` turns a code or a known text into the sentence and cleans the raw text: no Electron prefix, and a home folder is written as `~`, whatever the name in it is made of. A home folder that stands alone, without quotes, and whose name goes on in small letters after a space cannot be told from the sentence around it: the first word goes. The Recorder & Transcriber Log and the Download Log keep the technical text, and `addLog` and `appendAiAddonLog` clean every line in the same way (`toLogText`). Each feature keeps its own table and passes it in (`transcription-error-helpers.js`, `delete-failure-helpers.js` for delete and rename, `audio-player-helpers.js`, the save refusals in `transcript-export.js`); a second helper of this kind is not written. `createErrorDetails` in `error-details.js` draws Details and Copy. An error shown by `showAppToast(message, 'error', undefined, { details })` (`app-toast.js`) stays until the person dismisses it or another error takes its place, is announced once, and a lesser message appears under it. A lesser message with `details`, as an error that was missed while another one is open, shows them too and stays until it is dismissed. No failure of transcription, rename, delete, copy or export uses `alert`, the summary's Save and Copy included. Internal recording IDs are not shown. A failure reported outside the open recording (the Record page, or an export window that was closed meanwhile) names the recording: `reportFailedTranscription(…, { named: true })`, and `reportUnavailableTranscription` when the check of the engines ends a "Retry transcription" before main is asked. A failed delete says that the recording is gone only after the list was read again and no longer has it, and then closes it if it was open; otherwise it says nothing about History, because the backend can be stopped after it saved the list. In History, what a recording waits for and the reason of a failed "Retry transcription" stand above the transcript that was kept, and in its place when there is none.

**A failed set-up, check, repair or removal (`v0.5.5`)** follows the same rule. `describeEngineError` in `transcription-error-helpers.js` holds the sentences for Parakeet and Qwen3-ASR, `describeAddonError` in `ai-addon-error-helpers.js` those for Speaker Identification and Summaries & Chat; both read the codes and texts of main and change none of them, and a text stored by `v0.5.4` is read the same way. An empty `action` is a status, whose sentence stands alone. A cancelled job (`isCancelled`) shows nothing, and an event with the phase `cancelled` is no error, although its `status` can be the `error` of an earlier try. A Mac gets no sentence about NVIDIA or CUDA, and a failed removal advises to try the removal again. The variables of the page and the props of a view hold `{ message, details }` or `errorText` with `errorDetails`; the state of the downloads list keeps the text and `code` of main and gets its sentence in `buildDownloadsIndicatorView`. `setErrorDetailsAfter(el, details)` puts Details under the sentence, and an open one stays open while the page redraws. A model that is not installed says that it "was not set up", on its card and not in a toast as well; a failed check, removal or change says it in a toast with Details, and the card goes back to its state. When the add-ons cannot be read at all, a sentence with Details stands above **Retry**. An error stored in a recording by a failed Speaker Identification gets one fixed sentence, with the stored text in Details. A step of the CUDA upgrade that failed gets the sentence of its part (`describeStepFailure` in `cuda-migration-helpers.js`), on the card and in Downloads; the runner keeps the text and code. Chat describes why its model cannot be used with the same helpers. An update error with the code `UPDATE_ERROR` holds technical text, so the page shows the sentence of the step that failed and puts that text in Details. A failed install leaves the status `ready-to-install`, with the reason in `error`, and the page shows it beside the button. A banner on the Record page has no Details: its button opens the card that has them. The step "CUDA 13" appears only in the Store version (`isStoreVersion` in `app-repair-helpers.js`), because the direct version downloads its own.

**The first set-up (`v0.5.6`)** has five steps: `languages`, `downloads`, `settings` ("What to record"), `addons`, `finish`. `onboarding-wizard.js` opens, closes and moves, `onboarding-wizard-view.js` draws, `onboarding-languages-step.js` and `onboarding-downloads-step.js` hold the first two steps, and what they list, count and offer is pure in `onboarding-downloads-helpers.js`.

- *Stored.* The languages, the usual one and what follows for the models are written once, when the first step is left forward; the later steps read settings only. `onboardingOpenStep` holds the open step. "Set up later", Escape and a click outside write `onboardingCompleted` and keep the step, so the window never comes by itself again and Record offers "Resume setup" while a chosen language misses its model; Finish clears it. A step without `onboardingCompleted` (the app was closed) opens the set-up there. `cuda` and `transcription` of `v0.5.5` open the downloads. `onboardingDownloadStarted` is true only while something that was asked for is missing: after a restart it says "paused", and nothing starts by itself. "Run setup again" never writes the step, and left without Finish it keeps the line of a set-up that was put off. The export leaves both keys out. A stopped download goes on where it was (`v0.5.7`): beside "Resume" stand the line of `describePause` and the saved amount, and "Pause" keeps the part.
- *Steps (`v0.5.7`).* The titles are "Welcome to AvaNevis" ("Run setup again" on a rerun, without the example), "Download
  transcription models", "What to record", "Optional add-ons" and "What would you like to do?". The example on the
  first step is hidden from screen readers. The sentence under the languages is `describeStart` for what "Continue" would
  store.
- *Nothing moves while it downloads (`v0.5.7`).* A running download is one still line, "You can continue setup while
  this downloads in the background.", one for both add-ons. No step has a bar. Running, paused, failed and short of space each have a
  line in `.setup-notes`, which stays in sight above the buttons with the total and the free space. A screen reader hears start, end and failure.
- *Names (`v0.5.7`).* Sentences name the languages or "speech models" (`describeSetupFailure`); the model stands small
  below the languages, in "Download details" and in "Your setup". "Download details" also holds source, version, licence
  and the choice of processor or card, and reads "Error and download details" after a failure.
- *Space (`v0.5.7`).* `refreshSetupSpace` reads the free space when a step opens, before a download and after each one.
  Too little space is said at once, and the button is "Check again", which only checks (`pressSetupDownload`). An unknown
  space says nothing and stops nothing.
- *Sources (`v0.5.7`).* Radios write `defaultCaptureMode`. "Desktop audio only" ends a microphone test and hides the
  microphone part.
- *Downloads.* The page shows models, sizes and sources, so no question follows the press. `modelSetupRunner` runs them; the list is what the chosen languages need, the ticked others and every queued set-up, also of a language that was removed meanwhile. A shared file (`vad`, `runtime`, `language`) counts once in the total and in the free-space check, which main answers through `get-free-disk-space` (`getFreeDiskSpace`, `availableBytes`, -1 when unknown). A person can go on while it downloads; Add-ons have their own queue in main and may download at the same time; the tests of the models still run one at a time.
- *The last step (`v0.5.7`).* `startFromOnboarding` finishes the set-up and opens Record with the focus on its heading,
  never on "Start recording". "Import a recording or video" then calls `triggerAudioImportFromUi`. What failed, waits or
  lacks space stands there with "Try again", "Resume" or "Check again". "Set up later" is not shown on this step.
- *The NVIDIA card* is chosen at Parakeet v3 only, where it can run; the shown choice is the one that is stored and used.

**A missing speech download on Record (`v0.5.7`).** The banner and the window before a start say "Set up English · 632 MB",
"Set up transcription · 632 MB" with Auto-detect, and "Repair …" for damaged files, with the real language and size.
`offerSpeechSetup` (`language-model-setup.js`) opens a small window with size, source and free space; the model, its
version and licence stand under "Download details". Nothing is fetched without a yes, and a stopped download goes on
without a second question. It runs `modelSetupRunner`, the job of every other set-up, so progress, "Pause", a failure
and a start of recording behave as elsewhere; there is no second downloader. The size of a repair comes from
`repairFacts` where main sends it. Too little free space leaves the window without "Download". A model that cannot run
on this computer leads to Settings instead. Transcribe and Retry of a saved recording open the same window for a missing
or damaged model (`offersRetryModel`), from the open recording and from its row; they start nothing by themselves, and
"View progress" opens the list of downloads. The import window offers it for every engine in the same way, in
place of the import, which waits until the model is ready.

**The engine in use on the last step (`v0.5.5`).** While Qwen3-ASR is the active engine and its chosen model cannot run, the transcription row names that model and its state, whichever card was opened and whatever else is ready. While a Qwen3-ASR model is being set up, no button is offered, because that model becomes the engine in use when it is done. **Use Parakeet v3** stores Parakeet as the active engine only when Parakeet is ready; otherwise the button reads **Set up Parakeet v3**, opens its card and stores and downloads nothing. Opening an engine card never changes the active engine, and the row never describes an engine only because its card was opened: it names the active engine, and no engine while nothing was set up.

**Sizes on the page (`v0.5.5`).** `formatBytes` in `src/renderer/formatters.js` is the one way to write the size of a file, a download or free space: thousands, KB whole, MB with one decimal place, GB with two. Free space that is needed or must be freed goes through `formatBytesRoundedUp`, also in the texts that main writes about a full disk ("Free 670.1 MB and retry"); a text that `v0.5.4` stored keeps its own number. `availableGB` from main rounds down. Memory stays in 1,024 (`formatMemoryBytes`).

**What a screen reader hears in Chat (`v0.5.5`).** `#chat-messages` is drawn anew each time, so it is `aria-live="off"` and nothing inside it is a live region. `sayInChat` in `chat-view.js` puts a text into `#chat-answer-live`, the only live region for answers, and takes it out after 5 seconds, at the next question and when another chat opens. `announceChatAnswer` uses it once, when `ask-history` has answered and its chat is still the open one and is shown: the drawn text without Markdown signs and its remarks, or the title and detail of a notice. The pieces of an answer, a redraw and an opened chat are never read out. A failure and a stop are said by `showAppToast`, which has its own live regions.

**Deleted recordings in a chat (`v0.5.5`).** A chosen recording counts as deleted when the last `list-meetings` succeeded and does not hold it; before that, after a failed read, and until the first `get-library-attention` has answered or failed, the label only counts the choice. The page never changes the stored choice by itself, and only **Search all recordings** and **All recordings** widen it: **Reset filters** clears dates and tags and keeps a choice, also an empty one. A damaged `meetings.json` is answered with the recordings that can still be read. While `damagedList.current` of the last `get-library-attention` says so, a chosen recording that is not in the list reads "not available right now", in the label and in its row, and has no **Remove**. When a later answer says that the list is in order, one that is still missing counts as deleted again. The page asks after each scan, so damage that comes in between is known from the next scan on.

**A recording in History (`v0.5.5`).** The header that a transcript file starts with is not drawn: `splitTranscriptHeader` in `transcript-header-helpers.js` takes it off for display only when the whole block stands at the very top with each line once and in the order the app writes it; anything else is drawn as text, so a spoken line is never hidden. The file itself, Copy and export are unchanged. The whole note about a recording that the app ended by itself (`readEndedRecordingNote`, in step with `_RECOVERED_NOTE` in `scan_import.py`) is no transcript for the page: its place gives the reason, then what is said about any missing transcript, and Copy, export, Summary and Chat wait for a real one. With anything written to it the text counts as a transcript, as in Python. A recording that the resume at start-up takes reads "Waiting to transcribe." there, as "Waiting" in its row, once the engines are read. The facts under the title come from the stored recording (`recording-facts-helpers.js`). Two buttons stand beside the tag, one for each model that worked on the recording: "Transcript …" and, when there is a summary, "Summary …". Each opens its own facts in a panel over the page (`createAnchoredPanel` in `anchored-panel.js`), which closes by its button, Escape, a press or a focus outside it, a scroll of its button, a window that gets too narrow to show its button, and a change of page. What opens beside its button (these panels, the tag menus, the menus of a recording and of its row, the scope window of Chat) is a `popover` that `placeAtAnchor` puts in the window: above the top bar, never cut off, scrolling inside itself, and over its button where a window is too low for 160 px on either side. What has the focus in it is scrolled into sight, and a panel that has more than it shows is a stop of the Tab key itself, so that the arrow keys scroll it. The first opens four facts (engine, model, revision, processor used), and "More details" in that panel shows what else the record holds about the run: the language and the processor that were asked for, the detected language, the model precision, the engine build and, for Qwen3-ASR, the custom vocabulary that was typed (`contextTerms`, shown as text only). Each of those rows is there only when its fact is stored, and without any the disclosure is not drawn. A fact of `transcriptionRequest` counts only when its `attemptId` is that of `transcriptionResult`, because the request is of the latest attempt, which can be a later one that failed. `languageSource` is not shown: it cannot say who chose a language. Hashes and attempt identifiers are never shown, and showing a new fact never means storing one. The second shows what `ai.summary` holds: model, tag, format, profile, language and time (`buildSummaryFacts`). One of the four, and a model, language or time of a summary, that was not stored reads "Not recorded", and a length that is not known (zero or missing) is left out of the list and of the row until the player knows the audio's own length. **The head of a summary** (title, and the lines about tag, format, profile, model and time) is not drawn either: `stripSummaryHeader` in `summary-header-helpers.js` leaves it out for display only when all of it stands there word for word as `render_summary_markdown` writes it for the stored facts, in one of its languages. Any other text, such as an edited head or a foreign file, is drawn whole. Copy, Save and the file keep all of it. New words in `language_label_data.py` need the same words there; a test compares them. Speaker colours go by the stable speaker key in order of first timed speech (`speaker-color-helpers.js`), so a new name never moves a colour; a typed name of an old transcript gets none.

**A length for the ear (`v0.5.5`).** A screen reader reads "24:16" without units or as a time of day. Where such a length stands in a text, `createSeenAndHeard` in `recording-rows.js` hides it from a screen reader and puts the words of `formatSpokenLength` beside it, out of sight.

**One line for each recording (`v0.5.5`).** The Record page and History draw the same row, `fillRecordingRow` in `recording-rows.js`, from the same facts: `buildActivityRows` for the Record page and `buildRecordingRow` for History, both with the job in the queue. At rest a row shows title, tag dot, day and length, or its state in place of the length. Pointed at or with the focus inside, it shows the time and its buttons in the same place. The buttons are always there for the Tab key and a screen reader; they are only not painted, and a pointer cannot press them while they are not seen. Where a finger can be used, "⋯" opens the same actions. What a retry uses stands in a hint before it is pressed, under Retry in that menu, and as the description of the row and its button. Every place with a Retry takes that text from `describeRetryUse` (`transcription-retry-helpers.js`): what changed and what is left out, else the engine and its model. It is empty only while the engine chosen in Settings is still checked, or while only main knows the engine. A running or waiting row offers only Cancel, in that menu too; while the cancel runs, the menu itself has the focus, so that Escape closes it. The label of a row says its length in words. A step of the queue draws only the rows of its jobs (`refreshMeetingRows`), and a step that only changes state, percentage or pace writes into the row that stands there (`stepRecordingRow`), so a press on it is not lost. The "⋯" menu closes when its row moves or is drawn again, so it never hangs at another recording. Rename opens the title before the text is read, and leaves a title that is being typed. The list of the Record page always stands on the left; `.is-empty` marks a library without recordings. A cancelled transcription is stored as `failed` with "Cancelled by user"; the row reads that text and says "Canceled", also without a job in the queue.

**One view of the open recording, in two places (`v0.5.5`).** The Record page lists running work and the ten latest recordings (`buildActivityRows` in `transcription-activity-helpers.js`, drawn by `activity-list.js`), and a row opens its recording beside the list. What it opens is the view of History itself, `#meeting-details`: there is one, and `placeRecordingView` in `recording-view.js` moves it to the page that is shown with `moveBefore`, which keeps the focus, a half typed name and whatever is open. Nothing is read or drawn again by a move. The audio element is not part of it, so sound goes on. Rules for code that touches it:

- Ask `isRecordingViewShown()` whether the person sees it, never `#history-tab`; `recordingView.place` says where it stands. Recently Deleted stands in front of it only in History, and a move behind it pauses the sound.
- `setRecordingViewOpen`, `closeRecording` and `forgetOpenRecording` are the only ways to show it and take it away. Only one thing opens a recording that the person did not open: the first transcript of a recording made or a file imported since the app started, also of a recording that main ended and saved by itself (`showFreshRecording`), on the Record page, when nothing is open there. Never during a capture, on another page, in a narrow window, where it would cover the list, or in front of a tag menu; the text is read first and all of it is asked again, and the focus stays. Of several files the first one ready opens, however fast each is read; the next one gets its turn only when that one is gone or cannot be read (`showFreshRecordings`). A recording that is transcribed again never opens. Any other finished transcript or summary appears only in the recording that is open.
- One dress. A style names `.home-recording` or `.history-content` only to hide what belongs to one place: "Open in History" on the Record page. Both are the size container `history-detail`. From 840 px of its box the Record page shows list and recording side by side, below that the recording takes the place of the list, with "‹ Recordings" ("Back to recordings" for screen readers), and the speakers button and "Open in History" are items of the "⋯" menu; the speakers button is one too where its pane has less than 520 px. Escape closes what is open inside first, then an error message, then the recording.
- The items of the "⋯" menu (`recording-menu.js`) are the buttons that do the work, with their IDs, so no state is kept twice; one that is disabled or hidden is not shown. Only the two items of a narrow pane (`.recording-menu-narrow`) stand for a button elsewhere: the style shows them where it hides that button. An open menu follows the buttons that its items stand for (`followRecordingButtons`), so the speakers appear in it when the text has been read. The one for the speakers moves the focus into the panel, which stands before the "⋯" button in the page.
- `paintTranscriptPlace` (words in `getTranscriptPlaceView`, `summary-ui-helpers.js`) says in the place of a missing transcript, or above a kept one, what is going on, with one button. A transcription that failed or did not finish over a kept transcript has a box above the text (`#transcript-retry.is-kept`), on both pages: a heading, the reason, what a Retry uses, "Details" and "Retry". It says that a text is on its way only while the queue or the view itself runs the job (`isTranscriptionRunning`); a recording that is only `pending` keeps its button. A step of progress changes a row of the list and nothing in the view.
- While a recording runs nothing is read for the view without a click: a transcript that is finished then waits behind "Show transcript" (`heldTranscriptId`), and Summary, Copy and Chat say so (gate `held`).
- Focus that has to move never goes to a button that stops a capture or cancels a job. After a delete from the open recording it goes to the row that took its place, on the Record page as in History.

**One audio element** plays recordings and the voice samples of the speakers panel. `window.__getRecordingPlayback()` (`audio-player.js`) answers `{ playing, seconds }` for the recording: while a sample plays it says `playing: false` and `seconds` is the place where the recording waits. A sample plays at 1× and, however it ends (also at the end of the file), gives back the chosen speed and the recording's place, paused; the slider ends a sample and moves the recording. A sample played before the audio has loaded keeps the place that a citation or a time asked for (`pendingAudioSeekCleanup`) and asks for it again when it ends. The speed holds for the session and is not stored. Audio that does not open or breaks off shows a line and "Try again", which loads the file again at the same place. `transcript-follow.js` marks and follows what is played through `window.__transcriptFollow`; it never scrolls while text is selected, a name is edited or keyboard focus would leave the view, and it stops when the person scrolls, until "Follow playback" or the next Play. "Follow playback" also shows when one of those holds kept the box still and the spoken segment is out of sight; after the click that same selection no longer holds the page, and the text stays selected. A time belongs to the last segment that has started, also in the pause after it: the spoken mark (`transcript-follow-helpers.js`) and the jump of a citation or a search hit (`findClosestTranscriptSegmentIndex` in `history-search-helpers.js`) share this rule. They differ only for segments that start in the same second: the jump of a citation takes the first, that of a search hit the first with the words that were found, and the spoken mark the last. Where the page scrolls instead of the transcript box (a window of 900 px or less), nothing moves the page by itself: "Follow playback" shows while the spoken segment is out of sight, and a click brings it into view once. Only segments near the visible area are laid out (`content-visibility` in `styles/05-transcript.css`), so heights out of sight are estimates and a far jump goes through `jumpInTranscript`. The steps are `previous-segment` and `next-segment` in `keyboard-shortcut-helpers.js` (Alt+Up, Alt+Down).

Non-obvious: the saved `.md` transcript is the source of truth (the viewer renders it with timestamp chips); recording rename updates metadata **by meeting ID and deliberately does not rename files on disk**; keep the DPR-aware canvas/scrubber patterns when touching the visualizer or playback UI. The live waveform draws at most every 31 ms: 30 pictures a second at 60 and 120 Hz, 28.8 at 144 Hz (`v0.5.6`); the red dot has no animation, because one animated element makes the window draw at the full rate.

User-facing copy in the renderer, main-process alerts/toasts, and docs uses `recording`, `audio`, and `Summaries & Chat` in plain, non-hyperbolic operator language, whereas IPC channels, preload keys, DOM IDs, and schema fields intentionally retain their existing `meeting*` identifiers until a dedicated refactor.

## Cross-cutting change checklists

Each of these fans out further than it looks.

- **Recorder process output** → Windows/macOS/Linux recorders, `src/main/recorder/start-output.js` and `stop-cancel.js`, `src/main-process/recorder-output-helpers.js` (+ facade), `tests/js/recorder-event-contract.test.js`, and any renderer UI state keyed on that progress.
- **Saved meeting filenames or locations** → `recorder_temp_paths.py`, Windows/macOS/Linux recorders, compressor input-format handling, `backend/meeting_manager.py`, `backend/meetings/scan_import.py`, delete logic, renderer playback assumptions, `tests/python/test_recorder_temp_and_scan_recovery.py`.
- **Model download behavior** → `src/main/parakeet-setup.js` and `src/main/parakeet/`, `src/main/qwen3-asr-setup.js`, `src/main/transcription/engine-setup-ipc.js`, `build/shared/transcription-engine-catalog.js`, the renderer setup flow, and build logic if bundled/offline semantics change.
- **AI catalog or runtime pins** → `build/shared/` (`model-catalog.js`, `summary-runtime-artifacts.js`) (re-exported by `src/ai-addon-state.js`), `src/ai-addon-setup.js` if cache/setup semantics move, `docs/development/LOCAL_AI_MODEL_CATALOG.md`, `todo.md` if product defaults change, `tests/js/ai-addon-*.test.js`. Adding or renaming an engine also updates Settings About credits (`src/renderer/index.html`), `THIRD_PARTY_NOTICES.md`, and `tests/js/legal-notices.test.js`.

## The helper of the new window

`src/helper/start.js` runs `src/main.js` under plain Node for the window of `v0.6.0`. Nothing in `src/main` knows about it: the parts of Electron come from `getDesktop()` in `src/main/desktop.js`, and the helper gives its own (`src/helper/desktop.js`) before it loads `main.js`. Every channel in "IPC channel ownership" answers the same under both; `tests/conversations/` is the proof. The other end of the line is Rust in `native/app/crates`: the messages and the trait `Backend` in `core`, the process in `app` (`helper.rs`), and what the helper tells and asks in `window` (`host.rs`), which knows only the trait. `cargo test` plays the same conversations through it.

- **The line:** one JSON object a line on standard input and output, at most 64 MiB each (`src/helper/messages.js`). Standard output carries nothing else; every log goes to standard error. There is no network port. A line that is no message ends the line.
- **Window to helper:** first `{start: {protocol: 1, userData, dataFolder, resources, isPackaged, version, languages}}`, then `{id, call, args}`, `{window: "ready"|"close"|"quit"|"reopen"|"state"|"notification", details}` and `{answer, value|error}` for a question.
- **`userData` and `dataFolder` are two folders on Windows** without `--user-data-dir`, and one everywhere else ([meeting-persistence.md](meeting-persistence.md#where-the-library-is)). `profile.rs` names them as `v0.5` has them. The helper answers `userData` until `main.js` sets the path `cache`, and `dataFolder` from then on, as Electron does.
- **Helper to window:** `{id, value|error: {message, code}}`, `{event, payload}`, `{tell, details}` with `started`, `alive`, `already-open`, `refused`, `ended`, `window`, `notify`, `notify-close`, `message` or `keep-awake`, and `{ask, what, details}` with `message-box`, `open-dialog`, `save-dialog`, `open-url`, `open-path` or `gpu-info`.
- **Requests run side by side,** so a cancel gets through while a long job runs. The window may ask after `started`.
- **Missing, null, empty and refused stay different:** no `value` field is "missing". A number that JSON cannot carry (`NaN`, `Infinity`) is refused where it is sent. Half of a letter, from a text that JavaScript cut inside an emoji, is sent as `U+FFFD`: outside of JavaScript it is no text.
- **Paths and values are checked on the side that receives them,** as with the page.
- **The window is gone** (its end of the line closes): the same way as Quit. A running recording is stopped and saved, and an open question gets its safe second button. It is never a discard.
- **The start:** the window opens after `started`. `already-open`, `refused` (with its `message`) and a helper that ends before `started` each open only a small window that says so. A debug build runs `AVANEVIS_NODE` or `node` with this repository; a packaged one takes what lies beside the program (`native/app/crates/app/src/files.rs`) and tries nothing else.
- **The helper is gone** (it died, or sent what is no message): every waiting request gets an error with the code `HELPER_GONE`. Once the process has ended, and only then is the library free, the window says it with "Start again". The new helper gets `start`, `ready` and `state` like the first; a dialog of the old one answers nothing any more. Close and Quit then end the app at once.
- **A helper that hangs:** it answers `close` and `quit` at once with `alive`, whatever it then does about them. When nothing at all is heard for 10 seconds after one of them, the window offers to end it by force (`Backend::end`) and then closes; anything that is heard takes the offer back. A start without a word is ended after 60 seconds and told. Nobody looks for a helper that hangs while nobody wants to leave. The window never ends a helper by itself for a broken line: it may still save a recording. What was sent before the window goes is still written, in its order, so that a Quit never overtakes a Stop.
- **A question always gets one answer:** the button or the chosen path, `cancelId` for a dialog closed without a button, the same as for a window that is gone when the window goes, and an error for a question that the window does not know. The window opens only `https:`, `mailto:` and `x-apple.systempreferences:`, and it cannot say whether the system had a program for it. Its file dialogs cannot limit the types of files. `isMinimized` is always false: a minimized window says that it is not visible.
- **The library lock** is taken by the helper, because a helper that outlives its window still guards a recording. The window does not take it while there is a helper.
- **Known gaps until phase 4:** no tray, no notifications (the window answers `notify` with `failed`), `gpu-info` is answered with an error, hiding the window minimizes it except on the Mac, a packaged helper only says that there is a new version, and on Windows the window has to keep the computer awake (`keep-awake`).

## IPC channel ownership

Not inferable from the tree, and the highest-risk surface in the repo. Renaming or re-shaping a channel means updating the owning service, `src/preload.js`, **and every** renderer call site.

Each service file wires its service and returns the public functions. The larger ones keep their jobs, and some of their handlers, in a folder next to them: `recorder/`, `transcription/` and `parakeet/`, `history-qa/`, `meetings/`, `storage/`. A file there that needs the service's state exports one `create…(context)` or `register…(ipcMain, context)` function; the others export plain helpers. Mutable state is one object, owned by the service and passed on (`recorderState`, `qaState`, `storageState`; `appState` in `app-state.js` for `src/main.js`). Read it at call time and never unpack a value from it when a context is built.

| Service in `src/main/` | Channels |
|---|---|
| `recorder-service.js` | `run-recording-preflight`, `start-recording`, `stop-recording`, `cancel-recording`, `set-recording-source-mute`, `set-recording-transcription-selection`, `set-recording-tag`, `get-recording-state`, `get-recording-time-left`, `get-recording-recovery-state`, `recover-recording`, `defer-recording-recovery`, plus `recording-progress`, `recording-init-progress`, `recording-warning`, `recording-failed`, `recording-mute-state-changed`, `recording-recovery-state-changed`, `recording-saved-during-quit`, `audio-levels` events |
| `transcription-service.js` | `get-transcription-engine-status`, `setup-transcription-engine`, `cancel-transcription-engine-setup`, `validate-transcription-engine`, `remove-transcription-engine`, `diarize-transcript`, `retry-transcription`, `finalize-recording-transcription`, `cancel-pending-transcription`, `resume-pending-transcriptions`, `get-transcription-queue-state`, plus `transcription-engine-setup-progress`, `transcription-progress`, `transcription-queue-progress`, `transcription-queue-state`, `diarization-progress` events |
| `audio-import-service.js` | `select-import-audio`, `start-import-audio`, `cancel-import-audio`, `import-audio-progress` (event) |
| `summary-service.js` | `generate-summary`, `cancel-summary-generation`, plus `summary-progress` (event; a `phase: "error"` event can carry `errorCode` and whitelisted `errorDetails`, see [local-ai.md](local-ai.md#runtime-repair-gate-and-summary-failure-codes)) |
| `history-search-service.js` | `search-history` |
| `history-qa-service.js` | `get-history-qa-eligibility`, `get-history-qa-model-state`, `unload-history-qa-model`, `ask-history`, `cancel-history-qa`, `list-chat-threads`, `get-chat-thread`, `create-chat-thread`, `rename-chat-thread`, `delete-chat-thread`, `update-chat-thread-scope`, `update-chat-thread-model`, plus `history-qa-model-state` / `history-qa-progress` events |
| `meeting-manager-client.js` | `list-meetings`, `get-meeting`, `get-meeting-meta`, `delete-meeting`, `scan-recordings`, `update-meeting`, `get-library-attention`, `list-recently-deleted`, `restore-recently-deleted`, `delete-recently-deleted`, `delete-all-recently-deleted`, plus `meetings-changed` event |
| `device-ipc.js` | `get-audio-devices`, `warm-up-audio-system`, `get-free-disk-space`, `write-settings-now` |
| `file-export-ipc.js` | `save-transcript-as`, `open-legal-notices` |
| `problem-report.js` | `open-problem-report` (`{ modelId }` → `{ opened }`): **Report** under a summary or a Chat answer. Main accepts only a model of the catalogue and writes the whole draft to support@avanevis.com, so no text of a recording can get into it; `isTrustedExternalUrl` still refuses a mail address with any text. Linux asks for a mail app first, because Electron never hears how `xdg-email` ended. `opened` does not say that the program has an account |
| `storage-export-service.js` | `get-storage-usage`, `open-data-folder`, `clear-transient-caches`, `remove-retired-whisper-cache`, `export-user-data-zip`, `cancel-data-export`, plus `data-export-progress` (event) |
| `gpu-runtime-service.js` | `check-gpu`, `check-cuda`, `recheck-system-cuda`, `install-gpu`, `ensure-compatible-gpu-runtime`, `uninstall-gpu` (direct Windows rejects install/ensure/uninstall with `unsupportedPlatform` since H-4; since H-7 Linux rejects install/ensure the same way and `uninstall-gpu` only removes a leftover Linux managed CUDA 12 tree; the `gpu-install-progress` push and `onGPUInstallProgress` are gone) |
| `ai-addon-ipc.js` | `get-active-downloads-state` (trusted read-only reload snapshot across AI add-ons and Parakeet setups), `get-ai-addon-status`, `setup-diarization`, `cancel-diarization-setup`, `validate-diarization-setup`, `remove-diarization-setup`, `setup-summary-model`, `cancel-summary-model-setup`, `validate-summary-model`, `remove-summary-model`, `set-default-summary-model`, plus `ai-addon-progress` (event, `src/ai-addon/progress-events.js`) |
| `updater-service.js` | `get-update-state`, `check-for-updates`, `download-update`, `cancel-update-download`, `install-update-now`, `set-auto-download-updates`, `set-auto-check-updates`, `open-update-release-page`, plus `update-state-changed` (event) |
| `src/main.js` (platform/distribution) | `get-platform`, `get-arch`, `get-distribution-mode`, `get-system-info`, `open-system-settings`, plus `app-quit-progress` (event, sent by `quit-drain.js`, `updater-wiring.js` and `recorder/quit-during-recording.js`) |
| `ai-compute-queue.js` | none (no IPC) — owns the compute queue itself |
| `summary-process-slot.js` | none (no IPC) — enforces one loaded Summaries & Chat model process across Chat, summaries, and setup smoke |
| `work-notices.js` | `set-work-notices` (boolean), plus `work-notice-opened` (event, `{ kind, id }`) |
| `appearance.js` | `get-appearance`, `set-appearance` (`'system'`, `'light'` or `'dark'`) |
| `settings-copy.js` | `save-settings-copy` (`{ settings, devConsoleOpen, diarizationSetupPromptDismissed, summarySetupPromptsDismissed }` → `{ ok }`) |
| `recording-presence-service.js` | none — tray/Dock/taskbar presentation only |

Phase 0 source-scan tests treat `src/main.js` + `src/main/**/*.js` as one combined surface, so channel names and payloads stay pinned across the split.

### What the page may ask of the system

`limitPagePermissions` in `src/main/app-window.js` refuses every permission request and check of the page except two: the microphone without a camera, for the level display before a recording, and writing to the clipboard, for Copy. A new feature of the page that needs another one has to add it there and to `tests/js/page-permissions.test.js`, which runs the real window. That test asks only the rules for the clipboard: no test may read or write the real one.

### The look (`v0.5.7`)

`userData/appearance-preferences.json` holds System, Light or Dark; without the file, or with a damaged one, the app follows the system. Main reads it before the first window and sets `nativeTheme.themeSource`, which the page, menus and message boxes follow, and gives the window the ground of the look (`WINDOW_GROUND`, the same as `--surface-0`), so that it does not flash at the start. It is not part of the data export. The traces of a recording are drawn on a canvas and read the colours again when the look changes.

### The copy of the settings for a later version (`v0.5.7`)

The page keeps its settings in `localStorage`, which only Chromium can read. So that a later AvaNevis that is not built on Chromium can take them over, the page sends them to main at every start and after every change (`copySettingsToMain` in `settings-tab.js`), and `settings-copy.js` writes them to `userData/settings-from-electron.json`. **This app never reads the file.** A later version reads it once and then keeps its own.

```json
{ "version": 1, "settings": { "summaryLanguage": "de" }, "devConsoleOpen": false,
  "diarizationSetupPromptDismissed": false, "summarySetupPromptsDismissed": false }
```

- **What is in it:** UTF-8 JSON. `settings` is the object under `avanevis-settings`. The three switches are the other keys of `localStorage`: `avanevis-devconsole-open`, `avanevis-diarization-setup-prompt-dismissed` and `avanevis-summary-setup-prompts-dismissed`. A setting that was never made is missing. Settings in `localStorage` that are damaged count as none for the page too, so the copy then holds none, and after that what the page saves anew. A change that makes an older reader wrong raises `version`.
- **What is not:** the look and the two update preferences, which have files of their own, and the language picked on Record for one recording (`sessionStorage`). Main takes only the names in `SETTING_NAMES`, so **a new setting of the page is added there by hand, and to the full profile in `tests/js/settings-copy.test.js`.** That test notices a missing name only when it is written out where the page calls `saveSettings`, `saveLanguageChange` or `persistTranscriptionEnginePreferences`, or reads `loadSettings()`. It does not see a name that a helper returns (`language-choice-helpers.js`, `model-update-helpers.js`, `transcription-engine-helpers.js`, `onboarding-wizard-helpers.js`) or a computed one (`device-choice.js`); such a setting would be left out of the file without a word. No title and no text of a recording is a setting. Typed by the person is only the vocabulary for Qwen3-ASR (`qwen3Asr.contextTerms`). `savedFileGoneTold` holds names of capture folders, and the two devices have the names that the system gives them.
- **What main refuses** with an error, before it writes: another sender, a missing or additional field, a switch that is not a boolean, and more than 64 KB.
- **Order:** the page sends the changes of one moment as one message with the whole state. Main writes a temporary file and renames it before it takes the next message, so no writes overlap and the last state wins.
- **A failed write** shows nothing, goes to the log without the path, and leaves the older file. The next change or start tries again.
- **Quitting** waits for nothing here. The page sends a change in the same moment in which it is made, so it is normally written before the window closes. When the app is killed in between, the file has the state before it until the next start. Nothing is forced to the disk (`fsync`), so a power cut can leave an older, empty or damaged file; a reader must take that as no file.

### Messages when work is done (`v0.5.7`)

`work-notices.js` shows a message of the system when a transcript, a summary or a download finishes or fails while no window of the app is in front; never for a cancel, a pause or a quit. Work of one kind that runs together gives one message. It never holds the name or the text of a recording, and has no sound while a recording runs. The page keeps the switch as `workNotices` in its settings, on by default, and tells main at each start. After a click main sends `work-notice-opened`: `kind` is `transcript`, `summary` or `download`, `id` the recording or the download, or `null` for more than one.

The line "Written by AI…" under summaries and Chat answers is only drawn (`createAiNote`). It is never part of the text that is copied, saved or exported, and never stands under what the app says itself.

### Device list freshness

`get-audio-devices` accepts an optional `{ refresh: true }`.
Without it, the channel may return the snapshot left by
`warm-up-audio-system` once, within 5 seconds, and the macOS output check may be
reused for 15 seconds. **Refresh devices** sends `refresh: true`, which always probes again.

**The chosen devices (`src/renderer/device-choice.js`).** On Windows and macOS an ID is only the place of a device in a
list that moves. So the page keeps the name and the `host_api` beside the ID (`micId` with `micDevice`, `desktopId`
with `desktopDevice`, each `{ id, name, hostApi }`), and `resolveInitialDeviceSelection` compares them with every new
list:

- The device at the saved ID has the saved name: it is kept. Otherwise the one device with that name and `host_api` is
  selected and its new ID is stored. None or several: nothing is selected, the settings stay, and a line on the Record
  card says so. Nothing else is ever selected in its place.
- Without a saved name (settings of `v0.5.4`) the ID is accepted once and its name is stored. The `id` in `micDevice`
  says which ID the name belongs to: when `v0.5.4` saved another ID later, the name is ignored.
- An ID that is not a plain number (Linux, the macOS source `-1`) stays with its device. It is compared as text and
  never by name.
- The names stay on the computer: `buildPortableSettingsSnapshot` leaves them out of the export.

A start reads the list again (`askRecordingPreflight`) and applies the same rule to what the lists show, also to a
default that was never saved. The request goes out just before `run-recording-preflight`, whose device check joins the
same reading, so a start takes no longer. When a device has another ID now, the checks are asked again for it. When the
list is late, fails, or is empty for a source, the choice stays and the checks decide. The start sends the IDs that main
has checked. Before the second attempt of a start the list is read again, for up to 5 seconds, with the same rule: a
device that is gone ends the start. A discarded start drops its list and asks nothing more, and a device that a person
chooses is newer than any list of a start. The list of the set-up is locked together with the list of the Record card.

Main, the macOS permission check and the recorder each read the list again, so they get the names too:
`run-recording-preflight` and `start-recording` accept `micDevice` and `loopbackDevice`, each `{ name, hostApi }`. The
page sends them only for an ID that is a place in the list. Without them the ID counts alone, as before. The Python side
is in `recording.md`, "The chosen devices". On Windows `get-audio-devices` shows one of several devices with the same
name and marks it `shares_name: true` when another one has the same `host_api`: such a name finds nothing by itself.

Test mic opens the microphone that the list names, also when the system has another default by then, and reads the names
again once the browser may show them. It asks for a found microphone with `exact`,
because Chromium opens the default for an `ideal` one. A microphone that is missing, shares its name, cannot be opened
or leaves the list during the test is named in the message, and nothing else is tested. The Record page and the set-up both use
`toggleMicPreflight`. Known limit on Linux: when the tested microphone is the default and the default changes during
the test, PipeWire moves the stream and the page cannot see it.

### Recording time left, storage and levels

- `get-recording-time-left` only reads. It takes `{ captureMode, micId, loopbackId }`, the capture mode and devices chosen on the page now, and answers `{ success: true, secondsLeft, level, sessionId }`. `secondsLeft` is a whole number of 0 or more, or `null` when it is not known; `level` is `critical`, `warning` or `null` and is set only with a known time; for a running recording it is the level that main holds (see `recording.md`, Storage). While a recording runs the answer is for that recording, `sessionId` is its id and all three are ignored; otherwise it is for a recording that would start now and `sessionId` is `null`. Device ids are opaque; one that is not in the device list counts as not chosen, so the largest listed format is taken. The page asks again when the capture mode or a device changes while idle, also when the device lists are filled by code. An unknown capture mode without a running recording answers `success: false` with `INVALID_CAPTURE_MODE`. It asks the file system only and starts no process.
- The page computes nothing and holds no limit. It takes an answer only for the moment it asked for: while recording one with the id of the running recording, otherwise one with `sessionId: null` to its newest request. Every other answer, and anything that is not a finite number of 0 or more, counts as not known and shows nothing.
- `recording-warning` with `type: 'disk_space'` carries `secondsLeft` (or `null`) and `level` beside its message and `sessionId`. It is no longer repeated as `recording-progress`.
- A failed `stop-recording` reply and `recording-failed` may carry `storageFull: true`, `audioSafe` (a boolean) and `bytesToFree` (a whole number above 0), only when main has calculated the shortage. Without `storageFull` they mean what they meant before. The page reads only the boolean `true` as yes for either flag.
- A `stop-recording` that comes after the recorder ended by itself without a saved file answers with that failure (`success: false` with the code and reason that the end was reported with, mostly `RECORDER_EXITED`), until the next recording starts. After an end with a file it answers what became of the file: `{ success: true, alreadyPersistedForQuit: true }`, without a path, which `recording-saved-during-quit` names, or `RECORDING_HISTORY_SAVE_FAILED`. It raises no second notification.
- `recording-saved-during-quit` carries the `sessionId` of the saved recording. The save belongs to the recording that this id names. One of an older recording changes neither the state nor the line of the newest start: it gives a message when `alert` is set, and a scan. Without the field it counts for the newest start. `audioPath` is the name that History gave the file. `savedTag` is the tag that main stored with it, and is missing without one. A `stop-recording` answer with `alreadyPersistedForQuit` carries it too.
- `set-recording-tag` takes `{ sessionId, tag }` and keeps the tag in memory for a save that main makes itself. It answers `{ success: true }`, or `RECORDING_SESSION_MISMATCH` when the newest recording has another ID.
- `audio-levels` may carry `micOverdueMs`, a number of 0 or more. A missing field means that the recorder does not say it, never 0.
- The rules behind all of these are in `recording.md` ("Levels and arriving audio", "Storage").

### Reading a recording

Title, facts, player, tabs, transcript and summary share one column of at most 701 px in the middle of the pane
(`--reading-side` in `17-recording-view.css`, by the width of the pane, on the Record page and in the Library). What stands in place
of a missing transcript or summary is in the middle of the whole pane; narrow and low windows keep their own places.

`get-meeting` takes an optional second argument `{ textLanguage: true }`. With it main
reads the recording in Python, and the answer carries `textLanguage`: the main language
of the transcript's spoken lines, read from the words by
`backend/common/text_language.py`, or `null` when they do not tell. Without the option
main may answer from its own fast read, which has no `textLanguage` key. The detector
exists only in Python. `resolveRecordingLanguage` in
`src/renderer/summary-language-helpers.js` turns the answer into the language a
recording counts as: `textLanguage`, then the recording's `language` unless it is
`auto`, then `en`.

### Deleting and restoring a recording

Deletes from History, restores, permanent deletes and the check by age are **library actions** (`src/main/meetings/library-actions.js`): one after the other, each while it holds the recordings-maintenance gate as `library`. One waits up to 15 seconds for a scan or a start that holds the gate; beside a recovery it is refused at once. None begins once the app is closing, and a quit waits for the one that runs, within the time limit of the drain; one that takes longer is settled by the next scan. The Python call may run for 10 minutes, and so may every other change of the library that has no limit of its own. **Short saves** (`src/main/meetings/library-changes.js`: a title, a tag, a speaker name, and a stopped recording from the call of `finalize-recording-transcription` on) hold up a quit too, for 3 seconds at most, without the question about running work. What a person is still typing is not saved. A recording does not stop a library action that a person asks for: the gate keeps it away from the start and the recovery of a recording, and a capture in progress is not in the library. Only the check by age never runs beside a recording. Known limit: a Python process that could not be ended at its limit can outlive the gate; the library lock still keeps its save apart from every other.

- **`delete-meeting`** moves the recording to Recently Deleted and resolves with `{ success: true }`, always and only when it did. Everything else rejects, and then the recording is still in History, with one exception: when Python was ended at its time limit the delete may have been saved, so the page reads the list again before it says anything. `RECORDINGS_MAINTENANCE_IN_PROGRESS: …` and `QUIT_IN_PROGRESS: …` reject before anything is touched; the code leads the text.
- **The four channels of Recently Deleted** (`recently-deleted-ipc.js`) accept only the app's own page. A refusal is an answer, `{ success: false, code, message }`; the page takes its sentence from `code` and puts `message` in Details. A changing call whose outcome is not known rejects. A **token** (8 to 12 characters of `a-z0-9`) names an entry. The page hands back the tokens of the list, and main refuses anything else before it starts Python.

| Channel (preload) | Request | Answer |
|---|---|---|
| `list-recently-deleted` (`listRecentlyDeleted`) | none | `{ success, retentionDays, totalBytes, entries, unreadable }` |
| `restore-recently-deleted` (`restoreRecentlyDeleted`) | `{ token }` | `{ success, token, meetingId, idChanged, filesRenamed, title }` |
| `delete-recently-deleted` (`deleteRecentlyDeleted`) | `{ token }` | `{ success, token, filesLeft }` |
| `delete-all-recently-deleted` (`deleteAllRecentlyDeleted`) | `{ tokens }`, one or more, each once | `{ success, deleted, missing, failed, filesLeft }` |

- **The list** reads only and removes nothing that is due. `entries`, the newest delete first: `{ token, recordingId, title, recordedAtIso, durationSeconds, deletedAtIso, daysLeft, due, sizeBytes, fileCount, hasTranscript, hasSummary }`. `daysLeft` is rounded up and is 0 only when `due`. `unreadable`: `{ token, reason, sizeBytes }` with the reason `damaged`, `newer-version` or `no-access`; its `token` is the name of the folder. `totalBytes` counts everything in the folder. `fileCount`, `hasTranscript` and `hasSummary` count only files that are there. An entry whose recording is in History, and that the next scan clears, is not listed. The one refusal is `RECENTLY_DELETED_UNAVAILABLE`. The page never works out days or sizes itself. Main waits until no change of the library runs and lists again, up to three times in all, when one came in between, as for Needs attention.
- **Refusals of the three that change something:** `INVALID_REQUEST`, `RECORDINGS_MAINTENANCE_IN_PROGRESS`, `QUIT_IN_PROGRESS`, `RECENTLY_DELETED_UNAVAILABLE`, and for one entry `ENTRY_NOT_FOUND` and `ENTRY_UNREADABLE`. A restore can also answer `FILE_IN_USE`, `LIBRARY_UNREADABLE`, `STORAGE_FULL` or `RESTORE_FAILED`, a permanent delete `DELETE_FAILED`. After each of them the entry is kept. A file that a refused restore could not put back at once is put back by the next scan or the next try.
- **`filesLeft`** counts files that were still in use at a permanent delete. Their entry is gone from the list, and later scans and checks remove them.
- **Delete all** takes exactly the tokens that the question named, never what is there by now: an entry that came later stays, and so does every unreadable one. Main hands them to Python in runs of 500. After a run that broke off, an entry that still has its folder counts as kept and one without as gone; when nobody can tell, the call rejects. `failed` holds `{ token, code, message }`.
- **The check by age** (`recently-deleted-clock-check.js`) runs 10 seconds after a scan that succeeded and then at most once in 24 hours, looked at every hour. The page gets no message about it and asks again when the list opens, after its own actions and when History is refreshed.
- A restored recording that waits for its transcript is taken up like at a start. One that was deleted while its job was queued, and restored before that job had ended, is taken up when that job ends.

`list-chat-threads` gives each chat `citedMeetingIds`, the recordings its answers quote. With `{ readOnly: true }` a damaged chat file is not repaired and `threads` is null. The delete question uses it: it names Chat unless it is known that Chat quotes nothing.

### Needs attention

`get-library-attention` (`getLibraryAttention`) takes no arguments, accepts only the app's own page and changes nothing. Main waits until no change of the library runs and asks Python again, up to three times in all, when one came in between. Questions at the same time share one answer. The fields are in `meeting-persistence.md`, "Needs attention". Main adds `scanFailure` and, to a `recoverable` or `saved-gone` capture, the `failure` of its last try in this session.

`recover-recording` takes an optional `{ captureName }`, the name of a capture folder, which the recovery state also gives for each waiting recording. With a name it recovers only that one and never falls back to all: a name that is not waiting is looked for once and then refused with `CAPTURE_NOT_FOUND`, and anything that is no such name with `INVALID_CAPTURE`.

A waiting recording that lacks more than 5 seconds at its end has `missingEnd`, in the recovery state and in `get-library-attention`: `{ key, tracks: [{ track, seconds, state }], ofSeveralTracks, secondsLeft }`, with the `state` `short`, `empty` or `unreadable`. `secondsLeft` is how much of the finished file will have captured audio in it. It is saved only by `recover-recording` with `{ captureName, acceptMissingEnd }`, where `acceptMissingEnd` is that `key`. Main refuses a value of another form with `INVALID_CAPTURE`, and Python compares it with the files as they are now. Without it the answer is `END_MISSING`, for another loss `END_MISSING_CHANGED`. A recovery of all recordings never carries a choice.

The recovery state also has `savedFileGone`: `[{ captureName, title, startedAtIso }]`, the saved recordings whose file is gone (`recording.md`). They are not among `candidates` and raise no banner. Only `recover-recording` with `{ captureName, saveAgain: true }` saves one again. The answers `SAVED_FILE_FOUND` and `SAVE_AGAIN_NOT_POSSIBLE` mean that nothing was changed. The page asks once for each capture and keeps the names of those that were answered in its settings as `savedFileGoneTold`, which the portable settings leave out. After that only Needs attention has the offer.

### Local audio import

The native picker returns `{ success: true, name, kind }` for one selected file: its basename and `kind`, `audio` or `video`. The types are the table in `src/main/audio-import/formats.js`: WAV, MP3, Opus and M4A as audio; MP4, MOV, M4V, MKV, WebM and AVI as video. The ending alone decides the type and the kind, nothing is guessed from the content, and a file with another ending is answered with the code `IMPORT_UNSUPPORTED_TYPE`. Main owns the selected path and staging directory. Start accepts the same transcription selection used for recording finalization. Progress carries the preparing and saving phases. Cancellation waits for conversion and cleanup before acknowledging, and becomes unavailable when saving begins. A committed result includes the saved meeting even if queue admission fails. After saving, use the ordinary cancellation of Recent recordings and retry channels.

Before the conversion, main reads the sample rate and length with the bundled FFmpeg. It refuses a rate outside 1,000 to 384,000 Hz (`IMPORT_SAMPLE_RATE`), a length over 7 days (`IMPORT_TOO_LONG`) and an import that cannot fit on the disk (`IMPORT_NO_SPACE`). A length counts only when the file is large enough to hold it; a file without a usable length is held by the same limits while it is converted. A WAV of uncompressed sound whose header names more sound than the file has, or none, is imported as far as it goes, also when its `fact` part states a length (`secondsInOpenWav`). Compressed sound in such a WAV is refused. The conversion also stops at 50 GB (`IMPORT_TOO_LARGE`) and after 5 minutes without progress (`IMPORT_STALLED`). The limits and their texts are in `src/main/audio-import/limits.js`, and the page shows the text as it comes. A refused or stopped import leaves no staging folder. A WAV file for which FFmpeg has to estimate the length, because its header has none or one beyond the end of the file, is imported as far as it goes and can lose up to 1,024 bytes at its end. Known limit: a cut-off WAV whose `fact` chunk still states a length, as 32-bit float and A-law files have, is refused as not decodable.

From a video only the audio is imported: its first audio track, as the usual `audio.opus`. The source file is opened for reading only and is never changed, moved or copied into the library, so the import needs free space for the audio alone. For M4A and video types, container tags, chapters and cover pictures are stripped (`-map_metadata -1 -map_chapters -1`), while WAV, MP3 and Opus stay byte-for-byte as before. QuickTime external references are disabled (`-enable_drefs 0 -use_absolute_path 0`), and `-protocol_whitelist file,pipe` stays on every reader. For the same types, sound that starts late or has a hole keeps its place in time: the hole is stored as silence, at most 10 minutes for each one because FFmpeg makes it in memory, so the stated length is that of the stored audio to about 0.1 seconds, below which a hole is not filled. No sample is dropped for its time stamp: sound that begins before zero or goes back is kept whole, after the sound before it. A file whose audio tracks cannot be listed is refused with `IMPORT_INVALID_AUDIO`, because neither their number nor the sample rate is known, and one that another program keeps locked is answered with `IMPORT_FAILED`. Cut-off files are refused with `IMPORT_INVALID_AUDIO` via reader messages and top-level MP4/MOV/AVI checks of sizes, of the pieces that a `sidx` names and of a last `moof` that names samples but has no sound after it (`src/main/audio-import/cut-off.js`), while `src/main/audio-import/facts.js` reads audio track counts and sample rates from `framehash` output so container or stream metadata tags cannot spoof tracks, duration, sample rate or cut-off lines. The facts pass counts the audio tracks, and every reply of `start-import-audio` that is made after it carries `audioTracks`, an integer of 1 or more: a success, a recording that was saved but not queued, and a failure or refusal alike. The key is absent when the facts pass did not get that far. Two refusals belong to this step, with the shape of the others and nothing left in the recordings folder: `IMPORT_NO_AUDIO_TRACK` for a file that was read as its type and has no audio track (a file that cannot be read stays `IMPORT_INVALID_AUDIO`), and `IMPORT_SOURCE_CHANGED` for a file whose size or modification time differs (or that disappears) between the facts pass and the end of the conversion, as a recording or a download that is still being written has; access time is ignored.

`import-audio-progress` carries `{ phase: 'preparing' }` when an import starts. After the facts pass, and then at most once a second while the audio is converted, it carries `{ phase: 'preparing', audioTracks, doneSeconds, totalSeconds }`: `doneSeconds` is the audio written so far and never goes down; `totalSeconds` is present only when the file states a length that its bytes can hold (`leastBytesPerSecond` per type in `formats.js`), and nobody guesses one. `{ phase: 'saving' }` follows as before, and nothing after it. The page shows an amount done only from these two numbers, never above 99 percent while the phase is `preparing`, and shows what it showed before when `totalSeconds` is missing. The sentences of the limits come from main and the page shows them as they come, as above. For `IMPORT_NO_AUDIO_TRACK`, `IMPORT_SOURCE_CHANGED`, `IMPORT_UNSUPPORTED_TYPE`, `IMPORT_INVALID_AUDIO`, `IMPORT_INVALID_TAG` and `IMPORT_FAILED`, the window writes its own sentence by the code, the kind of file and the number of tracks (without Details), and main's `error` text is a plain fallback. A failure without a known code gets the window's general sentence (`Couldn’t choose a file. Try again.` for picker failures; `Couldn’t import this file. Try again.` otherwise), with its raw text behind Details. No text of the converter is part of a reply.

### Library reads, delta events & queue progress ticks

- `list-meetings` accepts optional `{ fields: 'header' }` to return compact header projections without full `ai` subtrees.
- `get-meeting-meta` (`window.electronAPI.getMeetingMeta(meetingId)`) returns a single meeting's metadata record without reading transcript, summary, or captions files.
- `get-meeting` accepts optional `{ textLanguage?, includeTranscript?, includeSummary?, includeCaptions? }`. Both the Node fast path and the Python fallback (`meeting_manager get --no-transcript --no-summary --no-captions`) honor these flags and project the returned object identically. When `textLanguage: true` is requested, `meeting-manager-client.js` caches the exact nullable `textLanguage` returned by Python's `meeting_manager.py` keyed by `(safeTranscriptPath, mtimeNs, ctimeNs, size, ino, transcriptHash, language)` (skipping racy mtimes and unstable stats) rather than reading FTS5 `spoken_language`.
- `meetings-changed` (`{ action, meetingId? }`) is emitted on every library mutation (add, update, delete, restore, scan, AI metadata update, transcription stage/commit/fail/exclude) so renderer/native views can refresh incrementally.
- `transcription-queue-progress` (`{ meetingId, phase, percent, seq, attemptId? }`) carries throttled (~100 ms) numeric percent updates for active transcription jobs while the window is visible. It shares the monotonic `seq` counter with `transcription-queue-state` snapshots, drops ticks for deleted/cancelled/terminal/mismatched-attempt jobs on both producer and renderer, flushes pending final ticks before phase transitions, and resyncs via full queue state when the window becomes visible again.

### Summary language payload

`generate-summary` requires `{ meetingId, summaryLanguage, summaryLanguageSource,
sourceTranscriptHash, profile?, template? }`, with optional `modelId` constrained
to an installed ready model. `summaryLanguage` is the language the summary is written
in, one of the codes of the summary language policy. `summaryLanguageSource` says where
it comes from: `recording` (the summary follows the recording) or `chosen` (a person
picked it). The page builds both with `buildSummaryLanguageRequest` in
`src/renderer/summary-language-helpers.js`.

Main never trusts a recording language from the page. It reads the recording in Python
(`meeting_manager get`, which carries `textLanguage`), resolves the language of the
recording itself with `resolveSummaryChoice`, and refuses a `recording` request whose
`summaryLanguage` differs from what it found ("The recording’s language changed. Open
Prepare summary and try again."). It also validates eligibility and the current on-disk
transcript against `sourceTranscriptHash`, and reads the recording's authoritative `tag`.
No summary is refused because of the language of its transcript.

Main passes `--language`, `--language-source`, `--source-transcript-hash`,
`--model-id` and optional `--tag` to the local runner, and `--transcript-language` only
when the language of the recording is known (from its words or from the saved language).
The optional `template` must be a canonical slug. Main passes it as `--template`,
defaulting to the recording tag or `other`.

Successful `ai.summary` metadata holds `language`, `languageSource` (`recording` or
`chosen`), `transcriptLanguage` (what the recording counted as; `en` when nothing told),
`languageCheck` (`passed` or `unsure`), `modelId`, `languagePolicyVersion`, `tag`
(canonical slug or `null` for untagged recordings), `template` (the format used) and
`templateVersion`. Summaries saved before `v0.5.4` say `languageSource: 'userConfirmed'`
and have no `transcriptLanguage` or `languageCheck`; they stay readable and exportable,
and the page treats one whose language equals the recording's as following the
recording. `languageCheck: 'unsure'` makes the page show the note that parts of the
summary may not be in the language asked for. Choosing a format leaves the recording
tag intact. Main passes the recording's speaker-name snapshot to the runner for
attribution, and completed summary metadata stores `speakerNamesHash` alongside the
transcript hash. Channel names and preload export shape are unchanged. A request that
main refuses rejects `generate-summary` with a plain sentence and no `errorCode`.

### Languages on the page

- `get-system-info` returns `app`, `electron`, `python` and `systemLanguages`
  (`app.getPreferredSystemLanguages()`, the preferred one first). The page uses
  `systemLanguages` only to suggest "Your languages" and sends it nowhere.
  `navigator.language` is only the fallback, because installed builds ship few locales.
- Settings hold `recordingLanguages` (a missing key means never filled, `[]` means
  emptied by the user) and `summaryLanguage` (`'recording'` or a code). The rules are
  pure functions in `src/renderer/recording-language-helpers.js` and
  `src/renderer/summary-language-helpers.js`; screens call them and never repeat them.
  Both settings stay on the page and are never sent to main.
- **Which model takes a language (`v0.5.6`).** One table, `language-model-helpers.js`: the
  recommended model of each language, the other models that know it, the weak languages, the
  names. A Store build has no Qwen3-ASR: Chinese and Cantonese go to TinyASR, and Filipino is
  not offered. A test compares it with the table of the iPhone and iPad app
  (`tests/fixtures/phone-language-table.json`); the wanted differences are named there.
  Python keeps copies of the Parakeet and Qwen3-ASR lists, because it cannot read the file.
- **What a person chose** is read and changed only through `language-choice-helpers.js`; each
  change is one write. `usualLanguage` is a code of `recordingLanguages`. `languageModels`
  (`{ code: model id }`) has an entry only where another than the recommended model was
  chosen. `keptAuto` (`'parakeet'` or `'qwen3-asr'`) keeps the Auto-detect of an earlier
  version and ends with the first change of languages, usual one or model. A value that is
  damaged or not offered in this build is ignored and stays stored.
- **The start of a recording:** `transcriptionLanguage` holds what every new recording starts
  on: `keptAuto`, or a fixed language from an earlier version, or the choice in Settings;
  else Auto-detect when Parakeet v3 takes every chosen language, else the usual language.
  A language picked on Record is no setting. It counts for the recording that is made or
  comes next, survives a reload of the window and not a restart, and Record shows the start
  again once that recording is saved or discarded. The import window starts on it too. While
  a recording runs, `set-recording-transcription-selection` `{ sessionId, transcriptionSelection }`
  changes its request until Stop; it answers `{ success, sessionId, transcriptionSelection }` or a
  refusal (`RECORDING_NOT_ACTIVE`, `RECORDING_SESSION_MISMATCH`, `RECORDING_LANGUAGE_NOT_SAVED`).
- **From an earlier version:** `convertEarlierChoices` runs once, after the first fill of
  `recordingLanguages`, as one write. The earlier engine stays for every chosen language it
  knows, and a new recording asks for exactly what it asked for before. "Converted" means
  that `languageModels` or `usualLanguage` exists; from then on `activeEngine` decides
  nothing. `v0.5.5` still starts with these settings.
  A later fill by the app (`fillChosenLanguages`) stores only the list and the usual language.
  Nothing is converted while the kind of build is not known.
- **Without a chosen size** of Qwen3-ASR, an installed 1.7B is used before 0.6B. The size in use
  is stored before a second one is set up, so no language moves by itself.
- **The languages page (Settings > Transcription, `v0.5.6`)** is `language-page.js` with the pure
  `language-page-helpers.js`; it replaced the engine cards. A line for each chosen language, "All
  models" below. The state, words, size and actions of a model come from `getModelRow(modelId)`
  (`language-model-setup.js`) over `languageModelRowHelpers.describeModelRow`, and its reason from
  `getModelReason`, here and in the Retranscribe window. A language goes only after its model
  went: when main refuses the removal, both stay. The box "Recording language" is there only where
  "Set as preferred" does not set the start (`canChooseStart`): Auto-detect is a choice, or a fixed
  language is not the usual one. `openSettingsAtTranscription({ engine })` opens the line of a
  language with that engine, else "All models". `showQuestionDialog` takes an element as `body`.
- Every model status has `modelFacts` (source, licence, size), also when installed. A set-up without
  space answers `requiredBytes` and `availableBytes`. `repairFacts` of a ready model is what its
  Repair would fetch; the page asks with that size first.
- **The Retranscribe window (`v0.5.6`)** is `retranscribe-window.js`, opened only by
  `openRetranscribeWindow(meeting)`, with the pure `retranscribe-helpers.js`. The choice counts for
  one recording and changes no setting. It closes when the queue has the job and stays when main
  refuses. Closing it leaves a download running.
- **"Update your models" (`v0.5.6`)** is `model-update-window.js` (window, line on the Record page) over
  `model-update-run.js` (states, order) and the pure `model-update-helpers.js` (rules, words).
  It opens by itself once after an update, when something needs a Repair, a chosen language
  has a better model or the files of the language check are missing, and only when the page is not locked, nothing runs and every state is
  known. A start follows an update when `lastAppVersion` differs from the version, or is
  missing in a profile that was used before. `modelUpdateReview` is `'waiting'`, `'later'` or
  `''`. Nothing is downloaded or removed without the press.
  The files of the language check have a row of their own (key `language-check`) only when a
  model is ready and no ticked row downloads a model, which would bring them. An unknown state is
  no row and keeps the review open. Unticked, missing files are turned down for good
  (`declinedLanguageCheck: true`); they still come with the next set-up or Repair of a model, and
  damaged ones are offered again. Alone the row changes the
  line on the Record page to "Language check update available."
  *Order for a better model:* downloaded and checked, then the choice of its languages together
  with the note of the old model (`modelUpdateRemovals`) in one write, then
  `write-settings-now`, then the old model. `localStorage` reaches the disk seconds later, so
  that channel flushes it and waits 500 ms; only `{ ok: true }` within 5 s allows a removal.
  Directly before each removal the states and the queue are read again. An old model stays
  while a language or Auto-detect uses it, or while the model that took its languages is not
  ready; a replacement that is gone is offered as a row. A language changes only when it still
  has the model it had at the press, a start language that is allowed stays, and a language
  picked on Record stays. `declinedLanguageModels` (`{ code: model id }`) holds the recommended
  model that a person turned down, in this window or by choosing another by hand
  (`setLanguageModel`); an unticked Repair is offered again. Only that key is exported.
- **Before the download of a better model** the choice is looked at again. When no language needs the model any more, the row ends as `done` with a message and nothing is downloaded.
- **A Store build** reads an earlier choice of Qwen3-ASR as the recommended model and leaves
  what is stored.
- **A running recording** keeps its model: the languages page and the update window refuse to
  remove it. Removing a language whose model downloads offers to stop the download.
- **A Retry without a usable saved request** takes the saved language, then the detected one,
  then the start choice. New subtitle timings use the engine and language that made the text.
- **Several models** are set up one after the other by `modelSetupRunner`
  (`language-model-setup.js`), because main runs one set-up at a time. One failure or cancel
  does not stop the rest. Its caller has shown the sizes before.
- Only Prepare summary calls `get-meeting` with `{ textLanguage: true }`. It then sends
  `summaryLanguage` as a resolved code with `summaryLanguageSource` (`recording` or
  `chosen`). A model picked for one summary travels as `modelId` and does not change
  the main model.
- The page reads `languageSupport`, `languagePolicy` and `makerUrl` of each model in
  `summaryLibrary` and no longer reads `qualifiedLanguages`. It reads `languageHint`,
  `hintLanguages` and `modelName` of a Chat answer and ignores a hint it does not know.
- Every language list on the page uses `LANGUAGE_ORDER` in
  `src/renderer/language-model-helpers.js`: English, then the other Parakeet v3
  languages by the FLEURS word error rate on its model card (read `2026-12-24`), then
  the rest by English name. "Your languages" come first, in that same order. The
  summary language policy stays sorted by name; it is data, not a display order.
- `retry-transcription` starts nothing and resolves with `{ success: false, code: 'REPLACEMENT_NOT_CONFIRMED', replacement: { speakerNameCount, textEdited, textMayBeEdited, textMissing, stamp } }` when a new transcript would remove speaker names or edited text, or text of which nobody can say whether it was edited (`textMayBeEdited`: it has no stored hash), or when the transcript file is missing (`textMissing`). The page asks and sends the stamp back unchanged as `replacementStamp`; it counts only for that state, and the commit checks it again (see `meeting-persistence.md`, "Replacing a transcript"). `TRANSCRIPT_NOT_READABLE` (with `error`) means the saved transcript could not be read. A file that is not found and not certainly gone still rejects with `Meeting transcript file was not found.` Every Retry of the page goes through `retryTranscriptionAskingFirst`.
- `transcription-queue-state` carries `waitingForUser`: the IDs of waiting recordings that the resume left alone because a new transcript would remove names, edited text or text that may be edited, because the transcript file is missing, or because the saved one could not be read. It lives in memory only.
- `retry-transcription` also takes `shownAttemptId`, the attempt of the transcript that the page
  showed (`''` for none): when the recording has another one, nothing starts and the answer is
  `TRANSCRIPT_IS_NEWER`, unless `replacementStamp` is a yes to the state of now. Every Retry of
  the page sends it, read before it checks the engines. `isNewChoice: true` (only from the
  Retranscribe window) uses the engine, model and language of `transcriptionSelection` as they are;
  without both it throws `TRANSCRIPTION_CHOICE_INCOMPLETE`. `isPartAccepted: true` lets one job
  replace a transcript of a recording that can be read only in part.
- `retry-transcription` accepts `transcriptionSelection.allowCpu: true` when the user
  chose another engine and was told that it runs on the processor; only then may a
  recording saved for the graphics card be retried on the processor. When the page
  learns only from the check after a press that the recording would move to the
  processor, it shows the note and starts nothing until the next press (History,
  the Record page and the export window).

### Parakeet v3 engine options & status

`get-transcription-engine-status`, `setup-transcription-engine`,
`validate-transcription-engine`, and `remove-transcription-engine` retain their
channel names and preload signatures while forwarding optional `{ adapterId?,
device?, gpuAvailable? }`, and for set-up `acceptedDownload? { model?, vad? }` in bytes. On `PARAKEET_DOWNLOAD_CONSENT_REQUIRED`,
`setup-transcription-engine` includes `downloadFacts` on its error reply. Status payloads expose `device`, `executionPrecision`
(`'float32'`, `'bfloat16'`, or `'int8'`), `modelId`, `availableAdapters`, `legacyV2Installed`,
and `legacyV2Bytes`; not-installed statuses also carry `requiredFreeBytes`, the
setup disk-space estimate shown in the download consent, and every
`availableAdapters` entry carries its own `requiredFreeBytes` beside `downloadBytes`
so a consent always describes the adapter it would set up. `nvidiaNeedsRepair: true` stands only on a ready
processor status while an NVIDIA version is set up that certainly needs Repair. Completed Parakeet v3 attempts persist `language`,
`detectedLanguage`, `languageSource`, `transcriptionEngine`, `transcriptionModelId`,
`transcriptionDevice`, and `transcriptionComputeType` in `meetings.json`.
Status payloads also carry `storageBytes` (H-2): bytes held by the downloaded
model files plus a managed GPU runtime under `userData/ai-addons`, excluding the
bundled base runtime and without following symlinks. Since H-2 the renderer sends
the user's chosen language (`'auto'` or one of `PARAKEET_SUPPORTED_LANGUAGES`)
on new record and import requests. Under Decision `T2`, that choice is kept as a
label on the recording (`transcriptionRequest.language`, and `meeting.language`
while pending/failed or when detection returns no language), while Parakeet v3
always detects the spoken language itself (`detectedLanguage`, `languageSource`)
and UI copy never implies that choosing a language steers recognition. The
renderer never sends a Whisper retry selection. Retry sends the engine and model chosen
for the recording's language when they are ready and differ from the saved request. A recording without
a usable saved Parakeet or Qwen3-ASR request always sends the engine that will run, once
it is ready. Otherwise it sends no engine and main uses the saved or kept request. When NVIDIA is chosen in Settings,
it then sends only that `adapterId` or `device`: it says how Parakeet runs if nothing usable is saved, and main refuses
with `TRANSCRIPTION_SETUP_REQUIRED` instead of moving to the processor when NVIDIA is not ready.
The selection carries no language: main uses the saved one. When a Retry moves to
Qwen3-ASR from anything else, main uses `detectedLanguage` instead if `languageSource`
is `parakeet-v3-auto` and Qwen3-ASR supports it. A recording with the model `unknown`
and no request has a language that the scan only guessed: new requests use `auto` for it,
in Retry and in the resume. Main refuses a named engine that is not
ready with `TRANSCRIPTION_SETUP_REQUIRED`, and a request saved for the GPU on an engine
that would run on the CPU with `TRANSCRIPTION_GPU_REQUIRED`. After a failed save, a
refused explicit choice keeps its code, and its message names the engine and model of
the request that main kept. `finalize-recording-transcription` accepts an
optional `skipTranscription: true` flag for audio-only recordings: main writes
the awaiting-transcription placeholder Markdown and persists the meeting with
`transcriptionStatus: 'failed'`, `transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED'`,
and the saved language label (without attaching a `transcriptionRequest` or
admitting a transcription job, so `meeting_manager` keeps `transcriptionStatus: 'failed'`,
startup resume never auto-queues it, and History can transcribe it via the
ordinary `retry-transcription` flow once a transcription engine is ready). H-3 removed the Whisper channels
(`check-model-downloaded`, `download-model`, `cancel-download-model`,
`transcribe-audio`, `transcribe-audio-with-speakers`, and the
`model-download-progress` push) from main, preload and the IPC snapshot.

`transcription-engine-setup-progress` events carry `{ operationId, operation,
phase, downloadedBytes, totalBytes, speedBytesPerSec?, etaSeconds?, status?,
code?, message?, continuedFromBytes?, startedAgain? }`, where `operation` is `install`, `repair` or `validate`. While a
download goes on, its events carry `continuedFromBytes`; once a saved part was given up they carry
`startedAgain` instead, `'changed'` (the source has another file) or `'unusable'`. The events of the add-ons
(`ai-addon-progress`) carry the same two. Every run
that started ends with exactly one terminal phase: `completed`, `cancelled` or
`error` (`code` and `message` say why). One setup or validation runs at a time:
while one is in flight, `setup-transcription-engine` and
`validate-transcription-engine` resolve with `{ ok: false, code:
'PARAKEET_SETUP_BUSY', message }` and emit no progress, so the running one is
untouched.

`start-recording` accepts an optional boolean `audioOnly`; any other value except
`null` is refused with `INVALID_AUDIO_ONLY`. Main keeps the choice for the whole
capture, puts `audioOnly: true` on the stop result and on recovered results, and
treats a later `finalize-recording-transcription` for that audio as
`skipTranscription` even if the renderer omits the flag, until the recording is saved
to History. A failed save keeps the choice. Audio-only recordings get a placeholder that
says they were saved without a transcript.

`get-transcription-engine-status` with `includeStorage: false` is a passive check and may
return a cached answer. Without it (Settings, **Re-check**) main reads the disk again and
drops the cached answer. Setup, validation, removal and refused transcription admission drop it too.

### Qwen3-ASR engine options & status (`v0.5.2`)

The same five transcription-engine channels (`get-transcription-engine-status`,
`setup-transcription-engine`, `cancel-transcription-engine-setup`,
`validate-transcription-engine`, `remove-transcription-engine`) accept
`{ engine: 'qwen3-asr', modelId?: 'qwen3-asr-0.6b' | 'qwen3-asr-1.7b', device?, repair? }`.
Status returns a canonical array in `models` (`id`, `variant`, `displayName`, `installed`,
`ready`, `needsRepair`, `status`, `downloadBytes`, `modelBytes`, `requiredFreeBytes`,
`fit`) alongside `recommendedModelId`, `activeModelId`, `device`, `cpuSupportsAvx2`,
`hasCuda13`, `runtimeInstalled`, `runtimeId`, `runtimeDownloadBytes`, and `storageBytes`.
Store builds (`allowsRuntimeCodeDownload === false`) report `supported: false` and fail closed
on setup, validation, and compute with `STORE_RUNTIME_DOWNLOAD_DISABLED` while keeping
removal available. `transcription-engine-setup-progress` and `get-active-downloads-state`
carry `engine: 'qwen3-asr'`, `modelId`, `operationId`, and bounded `percent`. Recording,
import, Retry, and resume requests accept `{ engine: 'qwen3-asr', modelId, language,
contextTerms?, device? }` and persist `transcriptionEngine: 'qwen3-asr'`,
`transcriptionModelId`, `transcriptionDevice`, `transcriptionComputeType`, `detectedLanguage`,
and `languageSource`.

### TinyASR options & status (`v0.5.6`)

The same five channels accept `{ engine: 'tinyasr', modelId }`; `operation: 'repair'` for a
Repair, and there is no default model. Status returns every model in `models` (`id`,
`languages` as app codes, `displayName`, `status`, `ready`, `needsRepair`, `modelBytes`,
`downloadBytes` with the shared files, `requiredFreeBytes`, `downloadFacts`) beside
`supported`, `installedModels` and `needsRepair`. While any set-up runs, another one gets
`TINYASR_SETUP_BUSY`. A recording, import or Retry sends
`transcriptionSelection: { engine: 'tinyasr', language }`; main refuses one without a
language, or with one that no model has.

### The doubt about the language (`v0.5.6`)

`language-doubt.js` shows "This may not be <language>." over a transcript with
`transcriptionResult.languageDoubt`. Its button opens the Retranscribe window. "Dismiss" sends
`update-meeting` `languageDoubt: false` with `expectedTranscriptionAttemptId`; the page can only take
a doubt away. The line never says which language was heard.

### Speaker labels

`update-meeting` accepts a per-speaker `speakerNames` patch with
`expectedSourceTranscriptHash` and optional `expectedTranscriptionAttemptId`.
An empty attempt ID represents a recording with no committed attempt ID.
Ready `transcription-queue-state` jobs include `speakerCount` when speaker
identification found speakers, and `noSpeech: true` when the transcript is empty and the speaker step neither
failed nor found speakers. Transcript exports with a meeting ID apply the
current speaker names to Markdown, text, structured JSON (unless `includeSpeakers` is `false`), and subtitle output.

The speakers stand in a panel over the text (`history-speakers.js`), opened by "3 speakers" on the Transcript tab or by the name of a speaker in the text. A name saves on Enter, when its field loses the focus and when the panel closes, whatever closes it. The first Escape takes back what was typed, the next closes the panel. A redraw of the same transcript keeps the panel, the typed text, the cursor and the focus. It also goes on with the names on their way (`speakerSaveQueues`: one queue for the same recording, attempt and text, for as long as one of its saves runs): a field shows the newest name on its way, a name that differs from that one is saved, clearing it too, and names are sent in the order in which they were entered. Another transcript gets a queue of its own and nothing of the old one. When another transcript comes, the name is sent for the old one, main refuses it and the page says so; the panel stays open with empty fields and the focus on none of them, because its "Speaker 1" can be somebody else. Closing ends a voice sample.

A typed name that was not stored is never dropped without a word. The panel keeps the speakers whose save failed
(`failedSpeakers` in `history-speakers.js`), one by one: only a new save or Escape in the field of that speaker, or a
save of the same name in Prepare summary, takes one out. Their line stays while other names are saved. When the panel
goes away or is drawn again, one message names every lost name (`reportLostNames`), once the saves of that panel have
ended. A name that is stored after its panel was drawn again goes to the new panel of the same recording and attempt
(`takeStoredSpeakerName`); what is typed, on its way or failed there stays.

### Transcript & subtitle export

`save-transcript-as` accepts `{ format, suggestedName, title?, content?, meetingId?, includeSpeakers?, useVoiceTags?, isPlainText? }`, where `format` is one of `md`, `txt`, `json`, `srt`, or `vtt`, and sanitizes the dialog filename with `buildSafeSaveDialogDefaultPath` (`WINDOWS_RESERVED_FILE_BASENAME`, preserving dotted directories when deriving legacy `{audioStem}.captions.json` via `resolveMeetingCaptionsSidecarPath` / `path.parse`). For `srt` and `vtt`, main verifies `meetingId` and compares the current on-disk Markdown SHA-256 with `sourceTranscriptHash` in the sidecar at `captionsPath`, falling back to `{audioStem}.captions.json` for legacy metadata. Export reports `CAPTIONS_MISSING` or `CAPTIONS_STALE` when timings are absent or stale and serializes valid cues via the shared `src/renderer/subtitle-export-helpers.js` UMD module. For `json`, main builds a schema-v1 (`avanevis-transcript`) structured document via `serializeTranscriptToJson` containing safe recording metadata, speaker-name mapping (unless `includeSpeakers: false`), Markdown and plain-text transcript with `sourceTranscriptHash`, optional validated caption cues (or `captions.available: false` with `missing`/`stale`/`invalid` status when absent or outdated without failing export), and completed summary metadata/content — enforcing `recordings` path-jail and non-symlink checks on all read files and omitting host filesystem paths from exported JSON. The export window always holds the transcript as it was last loaded: it opens with a fresh read, and after a re-transcription from the window it takes over the refreshed recording. An empty transcript, or one that could not be loaded, is refused and never replaced by older text. In subtitle text every run of two or more dashes before `>` becomes `->`. WebVTT escapes `&`, `<` and `>` in text and speaker names, also in voice tags; SRT has no escapes. Reading a caption file accepts any engine name of 1 to 64 letters, digits, `.`, `_` and `-` that starts with a letter or digit (`subtitle-export-helpers.js`, `normalize-records.js`, `captions.py`; shared list `tests/fixtures/caption-engine-names.json`), so timings made by another device's engine, such as `apple-speech`, can be read. Writing accepts only the engines in `VALID_CAPTION_ENGINES`. Summary Save As uses the title and summary from one read of the meeting selected when export starts and saves Markdown.

Both kinds of save go through one writer. It refuses a target inside `userData`, or inside the real location of a linked `recordings` folder, and a target that is a link or not a regular file. Linked parent folders elsewhere, such as a redirected Documents folder, work. It writes a temporary file beside the target, syncs it where the disk supports that, and renames it over the target. Refusals and write errors are thrown with a plain message without a path. `ok: false` stays reserved for caption problems. A folder that refuses new files cannot be saved to, even over an existing file.

### Local History search & threaded Chat

`history-search-service.js` owns the disposable SQLite FTS5 cache (`userData/search/history-index.sqlite`) and exposes `search-history` (debounced renderer search supporting optional `tags` filtering and returning BM25-ranked meetings with highlighted `snippetParts` and `[MM:SS]` timestamp jump coordinates; a search with a word of a script without spaces, such as Chinese or Thai, reads the passages instead, and those with more of the words come first). `history-qa-service.js` owns `userData/chat/threads.json` (`chat-thread-store.js`, where `scope` supports `{ type, meetingIds, dateFrom, dateTo, tags }` with canonical `type` values `'all'`, `'selected_meetings'`, and `'none'` for General chat without recordings, while corrupt saved scopes still fail closed to `{ type: 'selected_meetings', meetingIds: [] }`) and exposes `list-chat-threads`, `get-chat-thread`, `create-chat-thread`, `rename-chat-thread`, `delete-chat-thread`, `update-chat-thread-scope`, `get-history-qa-eligibility`, `get-history-qa-model-state`, `unload-history-qa-model`, `ask-history`, `cancel-history-qa`, plus renderer push listeners `onHistoryQaModelState` (`history-qa-model-state`) and `onHistoryQaProgress` (`history-qa-progress`). `ask-history` takes `ignorePeriod: true` to leave out the period that the question names, for that question only. A question keeps its lines for the model and in the chat; the search and the call for search words get it as one line. A question has at most `MAX_QUESTION_CHARS` characters (`chat-helpers.js`, used by main too); the page refuses a longer one and keeps the text. The page has one new chat at a time, with its own text, scope and model: New chat goes back to it while it holds text or a question that waits, and only an empty one starts over with all recordings. It also accepts `searchInOtherLanguages` (default on; no screen sets it). A thread can hold `answerLanguage`, the language the user asked answers to be in. An assistant message may carry `languageHint` (`model_best_in_english`, `model_language_unstated`, or `recordings_in_other_language` with up to two `hintLanguages`), which the page shows through `buildChatLanguageHintView`. A message with status `no_matching_excerpts` carries `scopeFiltered`, whether the scope of its question had a filter: its text follows that value, and only its buttons follow the scope the chat has now. Assistant messages retain `ignorePeriod`, `detectedDateFilter`, `chatMode` (`'general'` / `'grounded'`) and grounded `retrievalMode` (`'direct_full'` / `'overview'` / `'targeted'`). Recording creation/update payloads (`update-meeting`, `finalize-recording-transcription`, `start-import-audio`) accept optional canonical `tag` values validated symmetrically in main and Python (`meeting_manager.py`). The renderer renders Chat responses exclusively via bundled offline `marked` + strict-allowlist `DOMPurify` (`src/renderer/markdown-render-helpers.js`; `marked` writes a tick box as `☑` or `☐` and a tag that shapes no text as text, and `DOMPurify` still cleans everything after it) and never sends bearer tokens, ports, or arbitrary file paths over IPC.

The list in History says what a search is doing (`meetingSearchState` in `history-list.js`, only of the newest search): "Searching…" while it runs, that only titles were checked after a failure or an answer without a list, and that there can be more when all 50 allowed recordings came back. "No matching recordings" stands only after a search that worked.

A grounded message and its retrieval reply can carry `scopeMeetingCount`: the recordings with a transcript in the
chat's scope. When it is larger than `searchedMeetingCount`, Chat says "Read 2 of 7 recordings". Older messages have none.

`unload-history-qa-model` returns `{ unloaded, modelState, deferred?, busy?, reason? }`.
While a summary is using the resident model it returns `unloaded: false` with
`deferred: true`, `busy: true` and `reason: 'summary_active'`, and the model unloads
when the summary finishes. `busy` without `deferred` means a summary or setup process
holds the model slot and nothing was queued. Callers must not report success from a
resolved call alone; Chat and Settings take their message from `describeModelUnload`.
A `history-qa-progress` event with `phase: "error"` can carry `errorCode` and
whitelisted `errorDetails`, as `summary-progress` does.

### Pause and Resume of downloads (`v0.5.7`)

"Pause" in the first set-up, on the cards and in the downloads list is the old cancel channel of each set-up, and "Resume" is
the old set-up channel: main keeps the part (`local-ai.md`, "Downloads that go on") and answers `cancelled` as before. What
waits for its turn and a check of files say "Cancel".

- *`startedDownloads`* in the page settings lists what a person started and what did not finish: `<engine>:<model id>`,
  `parakeet:<adapter id>`, `summary:<model id>` or `diarization` (`getStartedDownloadKey`). It is set at the first
  download event and written to the disk at once (`write-settings-now`), so a killed app still knows it. Together with
  `downloadFacts.savedBytes` it gives "Paused", the amount and "Resume", which asks no second question about the size. It
  goes when the set-up is ready, with Remove, and for all downloads after "Clear temporary files". The export leaves it out.
- *Words.* `PAUSED_TEXT` after a pause in this window, `SAVED_TEXT` after a restart, `describeContinuing` while it goes
  on, all in `formatters.js`. A pause in the downloads list takes the row away and says where to resume.
- *"Update your models"* calls a stopped row paused and offers "Resume"; the remaining download leaves out what is saved.

### Summaries & Chat model library

`get-active-downloads-state` (trusted sender only, `window.electronAPI.getActiveDownloadsState()`) returns `{ items }` summarizing currently in-flight AI add-on setups (`diarization`, `summary`) and Parakeet setups (`parakeet`, including `operationId` so Cancel stays functional after a window reload). It is read-only and never starts a download. `status: 'cancelling'` means a cancel was requested; `cancellable: false` with another status means the setup is past the point where it can be cancelled. `operation` separates `validate`, which downloads nothing and is not listed as a download, from setup. A run returned by this snapshot always ends with a terminal progress event, even if it fails before reporting any progress.

Add-on setup and validation mostly resolve with the full add-on status whether or not they worked. The status then carries `setupOutcome: { state: 'ready' | 'cancelled' | 'error', modelId, message }` for the run that just ended. Callers must read it (renderer: `resolveAiAddonSetupOutcome`) instead of treating a resolved call as success. Add-on progress events also carry `operation` (`setup` or `validate`).

`get-ai-addon-status` includes `summaryLibrary` with the saved default,
model-specific installation, fit, language, download and reclaimable storage,
and total managed/shared storage. `set-default-summary-model` takes `{modelId,
unloadLoadedModel?}`. Summary setup and validation take `{modelId?, profile?,
unloadLoadedModel?}`; removal takes a catalog `modelId` and also accepts
`replacementModelId` when the default is being removed. Passing
`unloadLoadedModel: true` releases any resident local model before live VRAM
probing; omitting it when free VRAM is blocked solely by AvaNevis's own loaded
model rejects with structured `SUMMARY_MODEL_LOADED_IN_MEMORY`. Main owns all
resolved paths and checks readiness before applying a default.

A library row can carry `languageNotes: [{ language, text, details, source }]` from the catalogue: the model is good for
that language. `describeSummaryModelCard` shows one only with a source and when the person chose the language, in Settings
and in the first set-up. The host and the licence of a download stand only inside Details on a card in Settings. "Installed"
says where a model is, not that it runs; "Needs repair", errors and progress come first.

`update-chat-thread-model` takes `{threadId, modelId}`. Null follows the shared
default. Chat submission includes the effective `modelId` observed by the picker
so the service can detect a changed preference. A summary uses its requested
model for that run. Completed messages and summaries retain model provenance.

### In-app auto-updater and store distribution mode

`build/shared/distribution-mode.js` resolves a frozen capability object (`{ distributionMode, isStoreBuild, storeChannel, allowsRuntimeCodeDownload, allowsSelfUpdate }`) exposed read-only via `get-distribution-mode` (`window.electronAPI.getDistributionMode()`).

In Windows Store builds, `gpu-runtime-service.js` attaches `systemCuda`, `windowsCudaMode: 'system'` and verified `windowsSystemCudaDirs` to `check-cuda` and exposes on-demand `recheck-system-cuda` (`window.electronAPI.recheckSystemCuda()`) so the Settings Store GPU status panel (`src/renderer/gpu-status-helpers.js`) refreshes driver, Toolkit and cuDNN 9 diagnostics without restart. The per-feature resolver admits only CUDA 13 for new Parakeet GPU and Summaries & Chat setups and uses the driver-only Speakrs gate. External NVIDIA download links (`developer.nvidia.com/cuda-downloads`, `/cuda-toolkit-archive`, `/cudnn-downloads`, and `www.nvidia.com/drivers`) are exact-path allowlisted in `src/main-process/url-and-legal-helpers.js`.

A GPU check that failed is not the answer "no GPU". `check-gpu` then sends `probeError` (a sentence) with `hasGPU: false`, `systemCuda.driver.probeError` carries the same on Windows, and the page shows "Could not check" with a sentence from `describeGpuCheckError` (`ai-addon-error-helpers.js`), the text of main in Details and a Re-check button, and keeps `hasNvidiaGpu: null`. No `nvidia-smi` on the computer, or its answer that there is no device, is a real answer. On Linux `/proc` can name a GPU while `nvidia-smi` fails: then `hasGPU: true` and `probeError` go together, the page keeps the name and shows "Could not check" for the driver. On Windows each `nvidia-smi` call has 10 seconds and the whole scan 45; a failed scan is never kept. `recheck-system-cuda` during a running scan waits for it and then starts one new scan that all its callers share; it also serves the Re-check button of direct Windows builds. A click on Re-check is one such call, and the page takes the panel, `hasNvidiaGpu` and `cudaInstalled` from its answer without `check-gpu` or `check-cuda`, also when the scan failed. On Linux `check-gpu` reads `/proc` and the same non-blocking `nvidia-smi` reading as Summaries & Chat, and sends `driverVersion`, `computeCapability` and `statusCode`. When `nvidia-smi` refuses the question with `compute_cap`, it is asked again without it, only to tell a driver that is too old. While `computeCapability` is not known, no feature is ready: with a driver new enough for Speaker Identification its answer is "could not be checked" (`notChecked`), not "too old".

Windows Direct also uses the detector for feature guidance and keeps CUDA compute on its managed paths. Startup and Settings share an in-flight Windows CUDA scan. A failed scan rejects the recheck and invalidates the main-process readiness caches. Settings can display the previous result alongside retry guidance. Windows Store GPU admission requires verified readiness from a successful scan.

`updater-service.js` owns `electron-updater` lifecycle (`in-app` mode on packaged Windows NSIS, macOS `.zip`, and Linux AppImage), Linux `pacman`/`.deb` `manual-package` fallback (via `src/updater.js` release detection + strict filename-validated install command), `store-managed` suppression when `distributionMode.isStoreBuild === true` (exposing `storeChannel` and `allowsSelfUpdate: false`, never loading `electron-updater`, scheduling timers, querying GitHub Releases, or opening release URLs, and returning structured `STORE_MANAGED_UPDATES` blocked responses on mutating/external actions), and `userData/updater-preferences.json` (`autoDownload: false` by default). Every `update-state-changed` push and state snapshot carries a monotonically increasing `seq`. An `error` in the state names the `step` that failed (`check`, `download` or `install`), and the screens use it for their text and for what Retry does. The renderer never passes feed URLs, versions, or paths over IPC, and renders release notes strictly through `markdown-render-helpers.js` (`STRICT_DOMPURIFY_CONFIG`). `install-update-now` rejects active recording (`UPDATE_BLOCKED_RECORDING`), active audio import (`UPDATE_BLOCKED_IMPORT_SAVE`), and summary `metadata` commits (`UPDATE_BLOCKED_SUMMARY_FINALIZING`), and prompts confirmation (`UPDATE_CONFIRM_AI_INTERRUPT`) before draining active local AI work and calling `quitAndInstall(false, true)`.

**The notes of an update.** The state carries `releaseNotes`, the short notes for this system ("In short" and its Repairs), and `releaseChanges`, what stands behind "Show all changes" (text or null). Both come from `readUpdateNotes` in `build/shared/release-notes.js`, whether the text comes from an update file or from the GitHub release (Linux packages, manual updates). They stay text until the page puts them through its sanitiser. The [layout](../../releases/README.md) of the notes is fixed; an older layout gives the beginning of "What's New".

**The two update preferences.** `userData/updater-preferences.json` holds `autoCheck` (on by default) and `autoDownload` (off by default), read and written through `src/main/updater/preferences.js`. Every state snapshot carries both as booleans.

- **Off means the stored boolean `false`, nothing else.** A missing file, a damaged file or any other value reads as on, so a lost file never switches the checks off without a word.
- **`set-auto-check-updates`** (`window.electronAPI.setAutoCheckUpdates(enabled)`, trusted sender only, a boolean or it throws) answers `{ ok: true, autoCheck, state }`. Off stops both timers, the one after start-up and the one every six hours. On starts both again, so a check follows about five seconds later. `check-for-updates`, `download-update` and the Help menu work the same whichever way the switch stands.
- **Off also turns `autoDownload` off,** in the same write. While checks are off, `set-auto-download-updates` with `true` changes nothing and answers `{ ok: false, code: 'UPDATE_AUTO_CHECK_OFF', autoDownload: false, message, state }`. Turning checks on again does not turn automatic download back on: the person does that.
- **A download that is already running when the switch goes off carries on.** The switch stops checks that start by themselves; it does not cancel what the person can already see.
- **A preference that cannot be written rejects the call and changes nothing:** no timer is stopped or started and no state is pushed.
- **Store builds** answer the structured `STORE_MANAGED_UPDATES` refusal, report `autoCheck: false` and never schedule a check.
- **The page draws both switches from main's state only.** When a save fails or is refused it shows its own sentence, never main's `message`, and puts both switches back to what the state says.

### Local storage telemetry, temporary file cleanup & ZIP64 export

`storage-export-service.js` owns `get-storage-usage`, `open-data-folder`, `clear-transient-caches`, `remove-retired-whisper-cache`, `export-user-data-zip`, `cancel-data-export`, and the `data-export-progress` push event (`window.electronAPI.onDataExportProgress`). All userData and cache paths are resolved in main; the renderer never supplies arbitrary host paths. `clear-transient-caches` refuses to run while recordings, imports, model downloads, add-on setups, GPU actions, or AI compute jobs are active (`CACHE_CLEAR_BUSY`) and deletes only allowlisted transient suffixes (`.download`, `.incomplete`, `.part`, `.partial`, `.zip.tmp`, `.tmp`, per-attempt `.download-<id>` / `.tmp-<pid>-<ts>`, plus each partial's `.meta.json` resume sidecar; the saved parts of stopped downloads are among them) inside the app-owned AI root (`userData/ai-addons`) without touching installed models or user recordings; storage usage measures the same root. `get-storage-usage` also returns `retiredWhisperCaches` (id, label, bytes; not counted in the total): the exact faster-whisper folders an earlier AvaNevis may have downloaded into the shared Hugging Face hub. `remove-retired-whisper-cache` (`window.electronAPI.removeRetiredWhisperCache(id)`, trusted sender only) deletes one of them after a renderer confirm, accepts only an allowlisted folder name (`RETIRED_WHISPER_CACHE_UNKNOWN`), refuses linked or escaping paths (`RETIRED_WHISPER_CACHE_REFUSED`) and refuses while Clear or export is busy (`CACHE_CLEAR_BUSY`); see local-ai.md "Retired Whisper cleanup". `export-user-data-zip` opens a native Save dialog, checks destination free space (nearest existing ancestor) with a 64 MiB headroom guard, and streams a schema-v1 (`avanevis-export-v1`) ZIP64 archive (`src/main/zip64-writer.js`) to a temporary sibling file, which is forced to disk after the output descriptor closes and only then renamed over the target, emitting throttled `data-export-progress` updates (`scanning`, `archiving`, `finalizing`, `completed`, `cancelled`, `error`) and supporting cancellation via `cancel-data-export` (honoured right after the Save dialog and between scan phases); a quit cancels the export (see below). The archive bundles `meetings.json` with only path-typed fields (`path`/`*Path`) made portable or dropped when outside recordings (app-written diagnostics `transcriptionError` and `ai.<feature>.error` have absolute host paths replaced with `[path]`; all other keys and free text preserved), recording audio/transcript/caption/speaker/summary files (case-variant names disambiguated as `name~N.ext`, and `_` in place of a control character or a backslash, with a short hash in the name so that it meets no other file or folder, and `sourcePath` in the manifest), lazily generated `.txt` transcripts, Chat thread JSON + rendered Markdown (questions, answers and excerpts verbatim), sanitized portable `settings.json` (stripping secrets, tokens, opaque device IDs, and absolute host paths), and a SHA-256 `manifest.json`, while excluding `ai-addons`, `whisper-cache`, `search-index`, and tokens. `get-storage-usage` gives the copy for a faster transcription start as `startCopy: { bytes, fileCount }`, counted in `totalBytes` and not in `aiModels`.

What the ZIP says about itself, and folder names of this computer:

- **Host paths:** every JSON file in the ZIP is made portable, not only `meetings.json`. Path fields become `recordings/…` or go. In all other text written by the app, a path becomes `[path]`. Text under a user key (`USER_TEXT_KEYS` in `src/main/storage/export-plan.js`: spoken text, titles, speaker names, tags, answers) and the whole summary in `*.summary.json` are never changed. Markdown is the user's text and stays as it is, except the "Last error" line of a transcript placeholder. A JSON file without a path keeps its bytes. The library files on disk are never changed. The `runStats` numbers in `*.summary.json` go into the ZIP unchanged; the transcript JSON export leaves them out.
- **Damaged files:** a damaged `meetings.json`, `threads.json` or sidecar, and each `threads.corrupt.<time>.json` that the chat store set aside, goes in byte for byte, so it may hold folder names. A library list with some broken entries is still made portable. Both give the warning `DAMAGED_FILE_INCLUDED`.
- **Left out:** `*.capture` folders and other raw or half-recovered audio, `.<name>.deleting.<pid>` files, import markers, locks, recovery handoffs and `.library-leftovers-to-keep`. Each recording that exists only as raw audio is named in the warning `CAPTURE_LEFT_OUT`. A capture that stayed for desktop audio that is not in the saved file (`keepDesktopTrack`) is named in `DESKTOP_AUDIO_LEFT_OUT`. A capture folder with audio and no manifest is named in `AUDIO_WITHOUT_INDEX`.
- **Recently Deleted** is not in the ZIP. `RECENTLY_DELETED_LEFT_OUT` says how many recordings that are, and `RECENTLY_DELETED_UNCHECKED` that the folder could not be read. Neither names a recording.
- **Deleted meanwhile:** a file that is gone before its entry starts is skipped and named in `FILE_MISSING`. An entry that has started is read to its end.
- **Not readable:** an item in the recordings folder that cannot be listed, opened or read to its end, one whose name is not valid UTF-8, and such a set-aside chat file, is left out and named in `FILE_UNREADABLE`, by its place below the folder. When a file fails in the middle, `zip64-writer.js` cuts its unfinished entry off the temporary file, so nothing of it stays in the ZIP. Only an error from reading that one file counts (`SOURCE_UNREADABLE`). A write error, a full disk, a lack of file handles, and an unreadable `meetings.json` or `threads.json` (`LIBRARY_UNREADABLE`) fail the export.
- **Recordings folder:** a folder or link that leads nowhere, for example to a drive that is not connected, fails the export with `RECORDINGS_FOLDER_UNAVAILABLE`, also when the drive goes away during the export. No folder at all gives the warning `NO_RECORDINGS_FOLDER`.
- **Errors** never hold a folder of this computer. The system's own text goes only to the log.
- The result and `manifest.json` carry `warnings: [{ code, names, message }]`; the storage screen shows the messages.
- **Quit:** a running export or cache clean-up counts as work in progress (`hasActiveWork`), so `before-quit` drains it like local AI work. `stopForQuit` cancels the export and waits until its temporary file is gone, or until a ZIP that is just getting its final name is finished. The clean-up stops after the removal that is running and answers `CACHE_CLEAR_STOPPED`. An open save dialog is not waited for, and a file chosen after the quit began writes nothing. The wait shares the time limit of the drain; after that the forced quit goes on, and `abortActiveExportForQuit` removes the temporary file as well as it can.
- A linked `recordings` folder is followed. The ZIP may not be saved in the real location of the user data, the recordings or the chat folder.

### Facades whose export shape is pinned

`src/main-process-helpers.js` (re-exports `src/main-process/`, with retired managed-CUDA install/ensure helpers removed and `getSupportedManagedCudaProfileIds` / `getManagedCudaPackages` renamed in H-14) and `src/ai-addon-setup.js` (re-exports `src/ai-addon/`, with Pyannote dependency/pip/compiler/token helpers removed) have characterization tests over their `module.exports` key sets. Keep the updated key sets stable, plus the `AI_ADDON_PROGRESS_CHANNEL` / `AI_ADDON_CANCEL_CODE` string values.
