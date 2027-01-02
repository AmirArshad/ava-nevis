# AvaNevis: what is still to do

Finished work is in the [archive of v0.5.0 to v0.5.6](docs/completed/todo-archives/TODO_ARCHIVE_2026-12-31_V0_5_0_TO_V0_5_6.md), with the full text of the points that are only short here.

## Current release: v0.5.6

[v0.5.6](https://github.com/AmirArshad/ava-nevis/releases/tag/v0.5.6) was published on `2026-12-31` with Windows, macOS and Linux Direct installers ([release notes](docs/releases/v0.5.6.md), [checks](docs/development/V0_5_QUALIFICATION.md#v056-checks-on-four-computers-2026-12-30)).

Next: [`v0.5.7`](#v057--speed-memory-and-the-larger-updates) as a direct download, then [`v0.6.0`](#v060--a-lighter-app), a new interface that needs far less memory, then [`v0.6.1`](#v061--stores), the stores, then [`v0.6.2`](#v062--private-sync), private sync, then [`v0.6.3`](#v063--storage-location-and-importrestore), then the [later milestones](#later-milestones). The [product roadmap](docs/initiatives/ROADMAP.md#path-to-v10) has the whole path to v1.0.

## v0.5.7 — Speed, memory and the larger updates

Moved here from `v0.5.6` by the owner on `2026-12-30`. Started on `2026-12-31` on `release/0.5.7`: first the measurements, the small faults and the Store package.

- [ ] **No stores in this release** (owner, `2027-01-02`). They moved to [`v0.6.1`](#v061--stores). **Ask the owner in February** whether to submit `v0.5.7` to the Microsoft Store after all: the reserved name ends about `2027-03-31`.
- [x] **Two preparations for [`v0.6.0`](#v060--a-lighter-app)** (owner, `2027-01-02`), before the release is frozen:
  - [x] The settings are also saved to a file, at every start and after every change. Today they are only in the browser storage of the page, which the new app cannot easily read.
  - [x] A lock on the data folder that the old and the new app both respect, so that they never work on the same recordings at once.
- [x] **Three small improvements,** back from `v0.6.1` (owner, `2027-01-02`), so that the new app takes them over with the rest. After the two preparations, before the release is frozen:
  - [x] **A click on a time in a summary plays that moment.** Only for times that are the start of a line in the transcript. Decided on `2027-01-01` after the count in `v0.5.7`. Built and heard with real audio on macOS; still to hear on Windows and CachyOS.
  - [x] **Stronger colours for "increase contrast"** in the system's settings, in both looks. Decided on `2027-01-01`. Built; still to look at on real computers. Windows contrast themes hid what was chosen, the switch and the bars; they have their own colours now, still to look at on Windows.
  - [x] **More points in the second try of a long summary:** at most 6 a section instead of 4 (owner, `2027-01-02`). In a short comparison on a Mac, five long made-up talks with each limit, none of the 30 second tries was cut off. The summaries kept more of the said values (54% instead of 47%) and about the same main topics (90% and 89%), but 3 of 5 held a wrong number or time, with 4 points 1 of 5. Too few to be sure of either.

- [x] **Transcription speed on a slow computer.** Parakeet on the processor spent about 7 s of every transcription on the Omarchy laptop on preparing the model again. The app now keeps the prepared model (0.7 GB, shown in Storage & Data) by itself, where it has measured on that computer that every start gets at least 2 seconds faster; never on a nearly full disk, and it goes with Repair, Remove and an update of the runtime. The text was the same in 28 of 28 comparisons in 7 languages. It helps processors without VNNI; newer ones prepare the model in half a second and get no copy. On the laptop a 14-second recording went from 12.0 to 9.1 s, one run each. **Still to try:** a computer with a hard disk (probably gets no copy, because its first start after a boot would be slower), Windows and the Store version. Reviewed.
- [x] **A first set-up that people without technical knowledge can follow at a glance:** what the app does in one picture, little text, one obvious way on, what to record as pictures, and a start at the end: "Record something" beside "Import a recording or video". Models, sizes, sources and the graphics card stay one click away. Tried on Linux with made-up data. Still to try on Windows and macOS, in the Store version, with a screen reader, a real microphone test and a real download.
- [x] **The set-up buttons in Library and in the import window open the same small window as on Record,** instead of Settings. Still to try with a real download.
- [x] **A light look** beside the dark one, with System, Light and Dark in Settings; System is the default. Built, and looked at in the packaged app on Linux and macOS. Still to try: Windows, and on each system the title bar, menus, message boxes, and a start without a flash. A Linux desktop that does not tell its colour scheme probably gets the light look.
- [x] **Settings shows one area at a time,** with the links on the left, and at the top in a narrow window. The new area General holds Appearance, system messages and "Run setup again". A link tells of a repair and of a running download. Built and tried on Linux without a real window of the desktop. Still to try on Windows and macOS, with a screen reader and with a real download.
- [x] **Plainer words on the main screens:** first set-up, Record, Library, Downloads and error messages, close to the phone app. Models, sources and technical reasons stay one click away under Details. A running download in the first set-up is one still line ("You can continue setup while this downloads in the background."). Tried on Linux with made-up data. Still to try on Windows, macOS and in the Store version, with a real download and a screen reader.
- [x] **Echo removal for recordings made with speakers** ([design](docs/initiatives/FEATURE_ECHO_CANCELLATION.md)): tried again with gentler methods and other libraries, and left out by the owner on `2027-01-01`. On 58 fresh test recordings the best method lost fewer near words (579 instead of 727 of 1,373) and none when only the near voice speaks, but wrote more of the other side's words twice when both really talk at once (46 instead of 31).
- [x] **A review of the whole release and a first test of the packaged app** on macOS and the Omarchy laptop (`2027-01-02`): an update from `v0.5.6` kept every file as it was, and the small faults that were found are fixed. Open, not new: on Hyprland a second start does not bring the window to the front. The full test on all systems still comes with the finished version.
- [ ] **A short Windows session before the release** (owner, `2027-01-02`), after the two preparations and the three small improvements. Everything it finds is fixed before the freeze. No Store package is built or checked for this release.
- [x] **The newest beta of Electron 46** (`46.0.0-beta.9`) instead of the finished version (owner, `2027-01-02`): the release no longer waits for it, because the stores come after the move to the new interface in [`v0.6.0`](#v060--a-lighter-app). With it went the other easy updates ([list](docs/development/DEPENDENCY_UPDATES_2026-12.md#v057)). Still to try in the packaged app on Windows and Linux.
- [x] **Downloads that go on** after Pause or a restart, instead of starting again. Cancel keeps the part too; it goes after 30 days, with Remove or with "Clear temporary files". Tried in the app on Linux, also after a hard kill. Still to check with a real download of gigabytes, on Windows and macOS, and behind a system proxy.
- [ ] **Small gains decided by the owner on `2027-01-01`:**
  - [x] The computer does not go to sleep by itself during a transcription, a summary or a download. The screen may turn off. Tried on Linux under Hyprland. Still to try on Windows, macOS and GNOME or KDE, and with a real sleep timer.
  - [x] A system message when such work finishes or fails, only while another program is in front. It never names the recording. On by default, with a switch in Settings. Tried on Linux. Still to try on Windows, also in the Store package and from the Action Center, and on macOS.
  - [x] A line under every summary and Chat answer: "Written by AI. It can be wrong, so check important details against the recording." Summaries of appointments also say "For health questions, ask your doctor."
  - [x] Transcription runs at a lower priority again, so that a recording goes first. Parakeet, TinyASR and Qwen3-ASR had lost this when Whisper was removed (`c395185e`). Still to try on Windows and macOS.
  - [x] The Record page offers a missing or damaged speech download itself ("Set up English · 632 MB"), after a small window with size, source and free space. Still to try with a real download.
  - [x] **Recent recordings** on the Record page shows up to 20 rows, not 10.
  - [x] `SECURITY.md`: how to report a security problem privately.
- [x] **Count wrong numbers, dates and times in AI summaries** of made-up talks. Done on `2027-01-01`, 304 summaries: a wrong value in 30% of those of Qwen3.5 9B and in 12% of those of Gemma 4 12B, nearly always a number spoken as a word. Talks with fewer numbers did better. Times that say where something was said are within 5 seconds in 99% up to half an hour.
- [x] **Better instructions to the summary model** against wrong numbers and invented years. On talks that were not used for tuning, summaries with a wrong value fell from 32% to 18% (Qwen3.5 9B) and from 20% to 6% (Gemma 4 12B), and no due date had an invented year. Very long recordings: a second try that repeats itself without end is now stopped, 45 of 45 gave a summary. Not tried: long recordings in Persian or Japanese.

## v0.6.0 — A lighter app

Decided by the owner on `2027-01-02`. The interface moves from Electron to GPUI, a Rust toolkit that draws the window itself. Same features, same look to the eye, same library files, on Windows, macOS and Linux together. **Goal: under 100 MB when idle with the window open;** `v0.5.5` used 194 MB on a Mac with an empty library. The trial starts when `v0.5.7` is frozen for its final tests, and the ground may follow before the release; the screens start after it (owner, `2027-01-02`). The speech, speaker and summary engines stay as they are.

- [x] **Trial on the Mac** (`2027-01-02`): the Library page with 2,000 made-up recordings needs 71 to 87 MB when idle, 108 MB maximized. Selecting text, playing long files and pictures without a window work. GPUI Kit is used.
- [ ] **Trial, the rest:** Windows and Linux, tray, screen readers, microphone test, older computers.
- [x] **Ground** (`2027-01-02`): a list of everything the app can do; pictures of every screen; the current background code runs as a helper of the new window; stop and save are one job; GitHub builds a test package on the three systems and records with it. Tried in a real window on the Mac only.
- [ ] **Every screen,** compared with the picture of the old one and seen by the owner.
- [ ] **The background code moves to Rust,** area by area, the recorder last. Then the helper goes.
- [ ] **Installers and updates:** `v0.5.7` updates itself to `v0.6.0`, and going back to `v0.5.7` keeps the whole library.
- [ ] **Keyboard and screen readers** as good as possible; gaps are listed openly.

Until then the current app gets fixes and small features. Each one also goes into the list for the new app.

## v0.6.1 — Stores

Moved here from `v0.5.7` and `v0.5.8` by the owner on `2027-01-02`: the Microsoft Store, the AUR and a Homebrew tap for the Mac, then Flathub and the Mac App Store. The points are under [Stores and packages](#stores-and-packages). Each store has a first step that can end it, and the release does not wait for a store's answer.

- [ ] **Mac App Store:** first the sandbox trial (`MAC-3`), with a time limit. Only after a Go: FFmpeg without its GPL parts, llama.cpp in the package, the App Store build.
- [ ] **Flathub:** first the owner asks the Flathub community whether the app has a chance under its [generative AI policy](https://docs.flathub.org/docs/for-app-authors/requirements#generative-ai-policy). Agents do not write the manifest, the pull request or any reply.
- [ ] **Transcribe the microphone and the computer's sound separately:** first a test on long, realistic conversations, then the owner decides. In the echo test this lost 183 instead of 727 of 1,373 near words, because mixing two voices into one sound costs more words than the echo. It takes about twice as long. Decided on `2027-01-01`.
- [ ] **Compare Speakrs with a newer speaker model** on the same recordings, one to three people first. Published figures disagree about which is better. Begun in `v0.5.7`, paused by the owner on `2027-01-01` until after that release.
- [ ] **What newcomers stumble over:** two or three people who never saw the app try the app.

## v0.6.2 — Private sync

Private sync between a person's own devices, and reading what the iPhone and iPad app writes. Decided by the owner on `2026-12-25`, moved from `v0.6.0` on `2027-01-02`. Sync had no release before this.

- [ ] **Private sync** ([initiative](docs/initiatives/MEETING_OBJECTS_AND_PRIVATE_SYNC.md)): opt-in, to storage the person controls, one folder per recording, with the 30-day Recently Deleted of `v0.5.5` on every device. The iPhone and iPad app is released before it, without sync. Off by default; nothing uploads until it is turned on. Needs a design and a contract before any code. First storage: iCloud Drive on macOS; Windows and Linux follow. Synced records carry file names, never full paths. The privacy wording becomes "Nothing leaves this device unless you turn on sync".
- [ ] **Edit the text of a transcript.** Decided by the owner on `2026-12-26`. The original is kept and can be restored, and times, speakers and subtitles stay true.
- [ ] **After sync, no version yet: a statistics page** on the desktop and in the iPhone and iPad app. Recordings, hours, transcripts, summaries and chats, by model and by device, shown in a strong visual way. Decided by the owner on `2026-12-26`: it counts what is in the library now, so a delete lowers the numbers; there is no lifetime tally and nothing is tracked. Synced devices agree because they hold the same library. "By device" needs the installation ID that sync brings, and older recordings count as "device not known". Chat threads do not sync in the first version, so each device counts its own.

## v0.6.3 — Storage location and Import/Restore

Moved from `v0.5.5` by the owner on `2026-12-25`, and from `v0.6.1` on `2027-01-02`: it comes after private sync (`v0.6.2`) and is designed to work with it. The storage location is for the local library; the sync folder is separate.

**Workstream G follow-up: changeable storage location & ZIP64 Import/Restore** — allow moving `recordings/` + `chat/` user-data storage location and add matching portable ZIP64 Import/Restore (Merge default + confirmed Replace-all). Not started; the locked design is unchanged. Moved out of `v0.5.3` on `2026-12-22`, first to `v0.6.0` and then to a release of its own, because it carries the highest risk of data loss. The slice numbers are the old ones. Slices `3.3`, `3.38` and `4.9` of `v0.5.3` come first.

- [ ] **`4.1`** One main-process data-root resolver that owns `userData/storage-config.json` and replaces every hand-built `recordings/`, `chat/` and `search/` path. `recordings/` and `chat/` follow the chosen folder; `search/` always stays in `userData`. No behaviour change.
- [ ] **`4.2`** Startup probe and recovery when the chosen folder is missing, offline or read-only: block new recordings and offer Retry, Choose another folder or Temporarily use default location. When the folder is back, offer to merge the temporary recordings into the main library.
- [ ] **`4.3`** Change-location flow behind the maintenance gate, in Direct builds and Microsoft Store MSIX: Move existing data (copy, SHA-256 of every file, atomic switch, delete old copy last), Copy and switch, or Start fresh. The search index is rebuilt after a switch. *Audit addition (A4#2): storage changes join the quit drain, as export does in slice `3.38`.*
- [ ] **`4.4`** Restore validation before touching live data, reading the archive with Python `zipfile`: manifest schema, path traversal and symlink rejection, size and free-space checks, per-file SHA-256.
- [ ] **`4.5`** Merge import (default): add non-duplicate recordings and Chat threads. For an ID that exists, skip it when identical by hash, otherwise import a copy marked "imported" and leave the local one untouched. Rebuild the search index.
- [ ] **`4.6`** Replace all local data behind a separate confirmation, as a staged swap with a rollback backup. The backup stays until the user deletes it, with Restore previous library and Delete backup in Settings.
- [ ] **`4.7`** IPC, preload, Settings UI, contracts and user guides for `4.2`–`4.6`.
- [ ] **`4.8`** Data-safety evidence on three platforms: unplugged drive, read-only folder, move across volumes, interrupted move, archive over 4 GB, restore of a real `v0.5.0` export.

## Later milestones

Proposals; they leave the current release and store gates unchanged.

- [ ] **v0.6.5** — the Audio Centre with bookmarks, trim, split, audio export and isolated clip transcription (plus optional `v0.6.x` native tray quick-controls & device picker).
- [ ] **v0.7** — recoverable replacement, speech cleanup previews, opt-in defaults and cross-platform [toolbar mini controller](docs/initiatives/FEATURE_TOOLBAR_MINI_CONTROLLER.md).
  - [ ] **Apple's own models on the Mac, optional:** summaries with Apple's on-device model first, after a trial against the current default; then speech, after a side-by-side test with Parakeet v3. On-device only, never Apple's servers. Macs that cannot run them keep the current models.
- [ ] **v0.8** — transcript corrections, saved Chat scopes and source-linked documents.
- [ ] **v0.9** — scoped local MCP for coding clients (independent of private sync) and optional paired [Chromium browser extension](docs/initiatives/FEATURE_CHROMIUM_EXTENSION.md) (non-blocking for v1.0; store release may follow in v1.1).
- [ ] **v1.0** — prove backup restore, upgrades and the complete offline workflow on supported targets.

## Stores and packages

Store builds follow a **zero-nerf parity policy**: bundle trimmed non-NVIDIA runtimes instead of cutting features. The steps are in the [store runbook](docs/store/RUNBOOK.md). Direct installers do not wait for the stores.

### Microsoft Store

- [x] **Account:** the individual Partner Center account is active and the name AvaNevis was reserved on `2026-12-31`.
- [ ] **What the Store still asks for, in `v0.5.7`:** a listing that says that the app writes text with generative AI and starts with what needs an NVIDIA card.
- [ ] **A Persian Store listing** beside the English one. The app itself stays in English.
- [ ] **Accept the final Store package (`MS-4`).** The code and its automated checks are complete.
- [ ] **NVIDIA in the Store version (`MS-5`):** test the final package on hosts with CUDA 13 and cuDNN 9, and repeat the clean check without a graphics card.
- [ ] **Submit (`MS-6`, `MS-7`):** signed sideloading, the Windows App Certification Kit (it needs administrator rights), the clean-VM check of the exact package, the [submission draft](docs/store/microsoft-submission.md), and the Store badge in `README.md` and on the website once it is live.
- [ ] **Submission notes from the onboarding work** — check each point against the current Store policy text before submission:
  - State that first launch offers model-weight downloads, with the size shown, and that **Set up later** downloads nothing.
  - State that the weights are hash-verified data files run by runtimes bundled in the package.
  - List the NVIDIA driver, CUDA 13 Toolkit and cuDNN 9 as optional external dependencies that the app links to but does not install.

### Linux packages

- [ ] **Publish AUR `avanevis-bin`** with the [AUR guide](docs/guides/AUR_PACKAGE_GUIDE.md), owned by AvaNevis. The recipe needs `options=('!strip' '!debug')`, or `makepkg` alters the bundled programs. One command updates it after each release and publishes only after a yes.
- [ ] **Build and submit the Flathub Flatpak** (`com.avanevis.AvaNevis`, an ID for Flatpak only): offline reproducible manifest with minimal, justified `finish-args`, `.metainfo.xml` and `.desktop`; `flatpak-builder-lint` and `appstreamcli validate`; an honest local test of PipeWire, transcription, downloads and the graphics card in the sandbox; then the request to `flathub/flathub` (`new-pr`), the verification file on the website and the external data checker.
- [ ] **Flathub submission notes** — Store mode rejects `uninstall-gpu`, so a user cannot remove a leftover CUDA 12 tree from inside the Flatpak. Check whether one can exist in the Flatpak data directory, and document manual removal if so. Check the setup and upgrade-card guidance in the sandbox, and current Flathub requirements before submission.

### Apple and signing

- [ ] **Homebrew tap** with a cask for the notarized DMG, before the Mac App Store. The official Homebrew list needs 225 stars, 90 forks or 90 watchers for a project that its owner submits.
- [ ] **Mac App Store sandbox trial (No-Nerf Go/No-Go gate, `MAC-3`)**, with a time limit: CoreAudio tap and ScreenCaptureKit, signed bundled Python and MLX without `disable-library-validation`, the signed helpers, container paths and Guideline 2.5.2. If the sandbox forces cutting core features, stop and keep the notarized DMG.
- [ ] **Mac App Store submission notes** (only after a `MAC-3` Go) — confirm every setup path shows the download size before the user agrees, and that the sandbox entitlements and usage strings cover the setup microphone test. Check both against the current App Review Guidelines before submission.
- [ ] **Windows Authenticode signing,** when signing credentials are available.

## Checks on real computers

These were not tried, or not on every system. The steps are in the [v0.5.5 release checklist](tests/manual/v0.5.5-release-checklist.md), the [recording checklist](tests/manual/recording-smoke-checklist.md) and the [AI add-ons checklist](tests/manual/local-ai-addons-checklist.md). What did run is in the [qualification record](docs/development/V0_5_QUALIFICATION.md).

### Every system

- [ ] **Updates in the installed app** with an existing library: on Windows, with the Linux AppImage, and the app's own restart on macOS. Also a first start of the published installers on Windows and Linux.
- [ ] **A real upgrade from `v0.5.4` and `v0.5.5`** with the window that lists every Repair and better model, on all systems.
- [ ] **Going back to `v0.5.4` and returning,** with the installed app, on a copy of a library.
- [ ] **Recently Deleted in each packaged app:** delete, restore, **Delete now**, a file in use, a quit or a killed app during a delete, `recordings/` as a link to another disk, and once the removal after 30 real days.
- [ ] **A disk that really fills and a real power loss** during recording, Stop, discard, delete and restore: the warnings, the space to free, and the recovery. A real disk error was not tested either.
- [ ] **The time left against a measured recording of 10 minutes** in each capture mode: bytes written a second, and the space that Stop needed.
- [ ] **A real microphone unplugged while recording,** alone and with desktop audio: the bars stand still within a second, the line comes after 5 seconds and goes when audio returns. Also two microphones that change places in the list.
- [ ] **15 quiet minutes** with a real microphone and desktop audio that plays nothing: no line, no amber status, no warning.
- [ ] **A changed clock and sleep** while recording with real devices. On Windows two minutes of sleep passed.
- [ ] **A failed start, stop and save on macOS and Linux** with the real recorders: the sentence belongs to the cause.
- [ ] **The whole WAV copy on macOS and Linux** when Opus cannot be written.
- [ ] **A silent desktop recording with Speaker Identification:** "No speech was heard" or "No speakers were found".
- [ ] **The Record page and the open recording:** empty and filled library, wide and under 900 px, characters a line with the system fonts, and reading, playing and closing a recording while another one records. The Stop button and "Saving…" in every state.
- [ ] **The player on macOS and Linux:** Option+Up and Option+Down, scrollbar and touch against following, and whether a long transcript keeps up with real audio.
- [ ] **The bundled typefaces with the network off** in each packaged app, with a Persian title and transcript.
- [ ] **A screen reader** through the first-run setup, the Record page, the list with durations and "More actions", the player and transcript, the end of a transcription, Recently Deleted, Needs attention, the storage notice and the reminder. Names and roles are tested; nobody has listened.
- [ ] **Speaker names with representative speech** of several people on each system.
- [ ] **The line about a wrong language** with real meetings. It was measured with read speech only.
- [ ] **Video import:** the converter test on macOS, a video of each type in each packaged app, and a real screen recording from a phone.
- [ ] **Import limits and the scan** with the macOS and Linux FFmpeg, and on a disk that tells upper and lower case apart.
- [ ] **Downloads:** the host of our copy blocked on a real set-up reaches the original, offline gives one sentence, IPv6 off, a lost connection, a long path on Windows, and the facts of a download on macOS and Linux.
- [ ] **Chat with a last paragraph left out:** the note, its copy and its export in the real app, on Windows and Linux also on the one-shot `llama-cli` path.
- [ ] **Languages of summaries and Chat on Windows and CachyOS:** the cases that ran on the Mac, and the short recordings that were once refused for their language.
- [ ] **A summary with a model that is weak outside English,** and whether Inkling 2 Mini sends its search words within 8 seconds. Inkling on Windows and Linux and the other summary models on Windows CUDA are not qualified; do that before claiming more for them.
- [ ] **Run stats of a summary against the server's log** on Windows and CachyOS, and one summary on the `llama-cli` path.
- [ ] **Retry with saved processor and graphics card requests** on Windows and CachyOS, and in the Store version.
- [ ] **The summary set-up buttons** at the first opening while the CUDA check runs, from the CUDA 12 card, on an unsupported graphics card and in the Store version.

### Windows

- [ ] **Windows 10, microphone speech quality and an upgrade from old installers** that still hold Parakeet v2 or an old add-on.
- [ ] **Desktop audio on real outputs:** the volume mixer, a Bluetooth headset, 96 and 192 kHz, and a device whose silence is louder than 2 steps.
- [ ] **The processor model on a computer without VNNI:** the start check must find the overflow and still give the right text.
- [ ] **Qwen3-ASR 0.6B (Q8_0) on a physical i5-3470 with 8 GB,** including a long recording and review of names, numbers and negations.
- [ ] **Locks with a second program:** the library and capture locks of `filelock` 4.7.0, and a file held by another program.
- [ ] **An add-on set up from a zip.** Owed since adm-zip 0.6.3.
- [ ] **Repair of a real old install** with a per-model `b9173` runtime, links and pins on real NTFS (and on APFS), and the CUDA 12 to 13 card on a real CUDA 12 install.
- [ ] **Test mic with a second microphone** (Windows), and with the real echo-cancelled one (CachyOS).
- [ ] **A build from a path with spaces,** on Linux as well.

### macOS

- [ ] **macOS 15, each combination of permissions, the Keychain migration and representative speech.**
- [ ] **Desktop audio:** a refused permission may give a silent track without a warning; a change of the sample rate during a recording is not looked at. Look at both and fix what is confirmed.
- [ ] **A long gap in desktop audio** with ScreenCaptureKit and in the packaged app, and a discard on a slow disk. The CoreAudio tap passed.
- [ ] **The full flush:** `F_FULLFSYNC` on APFS for the file and its folder, and the time it adds to Stop.
- [ ] **`DYLD_` settings from outside:** the app may accept them. Taking that right away needs a try with a signed build.
- [ ] **MLX in the packaged app** is not part of the hosted check, because a hosted Mac may have no GPU.

### Linux

- [ ] **By a person at the PC:** unplug a real microphone and a real output, mute a real headset, two real speakers ([list](docs/development/V0_5_QUALIFICATION.md#linux)).
- [ ] **A source that stalls and comes back,** on CachyOS with real devices, also on the desktop side.
- [ ] **Playing a source from a Chat answer, and representative speech,** on the supported desktops of the [Linux guide](docs/guides/LINUX_EXPERIMENTAL.md).
- [ ] **Without an NVIDIA driver:** the first 30 seconds after the start and the text on the cards, on the Omarchy laptop. Also **Recheck** after a repaired driver, and "Driver update needed" on a real old driver.
- [ ] **The AppArmor profile** on a real Ubuntu desktop.

## Known faults and limits

None of them is known to lose a saved recording. Most came from reading the code or from a check; the archive has the details. The [v0.5.3 audit](docs/development/V0_5_3_AUDIT.md#confirmed-not-in-v053) lists more small ones by group.

### Recording

- [ ] **macOS microphone after a stall or a lost device:** it is early by the length of the gap. A first fix was taken out, because it added silence without a gap. Wanted: a simpler rule that only fills gaps far longer than any late callback, after measuring how late callbacks are on a busy Mac ([recording.md](docs/development/contracts/recording.md)).
- [ ] macOS: the microphone's start time is the arrival of its first block, so it may sit up to 85 ms late against desktop audio.
- [ ] macOS: an error while the microphone stream closes after Stop still makes the recording end as failed.
- [ ] macOS ScreenCaptureKit: when the display sleeps, desktop audio stops with a warning, and a new recording with desktop audio cannot start until it wakes.
- [ ] macOS: `audiocapture-helper --check-permission` crashes on macOS 26. The app never calls it; `backend/check_permissions.py` run by hand does.
- [ ] Linux: when a microphone disappears, PipeWire moves the recording to another one and the app does not say so. **Test mic** does not see a changed default microphone either.
- [ ] Linux: the recorder keeps the last microphone level of a stalled source instead of dropping to zero. The waveform stands still since `v0.5.5`; check whether anything is left.
- [ ] Linux and macOS: Ctrl+C during a stop calls `stop_recording()` a second time, and a hung device query holds a cancel until the recorder is killed.
- [ ] Windows: a driver that hangs while the silent output opens keeps the recorder from acting on Stop and Discard until the app ends it.
- [ ] Windows: a recorder that is held up for more than about 1.4 seconds may add silence to desktop audio. Found with made-up devices.
- [ ] A very wide recording leaves the disk little time: the queue holds 8 MiB, under 3 seconds at 192 kHz with 8 channels. Calculated, not measured.
- [ ] When the app restarts while the old recorder is still saving, the recording appears only after the next refresh or start.
- [ ] A kept capture whose recording was saved can be recovered again, and then the recording is there twice. A capture kept with `keepDesktopTrack` is never removed or offered again.
- [ ] The message after a desktop-only recording without sound says that AvaNevis checks whether the audio can be recovered. There is nothing to recover.
- [ ] A discard waits up to 31 seconds a track when the disk hangs, and a recovered recording has no measured length, so a later cut in its file is not noticed.

### Transcription and speaker names

- [ ] A turn shorter than 0.5 seconds with no longer turn near it, or a short word before a pause that is in no turn, is never transcribed.
- [ ] A word at the border of two turns can be in the transcript twice (`backend/diarization/guided_transcription.py`), and a short word that is said twice there ("go go") can be kept once only.
- [ ] Qwen3-ASR can cut very quiet speech inside a word, and a near repeat such as "yes go yes" across a border can lose a word. Cuts at the quietest moment made 5 of 40 files worse, so they did not ship. Speech that Parakeet leaves out twice stays missing.
- [ ] With little disk space, a file whose time stamps jump in the middle ends with `PARAKEET_RUNTIME_INVALID`, and Parakeet fails at a hole in a damaged recording.
- [ ] With about 100 speakers in one recording the numbering can mix.
- [ ] A cancel that arrives after the transcript was saved is still answered as a cancel.
- [ ] A recording whose save failed can show "Not transcribed" while the app still resumes it.
- [ ] A waiting recording without a saved engine is resumed on the processor after a start, also when NVIDIA is chosen.
- [ ] A Retry fails when the recording changed during the job in a way that loses nothing, such as a cleared name; the next one works. A text edited in the last milliseconds before a new transcript replaces it is not noticed.
- [ ] Windows: when another program holds a finished transcript, the transcription fails and leaves one unused file. Retry works.
- [ ] **Linux without GNOME or KDE: the computer may go to sleep during a recording.** The recorder's blocker (`src/main/recorder/start-recording.js`) asks `org.freedesktop.ScreenSaver`; when no program offers it, as on a plain Hyprland, nothing holds the sleep back and nobody is told. Read in the code and on D-Bus on `2027-01-01`, not seen with a real sleep. `keep-awake.js` has the way around it.
- [ ] `backend/transcription/readable_audio.py`, which decodes a recording to measure it, still runs at normal priority beside a recording.
- [ ] The time a computer sleeps may count against the limit of a job. Try it on a laptop first.
- [ ] Windows: ending a model of an earlier start could in theory hit another program, when the process number changes hands at that moment. Never seen.
- [ ] The speaker program on Linux stops without a clear error on a path that is not valid text, and its archive test does not test our own code.
- [ ] Windows: cancelling the test of Qwen3-ASR leaves a folder with about 32 KB of silence in the temporary folder.

### Summaries and Chat

- [ ] **A dense long recording is summarized twice:** the first try runs into the output limit and is written again more concisely, which takes 34 to 66% of the time and keeps fewer facts.
- [ ] Two copies of the app share the temporary folder. The start of the second one removes the work folder of a summary, Chat answer or speaker job that runs in the first (`src/main/transcription/temp-dirs.js`). It fails and can be started again.
- [ ] A casual request for a language ("And now in Italian: …") is missed when none is held, and the weekday table of a prompt uses the old answer language.
- [ ] Summaries: single values left in another language can pass the check, and the placeholder "Unknown" is not translated.
- [ ] Quotes: at most 8 get a translation, "alle 3 del pomeriggio" as "15:00" is left out, a wrong number in words is not noticed, and `llama-cli` runs add none.
- [ ] Dates: "since", a single weekday, a list of days in one month and "moved from Monday to Friday" are not read as periods. With a date filter, the line names the dates of the question and not the overlap that was searched.
- [ ] "Ask in Chat" stores an empty chat before the first question; an answer from `llama-cli` does not say that it was cut at the length limit; a long question in Chinese or Thai without spaces finds little.
- [ ] A summary, or a retry from the export window, that ends during a capture still reads the open recording once. *Later:* it is one read, and holding it back needs a second "Show" button.
- [ ] A `llama-server` left by a crash is forgotten when it could not be ended twice in one session and a new one starts.

### Set-up, downloads and settings

- [ ] Cancelling a summary set-up that waits still unloads the Chat model. A file lock on the record of installed add-ons ends the set-up with an error. On Windows a locked new model file makes a cancel end as an error. After a damaged record file, the next Speaker Identification set-up deletes its old model folder first.
- [ ] The app's own list of download hosts (`src/ai-addon/download-helpers.js`) is shorter than the one of the packaging checks and does not look at the port of a redirect.
- [ ] A stalled error answer of the model server can hold a job until the request times out (marked `shortcut:` in the code).
- [ ] The check of model files does not look at the change time in `manifest-store.js`, `speakrs-runtime.js`, `qwen3-asr-runtime.js` and `parakeet/catalog-verify.js`.
- [ ] A zip with two names that differ only in upper and lower case is accepted, and on Windows a name with ":" is refused only while unpacking (`validateZipEntries`). Low risk: every archive is checked by SHA-256 first.
- [ ] **Open GPU Acceleration** on the CUDA card scrolls there, but the keyboard focus stays on the button.
- [ ] The warning that a recording gets no transcript can come late after a launch, because the engine is read after the scan.

### Library, windows and export

- [ ] After a lost library file, a scan imports a recording whose transcription had failed or was cancelled as waiting, and it starts by itself.
- [ ] Recordings that an earlier version scanned keep their UTC date.
- [ ] A library that already stored the place behind a linked `recordings/` folder keeps it, so a moved disk shows empty transcripts. Repair it with the data folder work (`4.1`).
- [ ] Windows: when a delete fails because of a file lock, the message shows the full path.
- [ ] The update question also appears when a Chat model is only loaded and nothing runs.
- [ ] Six older windows do not lock the page ([ipc.md](docs/development/contracts/ipc.md)).
- [ ] The row with "Follow playback" scrolls away in a narrow window, which needs a drawing first, and the overflow menu for secondary commands was not built.
- [ ] The result line and the hint on the Record page differ in text colour. For the design.
- [x] Linux AppImage: after a quit a helper of Electron could outlive the mounted image and crash (SIGBUS). Fixed on `2027-01-02`: the image now stays until the last process that uses it has ended ([packaging.md](docs/development/contracts/packaging.md#what-has-to-end-before-a-linux-appimage-may-go), with the rule for v0.6.0). On Omarchy, with little free memory and after a transcription: 8 crashes in 15 quits before, none in 20 after. `.deb` and pacman have no such mount.
- [ ] Linux AppImage: after an update in the app, the old image stays mounted until the new app is quit. The new app inherits it from the old one. It costs no work and no data.

## Speed, held updates, build and code

- [ ] **A transcription that goes on where it stopped** after a quit or a crash; today it starts again. No date (decided `2027-01-01`). It changes stored work, so it needs a design and a review.
- [ ] **Speed findings that wait:** Qwen3-ASR loads its model for each piece of at most 28 seconds (one process for a whole job is a new design); buffers and a watch thread in the recorders; Speakrs keeps the audio twice in memory; small extra model questions before a Chat answer; long transcripts and lists are drawn in full; reading only a part of a transcript, which can change the language that is found; and the low findings of the speed audit.
- [ ] **Measure the slower waveform again** on the laptop, CachyOS and Windows.
- [ ] **FFmpeg `8.1.4`,** for all three systems together or not at all (decided `2026-12-21`). `8.1.2` stays until one source offers it for all ([packaging.md](docs/development/contracts/packaging.md)). Four things found on the way: the GPL text is copied only from the Windows archive, the source offer leaves out the other libraries in the macOS binary, `buildWorkflow` in `legal/FFMPEG-COMPLIANCE.json` points to a missing file, and an `ffprobe` on the user's system is used without a pin.
- [ ] **`q8_0` cache on Linux CUDA:** not measured. On macOS it stays off; measure again when long summaries are no longer written twice.
- [ ] **numpy, onnx-asr and llama.cpp stay in `v0.5.7`** (decided `2026-12-31`, after old and new were compared on Linux: numpy 2.6.0, onnx-asr 0.14.0, llama.cpp `b13865`). numpy 2.6 waits for `numba`, which the Mac runtime needs. onnx-asr 0.14 needs two changed pause limits, else it can invent a sentence; take it with another update that needs a Repair. Look at llama.cpp again when a new model or fix asks for it.
- [ ] **Held until something changes:** Silero VAD v6.3 with the new onnx-asr (no clear gain), Python 3.15 (waits for `cp315` wheels of `onnxruntime`), and shipping `backend/` bytecode (decided `2026-12-24`: held, it saves 3 to 62 ms a call).
- [ ] **Half-size (`fp16`) Parakeet for NVIDIA:** 1.5 GB instead of 2.5 GB. Measure speed and memory with the script that has not run yet.
- [ ] The release workflow does not run the full check of the Windows installer. Decided `2026-12-28`: a later release.
- [ ] `npm run clean:windows-dev -- -Apply` can remove a temporary folder that a job still uses. Only developers run it.
- [ ] One `ffprobe` test is skipped on the hosted Mac (`tests/python/test_compressor.py`).
- [ ] A test fails now and then together with many others: "a rename that never works leaves only the old summary" (`summary-files.test.js`).
- [ ] **Code to tidy:** one shared scope for all renderer scripts, the Swift helper's single file, `src/renderer/index.html`, and two copies of the rule for a transcript's header lines (`src/main-process/transcript-speech.js`, `backend/summaries/summary_pipeline.py`).
- [ ] **Names that look unused:** `diarize-transcript`, `install-gpu`, `ensure-compatible-gpu-runtime`, `classifyRecorderStdoutChunk`, export names of `src/ai-addon-state.js`, and `_add_meeting_direct`, `delete_permanently` and `list_captures_without_manifest`, which only tests call. Three page scripts have their own format for size, speed and time.
- [ ] Review the recording-preflight trusted-renderer-sender observation as a separate security task.
- [ ] Consider the Python modernization plan as a separately reviewed change.

See the [documentation index](docs/README.md) for user guides, development contracts, and historical records.
