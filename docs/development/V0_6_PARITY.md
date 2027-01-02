# v0.6.0 parity table

v0.6.0 replaces the Electron page (`src/renderer`) with a window written in Rust and GPUI, screen by screen. This table is what "no feature lost" means: whoever builds a screen works from it, and the old code is deleted at the end. A feature that is missing here will be missing in the new app, so add it when you find it.

- Each line is one thing a person can do, see or lose. **Work in the page** marks logic that lives in the page and must be rebuilt although it is not looks.
- Old file paths are under `src/`.
- Keep is the default. `merge` and `drop` are proposals to the owner; `(decided)` behind them means the owner agreed.
- Built, Works and Seen by the owner are filled in as the screens are built.
- Message wording is not copied here. The old file and the contracts in `docs/development/contracts/` hold the exact texts and the rules behind them.

## Window frame and menus

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| WIN-01 | One window, 1200 × 800 at first, with the system's own title bar and icon; its background already has the look's colour, so nothing flashes at start | `main/app-window.js`, `main/appearance.js` | keep |  |  |  |
| WIN-02 | Loading screen "AvaNevis / Starting…" with a line that changes, until the page is usable; it also goes away when start-up fails | `renderer/index.html`, `renderer/app.js` | keep |  |  |  |
| WIN-03 | Left rail: Record, Library, Chat, Settings; the current page is marked and announced; each has a tooltip with its shortcut | `renderer/index.html`, `renderer/navigation.js` | keep |  |  |  |
| WIN-04 | Rail button "Import audio or video…" | `renderer/index.html`, `renderer/audio-import.js` | keep |  |  |  |
| WIN-05 | Rail button "Updates", only there when there is something to say, with a dot, a tooltip and its own icons per state | `renderer/index.html`, `renderer/update-ui.js` | keep |  |  |  |
| WIN-06 | A press on the logo opens Library | `renderer/navigation.js` | keep |  |  |  |
| WIN-07 | Header: app name and subtitle | `renderer/index.html` | keep |  |  |  |
| WIN-08 | Footer: "All recording and transcription runs locally on this computer" | `renderer/index.html` | keep |  |  |  |
| WIN-09 | Footer link "Support AvaNevis" (sponsor page), hidden in store builds | `renderer/sponsors-link-helpers.js`, `renderer/ui-common.js` | keep |  |  |  |
| WIN-10 | Links in the window open in the system browser or mail program, only when on the trusted list; the window never navigates away | `main/app-window.js`, `renderer/ui-common.js` | keep |  |  |  |
| WIN-11 | Menu: File > Quit | `main/app-window.js` | keep |  |  |  |
| WIN-12 | Menu: Edit > Undo, Redo, Cut, Copy, Paste (these make the system edit keys work) | `main/app-window.js` | keep |  |  |  |
| WIN-13 | Menu: View > actual size, zoom in, zoom out, full screen (reload and developer tools only in development) | `main/app-window.js` | keep |  |  |  |
| WIN-14 | Menu: Help > Check for Updates… (not in store builds); shows the window and checks | `main/app-window.js` | keep |  |  |  |
| WIN-15 | Menu: Help > View on GitHub, Report Issue (both open the browser) | `main/app-window.js` | keep |  |  |  |
| WIN-16 | Closing the window never quits by itself: it asks (see the dialogs area) | `main/app-window.js` | keep |  |  |  |
| WIN-17 | A second start shows the running window instead of a second app; on macOS a Dock click shows or remakes it | `main.js` | keep |  |  |  |
| WIN-18 | **Work in the page.** The window may use only the microphone (level test) and clipboard writing; everything else is refused | `main/app-window.js` | keep |  |  |  |
| WIN-19 | Dark and light follow the system or the chosen look; increased contrast follows the system (no switch); Windows contrast themes have one rule | `renderer/styles/01-foundation.css`, `renderer/styles/22-light-look.css`, `renderer/styles/23-more-contrast.css`, `renderer/styles/16-onboarding.css`, `renderer/appearance.js` | keep |  |  |  |
| WIN-20 | Reduced motion is honoured throughout (transitions off, still level meters) | `renderer/styles/01-foundation.css`, `renderer/audio-visualizer.js` | keep |  |  |  |
| WIN-21 | Narrow and low windows have their own layouts on every page (breakpoints 1048 to 440 px wide, 640 to 520 px high); the page scrolls instead of cutting off | `renderer/styles/10-visual-foundation.css`, `renderer/styles/17-recording-view.css`, `renderer/styles/11-chat.css` | keep |  |  |  |
| WIN-22 | Touch or no-hover pointers: row actions reachable by "⋯", bigger targets | `renderer/styles/18-recording-rows.css`, `renderer/recording-rows.js` | keep |  |  |  |
| WIN-23 | Panels and menus that open beside a button stay inside the window, above the top bar, scroll inside themselves, flip over the button when low, and close by Escape, outside press or focus, scroll, page change | `renderer/anchored-panel.js`, `renderer/ui-common.js` | keep |  |  |  |
| WIN-24 | Short messages in the corner: info, success and warning go after 4 s; one with Details stays; announced once | `renderer/app-toast.js` | keep |  |  |  |
| WIN-25 | Error messages stay until dismissed or replaced by a newer error; a lesser message appears under it; "Dismiss message" button; Escape closes it; focus goes back | `renderer/app-toast.js` | keep |  |  |  |
| WIN-26 | Failures everywhere: a plain sentence with the next step; raw text behind "Details" with "Copy" ("Copied", "Could not copy"); home folder written as `~` | `renderer/error-details.js`, `renderer/error-message-helpers.js` | keep |  |  |  |
| WIN-27 | **Work in the page.** Only the newest of the app's own small windows can be used; the page behind is inert; messages and the downloads list stay usable above it | `renderer/window-lock.js` | keep |  |  |  |
| WIN-28 | Cut-off names (files, chats, downloads, samples) show in full as a tooltip; unavailable buttons and choices say why in one | `renderer/chat-workspace.js`, `renderer/audio-import.js`, `renderer/home-prompts.js`, `renderer/language-controls.js` | keep |  |  |  |

## Record

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| REC-01 | Status dot and words: Starting…, Setting up audio…, Ready (or how many wait to be transcribed) | `renderer/recording-controls.js`, `renderer/recording-state-helpers.js` | keep |  |  |  |
| REC-02 | Time-left line beside the status before a recording ("About 3 hours left", "More than 24 hours left"), nothing when unknown | `renderer/recording-time-left.js`, `renderer/recording-time-left-helpers.js` | keep |  |  |  |
| REC-03 | Storage low before a recording: warning under 60 minutes, critical under 10, with "Storage is almost full…" | `renderer/recording-time-left.js`, `renderer/recording-time-left-helpers.js` | keep |  |  |  |
| REC-04 | Tag for the next recording: "Add tag" list of 11 tags plus clear; shows the chosen tag | `renderer/history-tags.js`, `renderer/tag-helpers.js`, `renderer/recording-outcome.js` | keep |  |  |  |
| REC-05 | Start recording button, with its shortcut in the tooltip | `renderer/recording-controls.js`, `renderer/recording-session.js` | keep |  |  |  |
| REC-06 | Arrow beside Start: menu "Record mic only" / "Record desktop only"; arrow keys, Escape returns focus to the arrow; closes on outside press, focus leaving, window blur or a state change | `renderer/recording-controls.js` | keep |  |  |  |
| REC-07 | Start uses the default capture mode from Settings | `renderer/recording-controls.js` | keep |  |  |  |
| REC-08 | Microphone list with Default mark, sample rate, "Select microphone…" when none is chosen; "Loading…" at first | `renderer/ui-common.js`, `renderer/device-choice.js` | keep |  |  |  |
| REC-09 | Desktop audio list, including "None (microphone only)" where offered | `renderer/ui-common.js`, `renderer/platform-selection-helpers.js` | keep |  |  |  |
| REC-10 | The chosen devices are remembered by name; if the place in the list moved, the same device is found again; if not found or two share the name, nothing is selected and a line says so | `renderer/device-choice.js` | keep |  |  |  |
| REC-11 | **Work in the page.** Before each start the lists are read again and the same rule applies; a device that vanished ends the start | `renderer/device-choice.js`, `renderer/recording-session.js` | keep |  |  |  |
| REC-12 | "Refresh audio devices" button (spins); failure: "The audio devices could not be read…" with Details | `renderer/app.js` | keep |  |  |  |
| REC-13 | No microphone found: log entry; on macOS a question to open System Settings > Privacy > Microphone | `renderer/platform-selection-helpers.js`, `renderer/app.js` | keep |  |  |  |
| REC-14 | Test mic / Stop test: live meter and words (asking for access, listening, sound detected, no sound yet, check mute) | `renderer/mic-preflight.js`, `renderer/mic-preflight-helpers.js` | keep |  |  |  |
| REC-15 | Mic test problems: blocked by the system, not found, shared name, cannot be opened, disconnected during the test, unavailable | `renderer/mic-preflight-helpers.js` | keep |  |  |  |
| REC-16 | Mic test ends on leaving Record, changing microphone or refreshing | `renderer/mic-preflight.js`, `renderer/navigation.js` | keep |  |  |  |
| REC-17 | Language for the next recording: Auto-detect or a language; "Your languages" first; type letters to jump; shows what blocks a choice | `renderer/language-controls.js`, `renderer/recording-language-helpers.js` | keep |  |  |  |
| REC-18 | A language picked here lasts until that recording is saved or discarded; survives a window reload, not a restart (session only) | `renderer/language-controls.js` | keep |  |  |  |
| REC-19 | Line before a start when the next recording gets no transcript, with the reason and the way out; empty when unknown | `renderer/record-card-lines.js`, `renderer/recording-outcome-helpers.js`, `renderer/recording-outcome.js` | keep |  |  |  |
| REC-20 | Banner when a speech download is missing: "Set up <language> · <size>" (or "transcription" for Auto-detect) | `renderer/record-banner-helpers.js`, `renderer/home-prompts.js` | keep |  |  |  |
| REC-21 | Banner when speech files are damaged: "Repair … · <size>" | `renderer/record-banner-helpers.js`, `renderer/home-prompts.js` | keep |  |  |  |
| REC-22 | Banner states: setting up ("View progress"), failed (Try again / Resume), needs attention, unavailable on this computer, device unavailable, open Transcription settings, using the processor until the graphics card is repaired | `renderer/record-banner-helpers.js`, `renderer/home-prompts.js` | keep |  |  |  |
| REC-23 | Small window before downloading speech files: size, source, free space, "Download details", Download or Repair, Cancel; too little space removes Download; "Stays on this computer" notes | `renderer/language-model-setup.js`, `renderer/download-facts.js` | keep |  |  |  |
| REC-24 | Window before a start without transcription: Set up, "Record audio only", Cancel; Escape and outside press cancel; a held Enter answers nothing; focus on Set up | `renderer/recording-session.js`, `renderer/record-banner-helpers.js` | keep |  |  |  |
| REC-25 | "Record audio only": saves a recording without a transcript, to be transcribed later | `renderer/recording-session.js`, `renderer/recording-outcome-helpers.js` | keep |  |  |  |
| REC-26 | One-time "Before you record" reminder about other people's permission; focus on Cancel; only "Start recording" remembers it | `renderer/recording-reminder.js` | keep |  |  |  |
| REC-27 | Failed start checks: message and the start stops; checks with only warnings ask whether to go on | `renderer/recording-session.js` | keep |  |  |  |
| REC-28 | No device chosen at Start: "Select a microphone." / "Select a desktop audio source." | `renderer/recording-session.js` | keep |  |  |  |
| REC-29 | macOS permission missing or desktop audio unavailable (old macOS, missing part): steps and "Open System Settings now?" | `renderer/recording-controls.js`, `renderer/recording-session.js` | keep |  |  |  |
| REC-30 | Starting states: "Running checks…", countdown "Starting in 3…", "Still starting…"; the button is greyed | `renderer/recording-controls.js`, `renderer/recording-session.js` | keep |  |  |  |
| REC-31 | **Work in the page.** A start that fails is tried again ("Retrying recording (attempt n/m)…") | `renderer/recording-session.js` | keep |  |  |  |
| REC-32 | Failed start messages by cause (timeout, microphone busy or blocked, device not found, files not created, recorder missing, too many open files) | `renderer/recording-outcome-helpers.js` | keep |  |  |  |
| REC-33 | Library copy note (Microsoft Store only): "Uninstalling AvaNevis deletes your recordings and transcripts." with Export and Close; hidden while recording | `renderer/library-copy-note.js` | keep |  |  |  |
| REC-34 | Speaker Identification prompt: set up, cancel, dismiss, progress bar and text | `renderer/home-prompts.js`, `renderer/index.html` | keep |  |  |  |
| REC-35 | Summaries & Chat prompt: set up (opens its Settings card) and dismiss; also "Repair" and failure forms | `renderer/home-prompts.js`, `renderer/record-banner-helpers.js` | keep |  |  |  |
| REC-36 | "Setup isn't finished yet · Resume setup" card | `renderer/onboarding-wizard.js` | keep |  |  |  |
| REC-37 | List "Recent recordings": running and waiting work first, then the ten latest; empty state "Start a recording above or import a file to see it here" | `renderer/activity-list.js`, `renderer/transcription-activity-helpers.js` | keep |  |  |  |
| REC-38 | "Show all in Library" under the list | `renderer/activity-list.js` | keep |  |  |  |
| REC-39 | Row: title, tag dot, day and length, or state in its place (Waiting, Transcribing %, Finding speakers, Saving, Transcript ready, Couldn't transcribe, Canceled, Not transcribed yet, Needs confirmation, Audio only); elapsed time and "You can keep using AvaNevis" | `renderer/recording-rows.js`, `renderer/transcription-activity-helpers.js` | keep |  |  |  |
| REC-40 | Row buttons on hover or focus: Rename, Delete, Retry/Transcribe, Cancel; "⋯" holds the same; Retry shows which model it uses | `renderer/recording-rows.js` | keep |  |  |  |
| REC-41 | Row of running work offers only Cancel; cancel states and "could not be canceled" | `renderer/activity-list.js`, `renderer/recording-rows.js` | keep |  |  |  |
| REC-42 | Rename in a row opens the title for typing in the recording | `renderer/activity-list.js`, `renderer/history-detail.js` | keep |  |  |  |
| REC-43 | "n recordings waiting to transcribe · Resume / Resume all" after a restart, with the result messages (resumed, nothing to resume, skipped and why) | `renderer/activity-list.js` | keep |  |  |  |
| REC-44 | One-time tip "You can start another recording while this one transcribes · Got it" | `renderer/activity-list.js`, `renderer/transcription-activity-helpers.js` | keep |  |  |  |
| REC-45 | Warning when many recordings wait to be transcribed | `renderer/activity-list.js`, `renderer/transcription-activity-helpers.js` | keep |  |  |  |
| REC-46 | Message when a transcript is ready, with "Name speakers" | `renderer/activity-list.js`, `renderer/transcription-activity-helpers.js` | keep |  |  |  |
| REC-47 | The list of the Record page stands on the left; opening a row shows the recording beside it (in its place when narrow, with "‹ Recordings") | `renderer/recording-view.js` | keep |  |  |  |
| REC-48 | A new recording or import opens by itself when its first transcript is ready, only if nothing is open, the window is wide, no capture runs and no tag menu is open; focus does not move | `renderer/recording-view.js`, `renderer/activity-list.js` | keep |  |  |  |
| REC-49 | Recorder & Transcriber Log: a drawer that opens and closes (remembered), newest technical lines, closed by default | `renderer/app.js`, `renderer/ui-common.js` | keep |  |  |  |

## Recording under way

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| RUN-01 | Status words: Recording, mic only / desktop only, Mic muted, Desktop muted, No audio being recorded (amber), Finishing, Discarding | `renderer/recording-state-helpers.js` | keep |  |  |  |
| RUN-02 | Timer, counted by a clock nobody can set | `renderer/recording-state-helpers.js`, `renderer/recording-session.js` | keep |  |  |  |
| RUN-03 | Two live level traces (microphone, desktop), beside the timer or below it; newest on the right; described for screen readers | `renderer/audio-visualizer.js`, `renderer/visualizer-trace-helpers.js`, `renderer/canvas-helpers.js` | keep |  |  |  |
| RUN-04 | A source that delivers nothing freezes and greys its trace; a gap clears it; drawing stops while the page is hidden | `renderer/audio-visualizer.js`, `renderer/source-loss-view.js` | keep |  |  |  |
| RUN-05 | Mute mic / Unmute, Mute desktop / Unmute (pressed state, disabled when unavailable); failure: "could not be muted and may still be recorded" | `renderer/recording-controls.js`, `renderer/recording-state-helpers.js` | keep |  |  |  |
| RUN-06 | Lines under the controls when a source is lost ("No audio detected from your microphone…", "Nothing is being recorded", desktop audio not recorded), also after a window reload | `renderer/source-loss-view.js`, `renderer/source-loss-helpers.js` | keep |  |  |  |
| RUN-07 | Change the language until Stop; refusal says which language stays | `renderer/language-controls.js` | keep |  |  |  |
| RUN-08 | Change the tag while recording (kept for a save that the app makes itself) | `renderer/recording-outcome.js` | keep |  |  |  |
| RUN-09 | Time left for this recording, refreshed while running | `renderer/recording-time-left.js` | keep |  |  |  |
| RUN-10 | Storage warning and critical messages while recording; the recording is never stopped for it | `renderer/recording-session.js`, `renderer/recording-time-left-helpers.js` | keep |  |  |  |
| RUN-11 | Warnings that must be seen show as a message, and again when the window gets focus; others only go to the log | `renderer/recording-session.js` | keep |  |  |  |
| RUN-12 | "Warning: Recording may be paused" when the recorder goes quiet (not after sleep) | `renderer/recording-controls.js` | keep |  |  |  |
| RUN-13 | Top-bar sign on other pages: "Recording" with time, or "No audio being recorded"; it is the screen-reader live region for the state | `renderer/recording-controls.js`, `renderer/index.html` | keep |  |  |  |
| RUN-14 | Stop button (and shortcut): "Saving recording…" with progress words | `renderer/recording-controls.js`, `renderer/recording-session.js` | keep |  |  |  |
| RUN-15 | Stop that fails: "could not be stopped and is still running. Try again." | `renderer/recording-session.js` | keep |  |  |  |
| RUN-16 | Discard button, then question "Discard this recording?" starting on "Keep recording"; closes by itself if the recording stops meanwhile | `renderer/recording-session.js` | keep |  |  |  |
| RUN-17 | Discard outcomes: discarded; already ended so saved instead; could not check; not fully deleted; startup discard not confirmed | `renderer/recording-session.js`, `renderer/recording-state-helpers.js` | keep |  |  |  |
| RUN-18 | After Stop or Discard: one line on the card (saved, waiting, audio only, no speech, not started, discarded, failed and why) with "Open in Library" and Dismiss; announced | `renderer/recording-outcome.js`, `renderer/recording-outcome-helpers.js` | keep |  |  |  |
| RUN-19 | Desktop audio lost in a desktop-only recording: recording ends, controls stop, "Saving the recording…", saved as ended early | `renderer/recording-controls.js`, `renderer/recording-session.js` | keep |  |  |  |
| RUN-20 | Recording failed by itself: error with reason; search for an interrupted recording | `renderer/recording-session.js`, `renderer/recording-outcome-helpers.js` | keep |  |  |  |
| RUN-21 | Storage-full notice: "Recording not saved. Storage is full." with amount to free and that audio is safe; Dismiss; goes when recovered | `renderer/recording-storage-notice.js`, `renderer/recording-storage-notice-helpers.js` | keep |  |  |  |
| RUN-22 | Saved but not in Library yet: says the audio is safe and looks for it | `renderer/recording-session.js`, `renderer/recording-outcome.js` | keep |  |  |  |
| RUN-23 | Saved while the app was quitting: message when it matters and refresh of the list | `renderer/recording-session.js` | keep |  |  |  |
| RUN-24 | Quit in progress: progress text, recording controls refused until "quit canceled" | `renderer/recording-session.js` | keep |  |  |  |
| RUN-25 | **Work in the page.** After a window reload the page takes over the running recording (time, mutes, tag, lost sources); while the state is unknown Start stays locked and it asks again every 5 s | `renderer/recording-controls.js` | keep |  |  |  |
| RUN-26 | **Work in the page.** A poll every second while recording notices a recording that ended without telling | `renderer/recording-controls.js` | keep |  |  |  |
| RUN-27 | Banner for interrupted recordings: count and size, Recover / Retry / Dismiss; "Recovering (i of n)…" with spinner; partly failed results | `renderer/recording-recovery.js`, `renderer/recovery-ui-helpers.js` | keep |  |  |  |
| RUN-28 | Question "Finish an interrupted recording?": list with start times and size, "Recover now" / "Later"; Escape is Later; waits while another window is open | `renderer/recording-recovery.js`, `renderer/recovery-ui-helpers.js` | keep |  |  |  |
| RUN-29 | Question "Save partial recording?" when more than 5 s of the end are missing: what is lost, how much is saved, "Save available audio" / Later | `renderer/recording-recovery.js`, `renderer/recovery-ui-helpers.js` | keep |  |  |  |
| RUN-30 | Question "Saved audio file is missing … Save again / Later", asked once for each | `renderer/recording-recovery.js`, `renderer/attention-helpers.js` | keep |  |  |  |
| RUN-31 | **Work in the page.** Recovery asked for but failed: sentence by cause; audio is kept | `renderer/recording-recovery.js`, `renderer/attention-helpers.js` | keep |  |  |  |

## Library list

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| LIB-01 | List of all recordings, newest first; same row as Record (title, tag, date, length or state) | `renderer/history-list.js`, `renderer/recording-rows.js` | keep |  |  |  |
| LIB-02 | Import button and Refresh button (scan of the folder) | `renderer/history-list.js`, `renderer/audio-import.js` | keep |  |  |  |
| LIB-03 | Scan found recordings that were not listed: says how many | `renderer/history-list.js` | keep |  |  |  |
| LIB-04 | Scan failed: "Couldn't scan for new recordings. Your list may be incomplete." | `renderer/history-list.js` | keep |  |  |  |
| LIB-05 | List could not be loaded: "Could not load recordings. Refresh to try again." | `renderer/history-list.js` | keep |  |  |  |
| LIB-06 | Empty library: "No recordings yet. Record audio or import a file." with "Import audio or video" | `renderer/history-list.js` | keep |  |  |  |
| LIB-07 | Search box (Ctrl/Command+F, hint shown); searches titles and transcript text after a short pause; only the newest search shows | `renderer/history-list.js` | keep |  |  |  |
| LIB-08 | Search states: "Searching…", only titles checked (failed or no list), "No matching recordings", "Showing the 50 best matches…" | `renderer/history-list.js` | keep |  |  |  |
| LIB-09 | Search results show highlighted snippets with a time that jumps and plays there; words of languages without spaces are found | `renderer/history-list.js`, `renderer/history-search-helpers.js` | keep |  |  |  |
| LIB-10 | Tag filter chips (only tags in use), several at once | `renderer/history-list.js`, `renderer/tag-helpers.js` | keep |  |  |  |
| LIB-11 | Select recordings with a checkbox (press, Space, Enter) | `renderer/history-list.js` | keep |  |  |  |
| LIB-12 | Bulk bar: "n selected", Clear, Delete | `renderer/history-list.js` | keep |  |  |  |
| LIB-13 | Delete question for one or many: goes to Recently Deleted for 30 days, names what is hidden by the filter, says Chat answers keep quoted words | `renderer/delete-question-helpers.js`, `renderer/history-delete.js` | keep |  |  |  |
| LIB-14 | Delete results: "Moved n recordings to Recently Deleted", partial ("Deleted x of n"), and failures by cause (file open elsewhere, disk full, list busy, outcome unknown) | `renderer/history-list.js`, `renderer/delete-failure-helpers.js` | keep |  |  |  |
| LIB-15 | After a delete the focus goes to the row that took its place | `renderer/history-list.js`, `renderer/history-detail.js` | keep |  |  |  |
| LIB-16 | Rename failure messages, including "could not check whether … was renamed" | `renderer/delete-failure-helpers.js` | keep |  |  |  |
| LIB-17 | "Needs attention" block at the top: count and rows, hidden when there is nothing | `renderer/history-attention.js`, `renderer/attention-helpers.js` | keep |  |  |  |
| LIB-18 | Attention: interrupted recordings with Recover / Retry, and why one cannot be recovered now | `renderer/history-attention.js`, `renderer/attention-helpers.js` | keep |  |  |  |
| LIB-19 | Attention: recordings whose saved file is missing, with "Save again" | `renderer/history-attention.js`, `renderer/attention-helpers.js` | keep |  |  |  |
| LIB-20 | Attention: recordings that cannot be read (newer version, permission), folders with audio but no index, saved without desktop audio, original audio kept | `renderer/attention-helpers.js` | keep |  |  |  |
| LIB-21 | Attention: damaged list of recordings, how many can be read, where the copy is, earlier copies and their size | `renderer/attention-helpers.js` | keep |  |  |  |
| LIB-22 | Attention: left-out audio files (empty, long name, bad characters, same name as another), recordings with no audio file, files that match nothing, folder could not be checked | `renderer/attention-helpers.js` | keep |  |  |  |
| LIB-23 | Attention: "Open data folder" and link to Recently Deleted | `renderer/history-attention.js`, `renderer/recently-deleted.js` | keep |  |  |  |
| LIB-24 | Entry to Recently Deleted from the Library | `renderer/recently-deleted.js` | keep |  |  |  |
| LIB-25 | **Work in the page.** Rows are updated in place while a job runs, so a press is not lost; menus close when their row moves | `renderer/recording-rows.js` | keep |  |  |  |
| LIB-26 | **Work in the page.** The list is read again after queue changes, and finished recordings are fetched ahead | `renderer/history-list.js`, `renderer/activity-list.js` | keep |  |  |  |

## One recording

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| ONE-01 | Nothing selected: logo and "Select a recording to view it" | `renderer/recording-view.js` | keep |  |  |  |
| ONE-02 | **Work in the page.** One view, shown on Record or Library; moving between them keeps focus, typed text, open panels and sound | `renderer/recording-view.js` | keep |  |  |  |
| ONE-03 | Loading states: "Loading transcript…", "Couldn't load this recording" + Try again, "no longer in Library", Cancel while a job runs | `renderer/history-detail.js`, `renderer/summary-ui-helpers.js` | keep |  |  |  |
| ONE-04 | Title; pencil or menu "Rename": Enter, the Rename button or leaving the field saves, Escape cancels; 120 characters; files keep their names | `renderer/history-detail.js` | keep |  |  |  |
| ONE-05 | Facts under the title (date, length, language and so on); lengths read aloud in words | `renderer/recording-facts.js`, `renderer/recording-facts-helpers.js` | keep |  |  |  |
| ONE-06 | "Transcript …" button: panel with engine, model, revision, processor; "More details" (asked and detected language, device, precision, build, custom vocabulary) | `renderer/recording-facts.js`, `renderer/recording-facts-helpers.js` | keep |  |  |  |
| ONE-07 | "Summary …" button: panel with model, tag, format, style, language, time | `renderer/recording-facts.js`, `renderer/recording-facts-helpers.js` | keep |  |  |  |
| ONE-08 | Tag button: set or clear; failure messages | `renderer/history-tags.js` | keep |  |  |  |
| ONE-09 | Report line under summaries and answers: "Written by AI…" and "Report" (never copied or exported); for an appointment it adds "For health questions, ask your doctor." | `renderer/problem-report.js` | keep |  |  |  |
| ONE-10 | Audio player: play/pause, current and total time, position slider (arrows 5 s, Page keys 30 s, Home, End), spoken position for screen readers | `renderer/audio-player.js`, `renderer/audio-player-helpers.js` | keep |  |  |  |
| ONE-11 | Volume slider | `renderer/audio-player.js` | keep |  |  |  |
| ONE-12 | Playback speed list; holds for all recordings until the app closes (session only) | `renderer/audio-player.js`, `renderer/audio-player-helpers.js` | keep |  |  |  |
| ONE-13 | Audio errors: cannot be played, missing or damaged file, stopped unexpectedly; "Try again" loads at the same place | `renderer/audio-player.js`, `renderer/audio-player-helpers.js` | keep |  |  |  |
| ONE-14 | Sound goes on across pages; it pauses when Recently Deleted covers the view | `renderer/recording-view.js`, `renderer/recently-deleted.js` | keep |  |  |  |
| ONE-15 | Tabs Transcript and Summary; arrow keys move between them | `renderer/history-detail.js` | keep |  |  |  |
| ONE-16 | Transcript with time chips; a press plays from there; file header not shown; only near lines are laid out so long ones stay fast | `renderer/history-detail.js`, `renderer/transcript-header-helpers.js` | keep |  |  |  |
| ONE-17 | Speaker labels with a stable colour per speaker; a press on a name opens the speakers panel | `renderer/speaker-color-helpers.js`, `renderer/history-speakers.js` | keep |  |  |  |
| ONE-18 | The spoken segment is marked and followed; following stops on scroll, selection, name editing or keyboard focus; "Follow playback" returns to it | `renderer/transcript-follow.js`, `renderer/transcript-follow-helpers.js` | keep |  |  |  |
| ONE-19 | Previous / Next segment buttons and Alt+Up / Alt+Down | `renderer/transcript-follow.js` | keep |  |  |  |
| ONE-20 | A jump from a search hit or Chat citation highlights the line and plays there | `renderer/history-detail.js`, `renderer/history-search-helpers.js` | keep |  |  |  |
| ONE-21 | "No speech found." and "Couldn't read part of the recording, some words may be missing" | `renderer/history-speakers.js`, `renderer/recording-facts.js` | keep |  |  |  |
| ONE-22 | Note of a recording that the app ended by itself: reason shown instead of a transcript; Copy, export, Summary and Chat wait | `renderer/transcript-header-helpers.js` | keep |  |  |  |
| ONE-23 | No transcript yet: the place says why (waiting, transcribing, not set up, needs repair, downloading, checking, unavailable) with one button | `renderer/summary-ui-helpers.js`, `renderer/history-detail.js` | keep |  |  |  |
| ONE-24 | A transcript finished during a recording waits behind "Show transcript" | `renderer/history-detail.js`, `renderer/recording-view.js` | keep |  |  |  |
| ONE-25 | Failed or unfinished new transcription over a kept transcript: box with reason, what Retry uses, Details, Retry | `renderer/history-detail.js`, `renderer/transcription-retry-helpers.js` | keep |  |  |  |
| ONE-26 | Retry / Transcribe button with a note on the engine, model, language, processor, and what is left out | `renderer/history-detail.js`, `renderer/transcription-retry-helpers.js` | keep |  |  |  |
| ONE-27 | Question "Replace this transcript?" when names or text edits would be lost: Cancel, Save a copy first, Replace transcript | `renderer/transcription-retry-helpers.js` | keep |  |  |  |
| ONE-28 | Transcription result messages: completed, with speakers, speaker step failed, errors by cause (named recording when not open) | `renderer/history-detail.js`, `renderer/transcription-error-helpers.js` | keep |  |  |  |
| ONE-29 | "This may not be <language>" notice with Retranscribe… and Dismiss | `renderer/language-doubt.js` | keep |  |  |  |
| ONE-30 | Speaker notice above the transcript: why there are no labels, with a way to set up or check Speaker Identification | `renderer/history-detail.js`, `renderer/history-detail-helpers.js` | keep |  |  |  |
| ONE-31 | Button "n speakers" opens the panel: a row per speaker with unnamed count, sample quote and time | `renderer/history-speakers.js` | keep |  |  |  |
| ONE-32 | Play a voice sample (speed 1×, returns to the recording's place); unavailable without audio | `renderer/history-speakers.js`, `renderer/audio-player.js` | keep |  |  |  |
| ONE-33 | Name a speaker: saves on Enter, leaving the field or closing; first Escape takes back typing, the next closes; names update text, search, Chat, summaries, exports | `renderer/history-speakers.js`, `renderer/speaker-label-helpers.js` | keep |  |  |  |
| ONE-34 | Names that could not be saved are kept and named in a message; never dropped silently | `renderer/history-speakers.js`, `renderer/speaker-label-helpers.js` | keep |  |  |  |
| ONE-35 | Copy transcript ("Copied" / could not be copied) | `renderer/history-detail.js` | keep |  |  |  |
| ONE-36 | "Ask in Chat" | `renderer/chat-workspace.js` | keep |  |  |  |
| ONE-37 | "⋯" menu: Rename, tag, Export transcript…, Save summary…, Regenerate summary, Delete recording (in narrow panes also speakers and Open in Library); arrow keys, Escape | `renderer/recording-menu.js` | keep |  |  |  |
| ONE-38 | "Open in Library" on the Record page | `renderer/recording-view.js` | keep |  |  |  |
| ONE-39 | Escape closes what is open inside first, then an error message, then the recording | `renderer/recording-view.js` | keep |  |  |  |
| ONE-40 | Export window: format (Markdown, text, JSON, SubRip, WebVTT) with a description each; default from Settings | `renderer/transcript-export.js`, `renderer/subtitle-export-helpers.js` | keep |  |  |  |
| ONE-41 | Export options: timestamps, speaker labels, WebVTT voice tags | `renderer/transcript-export.js` | keep |  |  |  |
| ONE-42 | Export subtitles without or with stale timings: reason and "Retranscribe" from the window | `renderer/transcript-export.js`, `renderer/subtitle-export-helpers.js` | keep |  |  |  |
| ONE-43 | Export states: Saving…, saved to <file>, refused (empty, cannot load, cannot write), Cancel and Escape | `renderer/transcript-export.js` | keep |  |  |  |
| ONE-44 | Delete from the open recording (same question and messages as in the list) | `renderer/history-detail.js`, `renderer/history-delete.js` | keep |  |  |  |

## Summary

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| SUM-01 | Tab states: "No summary yet" with the reason (not set up, needs repair, no graphics card or Apple Silicon, downloading, checking, needs a transcript, waiting for transcription) and one button | `renderer/history-detail-helpers.js`, `renderer/summary-ui-helpers.js`, `renderer/home-prompts.js` | keep |  |  |  |
| SUM-02 | "Generate summary" / "Regenerate summary" button, disabled with the reason | `renderer/summary-ui.js` | keep |  |  |  |
| SUM-03 | Prepare summary window: names the recording; Cancel, Escape, outside press; focus returns | `renderer/summary-ui.js` | keep |  |  |  |
| SUM-04 | Model choice (installed models), "Manage models", chat-only and "main model not available" notes | `renderer/summary-ui.js` | keep |  |  |  |
| SUM-05 | Summary language ("Same as the recording" or a code) with notes: replaces the old one, transcript unchanged, model weaker in this language, "Use <model>" / "Browse models" | `renderer/summary-ui.js`, `renderer/summary-language-helpers.js` | keep |  |  |  |
| SUM-06 | Optional speaker names inside the window, saved before the summary ("Saving speaker names…", failure) | `renderer/summary-ui.js` | keep |  |  |  |
| SUM-07 | Summary format: one of 11 tags, with a preview of its sections | `renderer/summary-ui.js`, `renderer/tag-helpers.js` | keep |  |  |  |
| SUM-08 | Running: "Making summary…" / "Writing summary in <language>…" with progress; one summary at a time | `renderer/summary-ui.js` | keep |  |  |  |
| SUM-09 | Cancel a running summary; "Summary canceled. Your transcript is unchanged." | `renderer/summary-ui.js`, `renderer/history-detail-helpers.js` | keep |  |  |  |
| SUM-10 | Finished: "Summary ready."; created but not shown | `renderer/summary-ui.js` | keep |  |  |  |
| SUM-11 | Failures by cause with Details (error type, tokens, context size, model, runtime), "Open AI Add-ons" / "Repair in Settings"; named recording when not open | `renderer/summary-ui.js`, `renderer/summary-ui-helpers.js` | keep |  |  |  |
| SUM-12 | Summary shown as formatted text; head lines not repeated; only safe markup | `renderer/markdown-render-helpers.js`, `renderer/summary-header-helpers.js` | keep |  |  |  |
| SUM-13 | Times in a summary are buttons that play from there | `renderer/history-search-helpers.js`, `renderer/summary-ui.js` | keep |  |  |  |
| SUM-14 | Note when parts may not be in the asked language | `renderer/summary-ui.js`, `renderer/summary-language-helpers.js` | keep |  |  |  |
| SUM-15 | Banner when the tag or speaker names changed after the summary, or the transcript changed ("Regenerate") | `renderer/history-tags.js`, `renderer/summary-ui.js` | keep |  |  |  |
| SUM-16 | Copy summary ("Copied" / failure) | `renderer/summary-ui.js` | keep |  |  |  |
| SUM-17 | Save summary… to a Markdown file; messages | `renderer/summary-ui.js` | keep |  |  |  |
| SUM-18 | Code blocks and snippets have a Copy button | `renderer/markdown-render-helpers.js` | keep |  |  |  |

## Chat

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| CHAT-01 | Chat list on the left: New chat, filter box, dated groups (Today, Yesterday, Previous 7 days, Older); empty and "No matching chats" | `renderer/chat-view.js`, `renderer/chat-helpers.js` | keep |  |  |  |
| CHAT-02 | Chats could not be loaded or refreshed | `renderer/chat-view.js`, `renderer/chat-workspace.js` | keep |  |  |  |
| CHAT-03 | Rename a chat in place (Escape cancels; failure) | `renderer/chat-view.js` | keep |  |  |  |
| CHAT-04 | Delete a chat with a question "cannot be undone"; failure | `renderer/chat-workspace.js` | keep |  |  |  |
| CHAT-05 | Hide / show the chat list; in narrow windows it is a drawer with a scrim, Escape, Tab kept inside, focus returns | `renderer/chat-view.js`, `renderer/chat-workspace.js` | keep |  |  |  |
| CHAT-06 | Header: chat title, searched scope, model state pill (Not loaded, Loading, loaded, Unloading, Still unloading) | `renderer/chat-view.js`, `renderer/chat-helpers.js` | keep |  |  |  |
| CHAT-07 | Unload model button and its result messages | `renderer/chat-view.js`, `renderer/chat-helpers.js` | keep |  |  |  |
| CHAT-08 | Not set up / needs graphics card / needs Mac chip / downloading / needs repair card, with Set up or Repair, Search Library, Dismiss | `renderer/chat-view.js`, `renderer/history-detail-helpers.js` | keep |  |  |  |
| CHAT-09 | Empty states: "Ask about your recordings", "No recordings yet" with Import / Record / Use General chat | `renderer/chat-view.js` | keep |  |  |  |
| CHAT-10 | Starter questions (different for one recording, many, general) | `renderer/chat-view.js`, `renderer/chat-helpers.js` | keep |  |  |  |
| CHAT-11 | One new chat at a time keeps its typed text, scope and model until used (session only) | `renderer/chat-workspace.js` | keep |  |  |  |
| CHAT-12 | Question box: grows with text, Enter sends, Shift+Enter new line, input-method composing never sends; hint line | `renderer/chat-workspace.js` | keep |  |  |  |
| CHAT-13 | Question too long: refused and text kept | `renderer/chat-workspace.js` | keep |  |  |  |
| CHAT-14 | Send becomes Stop; a held Enter does not stop; "Answer stopped." | `renderer/chat-workspace.js`, `renderer/chat-view.js` | keep |  |  |  |
| CHAT-15 | Progress line: Searching your transcripts…, Thinking on this computer…, loading model, waiting for other work | `renderer/chat-workspace.js` | keep |  |  |  |
| CHAT-16 | Answer appears piece by piece; formatted text with safe markup; tick boxes shown as marks | `renderer/chat-view.js`, `renderer/markdown-render-helpers.js` | keep |  |  |  |
| CHAT-17 | Citations: links in the text and a "Sources" / "Sources checked" list; a press opens the recording at that time or its summary | `renderer/chat-view.js`, `renderer/markdown-render-helpers.js`, `renderer/chat-helpers.js` | keep |  |  |  |
| CHAT-18 | Copy answer ("Copied", "Clipboard unavailable", failure) | `renderer/chat-view.js` | keep |  |  |  |
| CHAT-19 | "Report" and "Written by AI" under answers | `renderer/chat-view.js`, `renderer/problem-report.js` | keep |  |  |  |
| CHAT-20 | Notices: no matching passages, dates in the question ("Search without this period", "Search everything"), filter ("Search all recordings", "Reset filters"), "Ask without recordings", Retry | `renderer/chat-helpers.js`, `renderer/chat-view.js` | keep |  |  |  |
| CHAT-21 | Notices: cut off at length limit, sources not verified, part of answer left out, not enough information | `renderer/chat-helpers.js` | keep |  |  |  |
| CHAT-22 | Notes on language: model best in English, recordings in another language; "Read 2 of 7 recordings" | `renderer/chat-helpers.js` | keep |  |  |  |
| CHAT-23 | Errors: chat too long, too much text, model software failed, out of disk, file errors, setup running, no graphics card | `renderer/chat-helpers.js`, `renderer/chat-workspace.js` | keep |  |  |  |
| CHAT-24 | Scope button and window: All recordings, Select recordings, No recordings (general chat) | `renderer/chat-workspace.js` | keep |  |  |  |
| CHAT-25 | Scope: pick recordings with a filter box; chosen but deleted or "not available right now" rows with Remove | `renderer/chat-workspace.js` | keep |  |  |  |
| CHAT-26 | Scope: tag filter (used tags / all 11), From and To dates, Reset filters, Apply scope; Escape and outside press close; failure keeps the old scope | `renderer/chat-workspace.js` | keep |  |  |  |
| CHAT-27 | Model for this chat (list or label) and "Manage models" | `renderer/chat-workspace.js`, `renderer/ai-addon-settings.js` | keep |  |  |  |
| CHAT-28 | "Ask in Chat" from a recording opens a new chat limited to it; failure message | `renderer/chat-workspace.js` | keep |  |  |  |
| CHAT-29 | Screen readers hear one finished answer or notice, never the pieces; failures and stops are said as messages | `renderer/chat-view.js` | keep |  |  |  |

## Import

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| IMP-01 | Import opens the system file picker (WAV, MP3, Opus, M4A, MP4, MOV, M4V, MKV, WebM, AVI); cancel returns the focus | `renderer/audio-import.js`, `main/audio-import-service.js` | keep |  |  |  |
| IMP-02 | Window: file name, promise that the original stays untouched (other words for video) | `renderer/audio-import.js`, `renderer/audio-import-helpers.js` | keep |  |  |  |
| IMP-03 | Optional tag and optional language (folded) | `renderer/audio-import.js` | keep |  |  |  |
| IMP-04 | Transcription state in the window: checking, being set up or removed, needs repair, device unavailable, unavailable, not set up (words say where to fix) | `renderer/audio-import.js` | keep |  |  |  |
| IMP-05 | "Set up / Repair <language> · <size>" inside the window; the import waits until ready | `renderer/audio-import.js`, `renderer/language-model-setup.js` | keep |  |  |  |
| IMP-06 | Buttons: Import and transcribe, Cancel, Close; Escape | `renderer/audio-import.js` | keep |  |  |  |
| IMP-07 | Progress: Preparing audio, amount done of total (never above 99 %), "Saving to Library…" (cannot cancel then) | `renderer/audio-import.js`, `renderer/audio-import-helpers.js` | keep |  |  |  |
| IMP-08 | Canceling import… waits for cleanup; "Import canceled." | `renderer/audio-import.js` | keep |  |  |  |
| IMP-09 | Done: "Imported into Library" with queued / not started; buttons Open recording, Import another, Done | `renderer/audio-import.js` | keep |  |  |  |
| IMP-10 | Later states in the same window: transcript ready, waiting, did not finish | `renderer/audio-import.js` | keep |  |  |  |
| IMP-11 | Several audio tracks: only the first is imported (warning before and after) | `renderer/audio-import-helpers.js` | keep |  |  |  |
| IMP-12 | Refusals: unreadable, no audio track, unsupported type, no space, too long, bad sample rate, too large, stalled, file changed, already importing, reader cannot start; "Try again" / "Choose another file" | `renderer/audio-import.js`, `renderer/audio-import-helpers.js`, `main/audio-import/limits.js` | keep |  |  |  |

## Transcribe again

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| RETR-01 | "Retranscribe" / "Transcribe anyway" / "Choose another model" buttons where a transcript is doubtful, failed or partial | `renderer/retranscribe-buttons.js` | keep |  |  |  |
| RETR-02 | Window: recording name, language list, model list with size, "Recommended", accuracy warning; Escape and Cancel | `renderer/retranscribe-window.js`, `renderer/retranscribe-helpers.js` | keep |  |  |  |
| RETR-03 | Warnings: partial audio loses words, speaker names not available or less accurate with this model or language | `renderer/retranscribe-helpers.js` | keep |  |  |  |
| RETR-04 | Model not installed: download inside the window ("You can close this window while it downloads"), Stop download, ready or failed | `renderer/retranscribe-window.js` | keep |  |  |  |
| RETR-05 | Start: "Starting…", closes when queued, stays with the reason when refused; "Keep current transcript" / Close | `renderer/retranscribe-window.js` | keep |  |  |  |
| RETR-06 | Same "Replace this transcript?" question when work would be lost | `renderer/retranscribe-window.js`, `renderer/transcription-retry-helpers.js` | keep |  |  |  |
| RETR-07 | The choice counts for this recording only and changes no setting | `renderer/retranscribe-window.js` | keep |  |  |  |

## Recently Deleted

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| DEL-01 | Page opened from Library or Settings, with "Back to Library" / "Back to Settings" | `renderer/recently-deleted.js` | keep |  |  |  |
| DEL-02 | Heading line: kept 30 days, how much storage it uses | `renderer/recently-deleted-helpers.js` | keep |  |  |  |
| DEL-03 | Loading, could not be read (Retry), empty ("Nothing in Recently Deleted") | `renderer/recently-deleted.js`, `renderer/recently-deleted-helpers.js` | keep |  |  |  |
| DEL-04 | Row: title, when recorded, days left ("Less than 1 day left", "Due to be deleted"), size | `renderer/recently-deleted-helpers.js` | keep |  |  |  |
| DEL-05 | Restore: message, also when files were renamed or the recording got a new ID | `renderer/recently-deleted.js`, `renderer/recently-deleted-helpers.js` | keep |  |  |  |
| DEL-06 | "Delete now" with a question "cannot be undone" | `renderer/recently-deleted.js` | keep |  |  |  |
| DEL-07 | "Delete all" with a question naming the count; unreadable ones stay | `renderer/recently-deleted.js` | keep |  |  |  |
| DEL-08 | Results: deleted, files still in use removed later, some failed and why, outcome unknown | `renderer/recently-deleted-helpers.js` | keep |  |  |  |
| DEL-09 | Line for entries that cannot be read (kept) | `renderer/recently-deleted-helpers.js` | keep |  |  |  |
| DEL-10 | A search or link to a deleted recording says it is in Recently Deleted | `renderer/recently-deleted-helpers.js` | keep |  |  |  |
| DEL-11 | Focus after an action goes to the next row or the heading | `renderer/recently-deleted.js` | keep |  |  |  |

## Settings: general and page

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| SGEN-01 | Settings has a list of areas; only one shows at a time; the last one is remembered for the session only | `renderer/settings-areas.js` | keep |  |  |  |
| SGEN-02 | Area links show a warning triangle or download share, also in words for screen readers | `renderer/settings-areas.js`, `renderer/settings-areas-helpers.js` | keep |  |  |  |
| SGEN-03 | A jump from elsewhere opens the area, unfolds, scrolls, focuses with an outline; never lands on Cancel or Remove | `renderer/settings-areas.js` | keep |  |  |  |
| SGEN-04 | Appearance: System, Light, Dark; failure says it resets at restart | `renderer/appearance.js` | keep |  |  |  |
| SGEN-05 | Notifications: "Notify when tasks finish" (on by default) | `renderer/work-notices.js` | keep |  |  |  |
| SGEN-06 | Start-up: "Run setup again" | `renderer/index.html`, `renderer/onboarding-wizard.js` | keep |  |  |  |

## Settings: transcription

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| STR-01 | Line for each chosen language with its model, state words, size and actions; "Preferred" mark; empty: "Add a language to get started." | `renderer/language-page.js`, `renderer/language-page-helpers.js` | keep |  |  |  |
| STR-02 | Sentence on what new recordings default to (preferred language or Auto-detect, and what Auto-detect cannot cover) | `renderer/language-page-helpers.js` | keep |  |  |  |
| STR-03 | "Add language" window with search, Enter picks, "No languages found" | `renderer/language-page.js` | keep |  |  |  |
| STR-04 | "Set as preferred" | `renderer/language-page.js` | keep |  |  |  |
| STR-05 | "Remove language" with a question about its model, shared files and what stays; refused while the model is in use or recording | `renderer/language-page.js`, `renderer/language-page-helpers.js` | keep |  |  |  |
| STR-06 | Removing a language whose model downloads offers to stop it | `renderer/language-page.js` | keep |  |  |  |
| STR-07 | "Recording language" box (only where "preferred" does not decide), with hints per engine | `renderer/language-page.js`, `renderer/settings-tab.js` | keep |  |  |  |
| STR-08 | "Use another model" and "Recommended" per language; accuracy warning | `renderer/language-page.js`, `renderer/language-model-helpers.js` | keep |  |  |  |
| STR-09 | "All models" fold: every model with Used for … | `renderer/language-page.js` | keep |  |  |  |
| STR-10 | Model states: Checking, Can't run here, Could not check, Waiting, Downloading %, Removing, Download failed, Not enough space, Needs repair, Installed, In use, Not downloaded, Paused | `renderer/language-model-row-helpers.js`, `renderer/language-page.js` | keep |  |  |  |
| STR-11 | Model actions: Download, Pause, Resume, Cancel, Check setup, Repair, Try again, Remove (with question) | `renderer/language-model-row-helpers.js`, `renderer/language-page.js` | keep |  |  |  |
| STR-12 | Remove partial download (next one starts over) | `renderer/language-page.js` | keep |  |  |  |
| STR-13 | Details of a model: source, licence, size, runs on, storage used, languages | `renderer/language-page.js`, `renderer/download-facts.js` | keep |  |  |  |
| STR-14 | Parakeet: run on CPU (int8) or NVIDIA graphics card; moving needs the extra download | `renderer/language-page.js`, `renderer/transcription-engine-settings.js` | keep |  |  |  |
| STR-15 | Qwen3-ASR: 0.6B / 1.7B with memory advice and "slows other apps" / "not enough memory" | `renderer/transcription-engine-helpers.js` | keep |  |  |  |
| STR-16 | Qwen3-ASR custom vocabulary box with character limit; saved on this computer | `renderer/language-page.js` | keep |  |  |  |
| STR-17 | Repair asks before a repair that downloads again, with size; Parakeet v3 removal messages | `renderer/transcription-engine-settings.js`, `renderer/transcription-engine-helpers.js` | keep |  |  |  |
| STR-18 | Note on leftover Parakeet v2 files and their size | `renderer/transcription-engine-helpers.js` | merge (decided): into one line for files of old versions, with their size and one Remove button. |  |  |  |
| STR-19 | Progress per model: bytes, percent, speed, "continuing from", restarted | `renderer/language-page.js`, `renderer/formatters.js` | keep |  |  |  |
| STR-20 | Failures as sentences with Details and Dismiss; focus kept | `renderer/transcription-error-helpers.js`, `renderer/language-page.js` | keep |  |  |  |
| STR-21 | Microsoft Store: no Qwen3-ASR and fewer languages | `renderer/language-model-helpers.js`, `renderer/transcription-engine-helpers.js` | keep |  |  |  |
| STR-22 | **Work in the page.** modelSetupRunner: sets up several models one after another, goes on after one failure or cancel | `renderer/language-model-setup.js` | keep |  |  |  |
| STR-23 | **Work in the page.** Converts settings of earlier versions into language choices once, and fills "Your languages" from past recordings and the system languages | `renderer/app.js`, `renderer/language-choice-helpers.js`, `renderer/recording-language-helpers.js` | keep |  |  |  |
| STR-24 | **Work in the page.** Engine statuses are read at start and after changes; a saved choice that is not offered in this build is ignored but kept | `renderer/transcription-engine-settings.js`, `renderer/language-choice-helpers.js` | keep |  |  |  |

## Settings: recording and export

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| SRE-01 | What to record by default: both, microphone only, desktop only | `renderer/settings-tab.js`, `renderer/settings-preferences-helpers.js` | keep |  |  |  |
| SRE-02 | Default export format | `renderer/settings-tab.js` | keep |  |  |  |
| SRE-03 | Include timestamps / speaker labels by default | `renderer/settings-tab.js` | keep |  |  |  |

## Settings: GPU acceleration

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| SGPU-01 | Badge and text: Checking, GPU ready, Partial, Setup needed, CPU only, Unsupported, driver update needed, Could not check | `renderer/gpu-settings.js`, `renderer/gpu-status-helpers.js`, `renderer/gpu-settings-helpers.js` | keep |  |  |  |
| SGPU-02 | macOS: Apple Silicon built in (framework, chip, status); Intel Mac: Apple Silicon required | `renderer/gpu-settings.js`, `renderer/gpu-status-helpers.js` | keep |  |  |  |
| SGPU-03 | Windows and Linux: card name, driver, CUDA rows | `renderer/gpu-settings.js` | keep |  |  |  |
| SGPU-04 | Linux guidance text by case (no card, too old card, old driver, per feature) | `renderer/gpu-settings-helpers.js`, `renderer/gpu-status-helpers.js` | keep |  |  |  |
| SGPU-05 | Per-feature list: Recording and CPU transcription, Speaker Identification, Summaries & Chat, Parakeet GPU, each ready or what is missing | `renderer/gpu-status-helpers.js` | keep |  |  |  |
| SGPU-06 | Guidance with download links (drivers, CUDA 13, cuDNN 9) | `renderer/gpu-status-helpers.js`, `renderer/gpu-settings.js` | keep |  |  |  |
| SGPU-07 | Microsoft Store panel: components found (driver, Toolkit, cuDNN) | `renderer/gpu-status-helpers.js` | keep |  |  |  |
| SGPU-08 | Re-check button ("Could not re-check" with Details) | `renderer/gpu-settings.js` | keep |  |  |  |
| SGPU-09 | "Uninstall GPU libraries" (older AvaNevis CUDA 12 runtime) with a question and result messages | `renderer/gpu-settings.js` | merge (decided): into one line for files of old versions, with their size and one Remove button. |  |  |  |
| SGPU-10 | **Work in the page.** One GPU check runs at start, shared with Settings, and feeds banners and the set-up | `renderer/gpu-settings.js` | keep |  |  |  |

## Settings: AI add-ons

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| SAI-01 | Status badge of the area and "Retry" when the add-ons cannot be read | `renderer/ai-addon-settings.js` | keep |  |  |  |
| SAI-02 | Speaker Identification card: status, footprint (size, hardware, saved data), progress | `renderer/ai-addon-settings.js`, `renderer/ai-addon-ui-helpers.js` | keep |  |  |  |
| SAI-03 | Set up Speaker Identification (question with size, source, licence) | `renderer/ai-addon-settings.js`, `renderer/ai-addon-ui-helpers.js` | keep |  |  |  |
| SAI-04 | Cancel download / Pause / Resume | `renderer/ai-addon-settings.js` | keep |  |  |  |
| SAI-05 | Check setup; Disable and remove… (question) | `renderer/ai-addon-settings.js` | keep |  |  |  |
| SAI-06 | Speaker Identification graphics guidance and "not supported" forms | `renderer/ai-addon-settings.js`, `renderer/ai-addon-error-helpers.js` | keep |  |  |  |
| SAI-07 | Summaries & Chat card: status, footprint, notes on pause/resume and that models can be wrong | `renderer/ai-addon-settings.js` | keep |  |  |  |
| SAI-08 | Card buttons: Set up, Cancel download, Check setup, Disable and remove… (they act on the main model) | `renderer/ai-addon-settings.js` | merge (decided): the model list below offers the same actions per model. |  |  |  |
| SAI-09 | Summary style: Concise, Balanced, Detailed, Action items | `renderer/ai-addon-settings.js` | keep |  |  |  |
| SAI-10 | Summary language default | `renderer/ai-addon-settings.js`, `renderer/summary-language-helpers.js` | keep |  |  |  |
| SAI-11 | Models that need you or are downloading stand first | `renderer/summary-model-library.js` | keep |  |  |  |
| SAI-12 | Model library: groups Compact, Balanced, Large; in progress, available, needs more memory | `renderer/summary-model-library.js` | keep |  |  |  |
| SAI-13 | Model card: name, size, memory advice, fit (Fits, Likely, Tight, Needs memory), language notes, Main, In memory | `renderer/summary-model-library.js` | keep |  |  |  |
| SAI-14 | Card details: host, licence, model card link, download facts | `renderer/summary-model-library.js` | keep |  |  |  |
| SAI-15 | Download (question with size and free space), Pause, Resume, Retry, Remove partial download | `renderer/summary-model-library.js` | keep |  |  |  |
| SAI-16 | Use as main model; Check setup; Repair; Free memory; Remove model / Retry removal (pick a new main model) | `renderer/summary-model-library.js` | keep |  |  |  |
| SAI-17 | Question "Unload model in memory?" before setup when another is loaded | `renderer/summary-model-library.js` | keep |  |  |  |
| SAI-18 | System check: memory, graphics memory, disk; "Check this computer" and failure | `renderer/summary-model-library.js` | keep |  |  |  |
| SAI-19 | Storage used by models and shared files | `renderer/summary-model-library.js` | keep |  |  |  |
| SAI-20 | Card states: Setup failed, Paused, Checking, Installing, Removal incomplete, Needs repair, Needs attention | `renderer/summary-model-library.js` | keep |  |  |  |
| SAI-21 | Retired models: "no longer recommended / suggested replacement", "was replaced by", Remove only | `renderer/summary-model-library.js`, `renderer/ai-addon-ui-helpers.js` | merge (decided): into one line for files of old versions, with their size and one Remove button. The notices go. |  |  |  |
| SAI-22 | Download Log: technical lines of add-on downloads | `renderer/ai-addon-settings.js` | merge (decided): into the Recorder & Transcriber Log, one place for technical text. |  |  |  |
| SAI-23 | Upgrade card "Upgrade from CUDA 12 to CUDA 13": what is removed and downloaded, sizes, what to expect | `renderer/cuda-migration.js`, `renderer/cuda-migration-helpers.js` | drop (decided) |  |  |  |
| SAI-24 | Upgrade blockers (recording, transcription, summary, Chat, setup running; computer not suitable; Store) | `renderer/cuda-migration-helpers.js` | drop (decided) |  |  |  |
| SAI-25 | Upgrade run: steps, progress bar, cancel after current step, retry, dismiss, outcomes, announcements | `renderer/cuda-migration.js`, `renderer/cuda-migration-helpers.js` | drop (decided) |  |  |  |
| SAI-26 | Start-up removal of retired Whisper files and the Linux CUDA 12 leftovers | `main/startup-cleanup.js` | drop (decided) |  |  |  |

## Settings: storage and data

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| SSTO-01 | Usage by group: recordings, Recently Deleted, chat history, search index, AI models, model cache, temporary files; total; Calculating / Could not be read | `renderer/storage-settings.js`, `renderer/settings-preferences-helpers.js` | keep |  |  |  |
| SSTO-02 | Refresh button; usage is read again when Settings opens | `renderer/storage-settings.js`, `renderer/navigation.js` | keep |  |  |  |
| SSTO-03 | Lines on network use (direct or store wording), who can read the files, backup tools | `renderer/settings-network-notes.js`, `renderer/settings-network-notes-helpers.js` | keep |  |  |  |
| SSTO-04 | Open data folder; failures | `renderer/storage-settings.js` | keep |  |  |  |
| SSTO-05 | Clear temporary files (question; freed amount, nothing to clear, refused while busy, partly failed) | `renderer/storage-settings.js` | keep |  |  |  |
| SSTO-06 | Export data as ZIP: warning that it is not encrypted, what is in and out | `renderer/storage-settings.js` | keep |  |  |  |
| SSTO-07 | Export progress: scanning, archiving with count and file, finalizing; Cancel export; Escape | `renderer/storage-settings.js` | keep |  |  |  |
| SSTO-08 | Export result: files, size, place; warnings list; canceled; failed by cause | `renderer/storage-settings.js` | keep |  |  |  |
| SSTO-09 | Old Whisper models list with Remove and a question | `renderer/storage-settings.js` | drop (decided) |  |  |  |

## Settings: keyboard shortcuts

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| SKEY-01 | Table of all shortcuts, with Command on macOS and Ctrl elsewhere, and a note that they work while the window is active | `renderer/navigation.js`, `renderer/keyboard-shortcut-helpers.js` | keep |  |  |  |

## Settings: updates

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| SUPD-01 | Badge, current version, update method, last checked ("just now", "Never") | `renderer/update-ui.js`, `renderer/update-notification-helpers.js` | keep |  |  |  |
| SUPD-02 | Check for updates / Download / Restart to update / Retry button by state; "View releases on GitHub" | `renderer/update-ui.js` | keep |  |  |  |
| SUPD-03 | Download progress bar with percent, bytes, speed | `renderer/update-ui.js` | keep |  |  |  |
| SUPD-04 | "Check for updates automatically" switch (on by default) | `renderer/update-settings-switches.js` | keep |  |  |  |
| SUPD-05 | "Download updates automatically" switch (off by default; off and locked when checks are off) | `renderer/update-ui.js`, `renderer/update-settings-switches.js` | keep |  |  |  |
| SUPD-06 | Saving a switch fails: own sentence, both switches back | `renderer/update-settings-switches.js` | keep |  |  |  |
| SUPD-07 | Store, macOS manual (.dmg), Linux package and development forms of the panel | `renderer/update-notification-helpers.js` | keep |  |  |  |

## Settings: about

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| SABT-01 | App, Electron and Python versions | `renderer/settings-tab.js`, `renderer/index.html` | merge (decided): the Electron row goes with Electron; show the new window's version in its place if wanted. |  |  |  |
| SABT-02 | Support address: mail link and Copy ("Copied" / "Copy failed") | `renderer/settings-tab.js` | keep |  |  |  |
| SABT-03 | Privacy policy link | `renderer/index.html` | keep |  |  |  |
| SABT-04 | Credits for models and libraries, with links; Qwen3-ASR left out in the Store | `renderer/index.html`, `renderer/settings-tab.js` | keep |  |  |  |
| SABT-05 | "Open third-party notices" (failure message) | `renderer/settings-tab.js`, `renderer/download-facts.js` | keep |  |  |  |

## Downloads

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| DL-01 | Header pill: hidden when nothing runs; label, percent and bar; "n downloads failed"; spoken label | `renderer/downloads-indicator.js`, `renderer/downloads-indicator-helpers.js` | keep |  |  |  |
| DL-02 | Popover list "Downloads": one row per download with phase words, percent, speed, time | `renderer/downloads-indicator.js`, `renderer/downloads-indicator-helpers.js` | keep |  |  |  |
| DL-03 | Phases: checking graphics card, downloading, checking download, waiting for other work, unpacking, canceling, failed with Details | `renderer/downloads-indicator-helpers.js` | keep |  |  |  |
| DL-04 | Row actions: Pause or Cancel, Dismiss a failure, "View in Settings" (not over a window) | `renderer/downloads-indicator.js` | keep |  |  |  |
| DL-05 | Paused from the list: row goes and says where to resume | `renderer/downloads-indicator.js` | keep |  |  |  |
| DL-06 | Closes by its button, Escape, outside press; Tab goes from the pill into the list and back | `renderer/downloads-indicator.js` | keep |  |  |  |
| DL-07 | **Work in the page.** After a reload or restart of the window the running downloads are read again so Cancel still works | `renderer/downloads-indicator.js` | keep |  |  |  |
| DL-08 | **Work in the page.** Started downloads are written to disk at once, so a killed app later shows "Paused", the saved amount and "Resume" without asking the size again | `renderer/formatters.js`, `renderer/language-model-setup.js`, `renderer/ai-addon-settings.js` | keep |  |  |  |
| DL-09 | **Work in the page.** A stopped download goes on where it was; words for paused, saved, continuing, restarted, no space | `renderer/formatters.js` | keep |  |  |  |
| DL-10 | Download facts: size, parts, source (also mirror), licence; "size unavailable" | `renderer/download-facts.js`, `renderer/download-facts-helpers.js` | keep |  |  |  |
| DL-11 | Sizes written one way (KB, MB, GB in thousands; memory in 1,024); needed space rounded up | `renderer/formatters.js` | keep |  |  |  |
| DL-12 | Failure sentences for network, disk, damaged file, untrusted source, locked file | `renderer/error-message-helpers.js` | keep |  |  |  |

## First set-up

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| FIRST-01 | Opens by itself on first run (no finished set-up, no recordings), also where it was left open | `renderer/onboarding-wizard.js`, `renderer/onboarding-wizard-helpers.js` | keep |  |  |  |
| FIRST-02 | Frame: step count, stepper, title, Back, Continue / Finish, "Set up later" (also Escape and outside press); announced for screen readers | `renderer/onboarding-wizard.js`, `renderer/onboarding-wizard-view.js` | keep |  |  |  |
| FIRST-03 | Step 1 Languages: example picture (hidden from screen readers), search, list, count, preferred language, what "Continue" will store | `renderer/onboarding-languages-step.js`, `renderer/onboarding-wizard-helpers.js` | keep |  |  |  |
| FIRST-04 | Step 2 Downloads: what the languages need, with sizes, total and free space; "ready" when nothing is needed | `renderer/onboarding-downloads-step.js`, `renderer/onboarding-downloads-helpers.js` | keep |  |  |  |
| FIRST-05 | Step 2 buttons: Download / Download all / Check again / Try again / Resume, Pause, Skip for now; no second question | `renderer/onboarding-downloads-step.js`, `renderer/onboarding-wizard.js` | keep |  |  |  |
| FIRST-06 | Step 2 notes: runs in background, paused, failed (with details), too little space; one still line and no bar | `renderer/onboarding-downloads-step.js` | keep |  |  |  |
| FIRST-07 | Step 2 details: source, version, licence, processor or card choice; other transcription models | `renderer/onboarding-downloads-step.js` | keep |  |  |  |
| FIRST-08 | Step 2 graphics card box: state, missing parts, download links, Re-check, Open AI Add-ons | `renderer/onboarding-wizard-step-helpers.js`, `renderer/onboarding-wizard-view.js` | keep |  |  |  |
| FIRST-09 | Step 3 What to record: three choices, microphone list and Test mic, audio details (name, sample rate) | `renderer/onboarding-wizard-view.js`, `renderer/onboarding-wizard.js` | keep |  |  |  |
| FIRST-10 | Step 4 Add-ons: Speaker Identification and Summaries & Chat with tick, size, state, requirement, error, Cancel, Download and continue | `renderer/onboarding-wizard-step-helpers.js`, `renderer/onboarding-wizard-view.js` | keep |  |  |  |
| FIRST-11 | Step 4 Summaries model and language pickers with facts and "Recommended" | `renderer/onboarding-wizard-step-helpers.js` | keep |  |  |  |
| FIRST-12 | Step 5: "Go to Record" and "Import a recording or video" (focus on the Record heading, never on Start); problems with Try again; "Your setup" summary | `renderer/onboarding-wizard.js`, `renderer/onboarding-wizard-step-helpers.js` | keep |  |  |  |
| FIRST-13 | "Run setup again": same steps, no example, recordings unchanged, never reopens by itself | `renderer/onboarding-wizard.js`, `renderer/onboarding-wizard-helpers.js` | keep |  |  |  |
| FIRST-14 | "Set up later" keeps the step for "Resume setup"; it never opens by itself again | `renderer/onboarding-wizard.js` | keep |  |  |  |
| FIRST-15 | **Work in the page.** Downloads and add-on setups go on after leaving the set-up; nothing starts by itself after a restart | `renderer/onboarding-downloads-step.js`, `renderer/onboarding-wizard.js` | keep |  |  |  |
| FIRST-16 | **Work in the page.** Free space is read when a step opens, before a download and after each one | `renderer/onboarding-downloads-step.js` | keep |  |  |  |

## Updates

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| UPD-01 | **Work in the page.** Checks about 5 s after start and every 6 h when on; stores show no updates at all | `main/updater-service.js`, `renderer/update-ui.js` | keep |  |  |  |
| UPD-02 | Update popover: state chip, title, version, subtitle, Close; Escape; not a blocking window | `renderer/update-ui.js`, `renderer/update-notification-helpers.js` | keep |  |  |  |
| UPD-03 | Release notes: short notes and "Show all changes / Hide all changes", formatted safely | `renderer/update-ui.js` | keep |  |  |  |
| UPD-04 | States: available, checking, downloading (progress, Cancel download), ready, restarting, up to date, error by step | `renderer/update-notification-helpers.js`, `renderer/update-ui.js` | keep |  |  |  |
| UPD-05 | Buttons: Download update, Later, Restart to update, Retry download / check, GitHub | `renderer/update-ui.js` | keep |  |  |  |
| UPD-06 | Restart refused during a recording, an import that is saving or a summary that is saving | `renderer/update-ui.js`, `main/updater-service.js` | keep |  |  |  |
| UPD-07 | "Work is still running… Restart anyway / Wait" | `renderer/update-ui.js` | keep |  |  |  |
| UPD-08 | Linux package installs: guidance, install command and Copy; macOS manual .dmg | `renderer/update-ui.js`, `renderer/update-notification-helpers.js` | keep |  |  |  |
| UPD-09 | "Update your models" window opens once after an update: repairs, better models, speaker, summary and language-check files, each tickable with size | `renderer/model-update-window.js`, `renderer/model-update-helpers.js` | keep |  |  |  |
| UPD-10 | Its states: checking, up to date, free space needed, progress per row, paused, failed with Retry, stop after this update, Later / Hide / Done | `renderer/model-update-window.js`, `renderer/model-update-run.js` | keep |  |  |  |
| UPD-11 | Its removal of old models after the new one is ready, with "Remove selected" and a question | `renderer/model-update-window.js`, `renderer/model-update-run.js` | keep |  |  |  |
| UPD-12 | Line on the Record page: "Review updates", "Show progress", "Updating your models…", "Language check update available" | `renderer/model-update-window.js` | keep |  |  |  |
| UPD-13 | **Work in the page.** Update order: download, check, save choice to disk, then remove the old model; never while it is used; declined models are not offered again | `renderer/model-update-run.js`, `renderer/model-update-helpers.js` | keep |  |  |  |
| UPD-14 | **Work in the page.** lastAppVersion and modelUpdateReview decide when the window comes; it waits while anything else runs or is open | `renderer/model-update-helpers.js`, `renderer/model-update-window.js` | keep |  |  |  |

## Problem report

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| REP-01 | "Report" under a summary or answer: window says a mail draft to support opens, with app version, system and model only, no audio or text; Cancel / Open email | `renderer/problem-report.js`, `main/problem-report.js` | keep |  |  |  |
| REP-02 | No mail program: "No email app found" with "Copy address" ("Address copied" / could not) and Close | `renderer/problem-report.js` | keep |  |  |  |

## System messages, tray, Dock, taskbar

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| SYS-01 | Tray or menu bar icon; idle and recording pictures differ per system | `main/recording-presence-service.js` | keep |  |  |  |
| SYS-02 | Tray menu: state line (with time and mutes), Show AvaNevis, Quit AvaNevis | `main/recording-presence-service.js` | keep |  |  |  |
| SYS-03 | Tray click shows or hides the window (not on Linux) | `main/recording-presence-service.js`, `main.js` | keep |  |  |  |
| SYS-04 | Tray tooltip and macOS "REC" title with elapsed time, refreshed each minute | `main/recording-presence-service.js` | keep |  |  |  |
| SYS-05 | macOS Dock badge "REC"; Windows taskbar overlay "AvaNevis is recording" | `main/recording-presence-service.js` | keep |  |  |  |
| SYS-06 | Linux without a tray host: no icon; closing minimizes instead | `main/recording-presence-service.js` | keep |  |  |  |
| SYS-07 | Notification every hour of recording ("AvaNevis is still recording") | `main/recording-presence-service.js` | keep |  |  |  |
| SYS-08 | Safety notification while the window is not in front: lost microphone or desktop audio, quiet recorder, failed start, recording or stop, low storage | `main/recorder/start-output.js`, `main/recording-presence-service.js` | keep |  |  |  |
| SYS-09 | Notification "AvaNevis stopped recording" for a recording that ended by itself | `main/recorder/quit-during-recording.js` | keep |  |  |  |
| SYS-10 | Work notices: transcript, summary or download finished or failed while the window is not in front; one per kind; no names; silent during a recording | `main/work-notices.js` | keep |  |  |  |
| SYS-11 | A click on a notice shows the window and opens the recording or the download | `renderer/work-notices.js` | keep |  |  |  |
| SYS-12 | **Work in the page.** Computer is kept from sleep while model work, downloads or recording run | `main/keep-awake.js` | keep |  |  |  |
| SYS-13 | **Work in the page.** Quit waits for saves, stops model work, and shows what it is doing | `main/quit-drain.js`, `renderer/recording-session.js` | keep |  |  |  |
| SYS-14 | Windows: notifications carry the app's own identity | `main.js` | keep |  |  |  |

## Dialogs of the system

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| DLG-01 | Close while idle: "Minimize to Tray / Close App / Cancel" (words differ when Linux has no tray) | `main/recording-presence-service.js` | keep |  |  |  |
| DLG-02 | Close with waiting transcriptions: same, says how many finish next time | `main/recording-presence-service.js` | keep |  |  |  |
| DLG-03 | Close while recording: "Keep Recording in Menu Bar / Tray / Minimized", "Stop and Quit", Cancel | `main/recording-presence-service.js` | keep |  |  |  |
| DLG-04 | Close while saving or discarding: "Keep Open…", "Quit When Finished", Cancel | `main/recording-presence-service.js` | keep |  |  |  |
| DLG-05 | Quit could not stop or save the recording: warns what may be lost, per situation; keep open or quit anyway | `main/recorder-service.js`, `main/recorder/quit-during-recording.js` | keep |  |  |  |
| DLG-06 | "AvaNevis is already open" (the other copy holds the library) | `main/app-lock.js` | keep |  |  |  |
| DLG-07 | "Installation Error" with repair advice, then quit (Python missing or broken) | `main.js`, `main/startup-diagnostics.js` | keep |  |  |  |
| DLG-08 | Open file: import picker | `main/audio-import-service.js` | keep |  |  |  |
| DLG-09 | Save file: transcript (per format), summary, with a safe default name; refuses the app's own folders | `main/file-export-ipc.js` | keep |  |  |  |
| DLG-10 | Save file: data ZIP | `main/storage/export-archive.js` | keep |  |  |  |
| DLG-11 | Yes/no and message boxes made by the browser engine (delete chat, set up, remove, clear, failed start, permissions) | `renderer/ai-addon-settings.js`, `renderer/chat-workspace.js`, `renderer/gpu-settings.js`, `renderer/storage-settings.js`, `renderer/recording-session.js`, `renderer/recording-controls.js`, `renderer/transcription-engine-settings.js`, `renderer/app.js` | merge (decided): into the app's own question window, which GPUI needs anyway. |  |  |  |
| DLG-12 | The app's own question window: title, text, optional content, buttons; focus starts on Cancel; Escape cancels | `renderer/question-dialog.js` | keep |  |  |  |

## Keyboard and focus

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| KEY-01 | Command/Ctrl+1…4 (with Shift outside macOS) open Record, Library, Chat, Settings and focus the page heading; number pad too | `renderer/keyboard-shortcut-helpers.js`, `renderer/navigation.js` | keep |  |  |  |
| KEY-02 | Command/Ctrl+Shift+R starts, +Shift+S stops and saves | `renderer/keyboard-shortcut-helpers.js`, `renderer/navigation.js` | keep |  |  |  |
| KEY-03 | Command/Ctrl+F opens Library and selects the search box | `renderer/keyboard-shortcut-helpers.js`, `renderer/navigation.js` | keep |  |  |  |
| KEY-04 | Alt/Option+Up and Down step through transcript segments | `renderer/keyboard-shortcut-helpers.js`, `renderer/transcript-follow.js` | keep |  |  |  |
| KEY-05 | Shortcuts do nothing while typing, in a menu or small window, on key repeat, while composing, or with AltGr | `renderer/keyboard-shortcut-helpers.js` | keep |  |  |  |
| KEY-06 | Tab reaches everything; hidden row buttons are still reachable; focus outline visible; scrolled into sight | `renderer/styles/01-foundation.css`, `renderer/recording-rows.js` | keep |  |  |  |
| KEY-07 | Escape order: downloads list, focused message, then the window; else error message, then open recording | `renderer/window-lock.js`, `renderer/app-toast.js`, `renderer/recording-view.js` | keep |  |  |  |
| KEY-08 | Focus returns to what opened a window or menu; never to Stop or Cancel by itself | `renderer/window-lock.js`, `renderer/ui-common.js`, `renderer/question-dialog.js` | keep |  |  |  |
| KEY-09 | Held Enter does not answer a window or stop what it started | `renderer/recording-session.js`, `renderer/chat-workspace.js` | keep |  |  |  |
| KEY-10 | Screen readers: live regions for status, recording state, downloads, set-up, messages and languages; names on icon buttons | `renderer/index.html`, `renderer/app-toast.js` | keep |  |  |  |

## What is kept, and for how long

| ID | What it does | Old file | Keep / merge / drop | Built | Works | Seen by the owner |
|---|---|---|---|---|---|---|
| KEEP-01 | Recordings, transcripts, summaries, speaker data and metadata: in the app's data folder until deleted | `renderer/history-list.js`, `renderer/settings-preferences-helpers.js` | keep |  |  |  |
| KEEP-02 | Deleted recordings: 30 days in Recently Deleted, then removed (checked at most once a day, never beside a recording) | `main/meetings/recently-deleted-clock-check.js`, `main/meetings/library-actions.js` | keep |  |  |  |
| KEEP-03 | Chat threads with their scope and model | `main/chat-thread-store.js` | keep |  |  |  |
| KEEP-04 | Search index: rebuilt by itself; deleted text is erased from it | `main/history-search-service.js` | keep |  |  |  |
| KEEP-05 | Page settings (all names in "Settings" below), kept in the browser store | `renderer/settings-tab.js` | keep |  |  |  |
| KEEP-06 | Look and the two update switches: own files | `main/appearance.js`, `main/updater/preferences.js` | keep |  |  |  |
| KEEP-07 | Dismissed Speaker Identification and Summaries prompts, and the open log drawer | `renderer/home-prompts.js`, `renderer/app.js` | keep |  |  |  |
| KEEP-08 | Only for this session: Settings area, playback speed, picked record language, new chat text and scope, search text and filters, names not yet saved | `renderer/settings-areas.js`, `renderer/audio-player.js`, `renderer/language-controls.js`, `renderer/chat-workspace.js` | keep |  |  |  |
| KEEP-09 | Saved file names of "asked once" (savedFileGoneTold) and one-time tips seen | `renderer/recording-recovery.js`, `renderer/activity-list.js` | keep |  |  |  |
| KEEP-10 | Partial downloads: kept for resume until removed or cleared; unneeded ones removed at start | `main/startup-cleanup.js` | keep |  |  |  |
| KEEP-11 | Interrupted-setup leftovers and old temporary files are cleaned at start | `main/startup-cleanup.js`, `main/transcription/engine-setup-leftovers.js` | keep |  |  |  |
| KEEP-12 | Interrupted recordings: raw audio is kept until saved; a discarded one is removed | `renderer/recording-recovery.js` | keep |  |  |  |
| KEEP-13 | Copy of the settings written for the new app (settings-from-electron.json); the new app must read it once, plus the look and update files | `renderer/settings-tab.js`, `main/settings-copy.js` | drop (decided): only the writing goes; the new app reads the file once and then keeps its own. |  |  |  |
| KEEP-14 | **Work in the page.** Settings are forced to disk before an old model is removed | `renderer/model-update-run.js` | keep |  |  |  |
| KEEP-15 | No access tokens are kept; an old one is deleted at start | `main.js` | keep |  |  |  |

## Requests and events

### Requests (98)

| Request | IDs |
|---|---|
| `ask-history` | CHAT-12, CHAT-17 |
| `cancel-data-export` | SSTO-07 |
| `cancel-diarization-setup` | SAI-04, FIRST-10, DL-04 |
| `cancel-history-qa` | CHAT-14 |
| `cancel-import-audio` | IMP-08 |
| `cancel-pending-transcription` | REC-41 |
| `cancel-recording` | RUN-16 |
| `cancel-summary-generation` | SUM-09 |
| `cancel-summary-model-setup` | SAI-15, FIRST-10, DL-04 |
| `cancel-transcription-engine-setup` | STR-11, DL-04 |
| `cancel-update-download` | UPD-04 |
| `check-cuda` | SGPU-10 |
| `check-for-updates` | SUPD-02, WIN-14 |
| `check-gpu` | SGPU-10 |
| `clear-transient-caches` | SSTO-05 |
| `create-chat-thread` | CHAT-11, CHAT-28 |
| `defer-recording-recovery` | RUN-28 |
| `delete-all-recently-deleted` | DEL-07 |
| `delete-chat-thread` | CHAT-04 |
| `delete-meeting` | LIB-13, ONE-44 |
| `delete-recently-deleted` | DEL-06 |
| `diarize-transcript` | no user: nothing in the page calls it |
| `download-update` | UPD-05 |
| `ensure-compatible-gpu-runtime` | no user: main only refuses it or it is never called |
| `export-user-data-zip` | SSTO-06 |
| `finalize-recording-transcription` | RUN-18, REC-24 |
| `generate-summary` | SUM-08 |
| `get-active-downloads-state` | DL-07 |
| `get-ai-addon-status` | SAI-01, SAI-12 |
| `get-appearance` | SGEN-04 |
| `get-arch` | SGPU-02 |
| `get-audio-devices` | REC-08, REC-12 |
| `get-chat-thread` | CHAT-01 |
| `get-distribution-mode` | SUPD-07, WIN-09 |
| `get-free-disk-space` | FIRST-04, REC-23 |
| `get-history-qa-eligibility` | CHAT-08 |
| `get-history-qa-model-state` | CHAT-06 |
| `get-library-attention` | LIB-17 |
| `get-meeting` | ONE-03, SUM-03 |
| `get-platform` | SGPU-02 |
| `get-recording-recovery-state` | RUN-27 |
| `get-recording-state` | RUN-25, RUN-26 |
| `get-recording-time-left` | REC-02, RUN-09 |
| `get-storage-usage` | SSTO-01 |
| `get-system-info` | SABT-01, STR-23 |
| `get-transcription-engine-status` | STR-24, STR-01 |
| `get-transcription-queue-state` | REC-37 |
| `get-update-state` | SUPD-01 |
| `install-gpu` | no user: main only refuses it or it is never called |
| `install-update-now` | UPD-06, UPD-07 |
| `list-chat-threads` | CHAT-01, LIB-13 |
| `list-meetings` | LIB-01 |
| `list-recently-deleted` | DEL-03 |
| `open-data-folder` | SSTO-04, LIB-23 |
| `open-legal-notices` | SABT-05, DL-10 |
| `open-problem-report` | REP-01 |
| `open-system-settings` | REC-29, REC-13 |
| `open-update-release-page` | UPD-05, SUPD-02 |
| `recheck-system-cuda` | SGPU-08, FIRST-08 |
| `recover-recording` | RUN-27, RUN-30 |
| `remove-diarization-setup` | SAI-05, UPD-11 |
| `remove-retired-whisper-cache` | SSTO-09 |
| `remove-summary-model` | SAI-16, UPD-11 |
| `remove-transcription-engine` | STR-11, UPD-11 |
| `rename-chat-thread` | CHAT-03 |
| `restore-recently-deleted` | DEL-05 |
| `resume-pending-transcriptions` | REC-43 |
| `retry-transcription` | ONE-26, RETR-05, ONE-42 |
| `run-recording-preflight` | REC-27 |
| `save-settings-copy` | KEEP-13 |
| `save-transcript-as` | ONE-43, ONE-37 |
| `scan-recordings` | LIB-02 |
| `search-history` | LIB-07 |
| `select-import-audio` | IMP-01 |
| `set-appearance` | SGEN-04 |
| `set-auto-check-updates` | SUPD-04 |
| `set-auto-download-updates` | SUPD-05 |
| `set-default-summary-model` | SAI-16 |
| `set-recording-source-mute` | RUN-05 |
| `set-recording-tag` | RUN-08 |
| `set-recording-transcription-selection` | RUN-07 |
| `set-work-notices` | SGEN-05 |
| `setup-diarization` | SAI-03, FIRST-10 |
| `setup-summary-model` | SAI-15, FIRST-10 |
| `setup-transcription-engine` | STR-22, STR-11 |
| `start-import-audio` | IMP-07 |
| `start-recording` | REC-05 |
| `stop-recording` | RUN-14 |
| `uninstall-gpu` | SGPU-09 |
| `unload-history-qa-model` | CHAT-07, SAI-17 |
| `update-chat-thread-model` | CHAT-27 |
| `update-chat-thread-scope` | CHAT-26 |
| `update-meeting` | ONE-04, ONE-08, ONE-33, ONE-29 |
| `validate-diarization-setup` | SAI-05 |
| `validate-summary-model` | SAI-16 |
| `validate-transcription-engine` | STR-11 |
| `warm-up-audio-system` | REC-01 |
| `write-settings-now` | KEEP-14, DL-08 |

### Events (21)

| Event | IDs |
|---|---|
| `ai-addon-progress` | SAI-02, DL-01 |
| `app-quit-progress` | RUN-24 |
| `audio-levels` | RUN-03, RUN-04 |
| `data-export-progress` | SSTO-07 |
| `diarization-progress` | REC-49 |
| `history-qa-model-state` | CHAT-06 |
| `history-qa-progress` | CHAT-15 |
| `import-audio-progress` | IMP-07 |
| `recording-failed` | RUN-20 |
| `recording-init-progress` | REC-30 |
| `recording-mute-state-changed` | RUN-05 |
| `recording-progress` | RUN-14 |
| `recording-recovery-state-changed` | RUN-27, RUN-21 |
| `recording-saved-during-quit` | RUN-23 |
| `recording-warning` | RUN-11, RUN-10 |
| `summary-progress` | SUM-08 |
| `transcription-engine-setup-progress` | STR-19, DL-01 |
| `transcription-progress` | REC-39 |
| `transcription-queue-state` | REC-39, REC-43 |
| `update-state-changed` | UPD-04 |
| `work-notice-opened` | SYS-11 |

`diarization-progress` only writes its message to the Recorder & Transcriber Log.

## Settings

The 37 names of `SETTING_NAMES` and the 3 of `SWITCH_NAMES` (`src/main/settings-copy.js`). The new app reads them once from `userData/settings-from-electron.json`.

| Name | IDs |
|---|---|
| `schemaVersion` | STR-23 |
| `activeEngine` | STR-23 |
| `transcriptionLanguage` | STR-07, REC-17 |
| `engineLanguages` | STR-23 |
| `whisper` | STR-23 |
| `parakeet` | STR-14 |
| `qwen3Asr` | STR-15, STR-16 |
| `recordingLanguages` | STR-01, FIRST-03 |
| `usualLanguage` | STR-04, FIRST-03 |
| `languageModels` | STR-08 |
| `declinedLanguageModels` | UPD-13 |
| `declinedLanguageCheck` | UPD-09 |
| `keptAuto` | STR-02 |
| `defaultCaptureMode` | SRE-01, FIRST-09 |
| `micId` | REC-10 |
| `micDevice` | REC-10 |
| `desktopId` | REC-10 |
| `desktopDevice` | REC-10 |
| `summaryLanguage` | SAI-10, SUM-05 |
| `summaryProfile` | SAI-09 |
| `defaultExportFormat` | SRE-02 |
| `exportIncludeTimestamps` | SRE-03 |
| `exportIncludeSpeakers` | SRE-03 |
| `workNotices` | SGEN-05 |
| `onboardingCompleted` | FIRST-01, FIRST-14 |
| `onboardingVersion` | FIRST-01 |
| `onboardingOpenStep` | FIRST-14, REC-36 |
| `onboardingDownloadStarted` | FIRST-15 |
| `startedDownloads` | DL-08 |
| `lastAppVersion` | UPD-14 |
| `modelUpdateReview` | UPD-14 |
| `modelUpdateRemovals` | UPD-11 |
| `hasRecordedBefore` | FIRST-01, REC-05 |
| `recordingReminderSeen` | REC-26 |
| `backgroundTranscriptionTipSeen` | REC-44 |
| `libraryCopyNoteSeen` | REC-33 |
| `savedFileGoneTold` | RUN-30 |
| `devConsoleOpen` | REC-49 |
| `diarizationSetupPromptDismissed` | REC-34 |
| `summarySetupPromptsDismissed` | REC-35 |

## Decided by the owner

**Merge** (`2027-01-02`)
- SAI-08: the Summaries & Chat card loses its own Set up, Check and Remove buttons for the main model. The model list offers them for each model.
- SAI-22: the add-on Download Log goes into the Recorder & Transcriber Log, so technical text is in one place.
- DLG-11: the browser's yes/no boxes become the app's own question window.
- SABT-01: About loses the Electron version and may show the new window's version instead.
- SGPU-09, STR-18, SAI-21: files of old versions (the CUDA 12 runtime, also on Linux, Parakeet v2, retired summary models) get one line such as "Old files, 2.1 GB" with one Remove button, in place of separate cards and notes. Who still has the CUDA 12 files runs the normal set-up again.

**Drop** (`2027-01-02`)
- KEEP-13: the new app does not write the settings copy. It reads the last one once, at its first start, and then keeps its own. Going back to `v0.5.7` shows the settings from before.
- `diarize-transcript`, `install-gpu` and `ensure-compatible-gpu-runtime`: three requests that nothing on screen uses.

**Drop, decided earlier**
- The CUDA 12 to CUDA 13 upgrade card, its blockers and its run.
- The clean-up of retired Whisper files (at start and in Settings > Storage), of CUDA leftovers, and the notices about retired summary models.
- The old code for this stays until the owner's computers are checked and clean.
- IDs: SAI-23, SAI-24, SAI-25, SAI-26, SSTO-09.

## Not sure

- A retired summary model may still run until it is removed; what the new app shows for it then is open.
- What a Linux install that still uses CUDA 12 shows besides "Needs repair" is not clear from the code. It must lead to the normal set-up.
- WIN-13: zoom is the only text size control. Whether GPUI gives it for free is not known.
- WIN-10, WIN-18: these are browser safety rules. The trusted link list stays needed; the permission rule may not.
- Update install and packaging behaviour of a non-Electron app (the update service itself) is outside this table; only what a person sees is listed.
- No drag and drop of files and no own right-click menu was found; none is listed.
- The table was built from the page markup, the visible texts of every page script, the contracts and the main-process windows. The styles were read only for breakpoints and system preferences, and the app was not run. Small looks-driven behaviour, such as exact hover or focus effects, can be missing.
