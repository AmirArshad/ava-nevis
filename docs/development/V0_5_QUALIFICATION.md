# AvaNevis 0.5.0 Qualification Record

> **v0.5.0 was published on 2026-12-14** from `47e3953`. The entries below keep their original wording. Open checks are tracked in [todo.md](../../todo.md).

This document records platform qualification results on `release/0.5.0` prior to the final `0.5.0` version cut (`package.json` remains `0.4.1` until cross-platform release cut).

## v0.5.6 checks on four computers (`2026-12-30`)

Signed builds of the release workflow, driven by script on test profiles; never the installed app or a real library. No fault was found that loses a recording, a transcript or a setting. macOS, CachyOS and the laptop ran `24770e96`, Windows `97089191`; the small faults found were fixed in between and after. The changed windows of `6b7b8114` (run `52867105887`) were looked at again on Windows and macOS. After that commit only the release notes changed.

| System | Passed | Not tested |
|---|---|---|
| Windows 11, RTX 4070 | Update from a `v0.5.5` profile with a forced end, Repair from `v0.5.4`, record, discard, recover, Test mic, Persian with speaker names, Retranscribe, Qwen3-ASR on the graphics card, a damaged file, summary, Chat, Store package on a computer without NVIDIA | Blocked microphone access, Store package with CUDA 13, WACK, a real unplug |
| macOS 26.7.4, M4 Pro | The same main path, desktop audio with a pause of 40 s in both ways of capture, signature and notarization | First permission question, a real microphone |
| CachyOS, RTX 4070 | Recording and transcription during "Update your models", Pause and Remove in a real download, update from the real `v0.5.5` AppImage with a local feed | Installed package, real microphone |
| Omarchy laptop, i5-4308U, no NVIDIA | Processor use after the start (1.8 % of a core, before 37 to 44 %), set-up, too little space, TinyASR and Parakeet on the processor (21:53 of Persian in 103 s) | Update panel in the installed package |

**Update after the release (`2026-12-31`, macOS):** the published `v0.5.5` in a separate folder with a new profile found `v0.5.6` on GitHub, showed the short notes, downloaded it and installed it. The updated app has a valid signature and starts on the same profile. The app's own restart was held back, because it would have opened the real library. The profile had no recordings.

The owner took the Persian conversation as passed from the iPhone app. No one did checks by hand: a headset in call mode, refusing desktop audio on the Mac, Chat with VoiceOver.

## v0.5.5 Phase 6: macOS (`2026-12-29`)

Run by script on the packaged app with test profiles of its own and made-up speech from a system voice. The checks on `d8473e11` used no microphone; the short check of the `0.5.5` build at the end did. The installed app and its data were not used, and nothing was installed over it. Each check ran once.

**Code under test.** The signed and notarized DMG of `d8473e11`, from **Build & Release Installer** run `52489137852`. It reports version `0.5.4`: the version was set to `0.5.5` afterwards (`dc73953e`), and that build had the short check below. The `v0.5.4` side of each comparison is the published `v0.5.4` DMG.

**System.** Apple M4 Pro, 48 GB, macOS `26.7.4`.

**Outcome:** no fault that loses data or breaks a core flow was found, and no code was changed. A long microphone recording, device changes, VoiceOver, a first start on a clean Mac and an install over `v0.5.4` in Applications were not tested.

**Gates.** Full suite on `d8473e11` with Node `24.24.0`: JavaScript 5,189 tests, 5,171 passed, 0 failed, 18 skipped; Python 5,035 passed, 36 skipped, 8 subtests; both syntax checks clean. **CI - Tests & Validation** with `qualify_installers` (run `52491446316`) passed on all three systems. An earlier run that failed (`52437908040`, at `12c5af89`) had two timing tests fail, one on Windows and one on Linux; `d8473e11` changed those tests and its push run passed. The DMG matches its update file, is accepted by Gatekeeper as a notarized Developer ID, and passes `stapler validate`. It is 297 MB against 1,006 MB for `v0.5.4`, from the stronger compression (`302e94f1`); the app in it is 878 MB against 929 MB.

| Check | Result |
|---|---|
| Upgrade of a `v0.5.4` library (checklist step 2, without installing over the app) | Passed. Recordings, speaker names, title, summary and chat are all there |
| Repair (step 3) | Passed. Chat refused a question first and asked for Repair. Summaries & Chat (17.6 MB) and Qwen3-ASR (19.4 MB) fetched the runtime only; Parakeet asked for none. Offline, with the Qwen3-ASR runtime moved aside so that Repair had something to fetch, its card and the download list said that it was not repaired and what to do, and so did the card of a Summaries & Chat model that could not be downloaded. Online again, Repair ended ready. An engine with nothing missing also repairs without network |
| Both engines (step 5) | Passed. Parakeet v3 gave the same text as `v0.5.4` and opened by itself; Qwen3-ASR with custom vocabulary spelled a name right, and only its **More details** shows the vocabulary |
| Summary and Chat (step 7, on an imported recording) | Passed. Summary with speaker names, a new Chat question, and the citation opens the recording at that time |
| Search and export | Passed. Search finds matches and says when there are none; TXT, MD, SRT, VTT and JSON have the names and valid times; the data ZIP (30 files) tests clean |
| T1, part | Passed for the question before a new transcript: **Cancel** changes nothing, **Replace transcript** commits and marks the summary out of date. **Save a copy first** and the 10-minute recording with both sources were not run |
| T3 | Passed. After **Discard** a restart offers nothing. On a full 300 MB volume the warning appears, the recording is offered for recovery and recovers, also after a force quit, and **Discard** leaves no capture files |
| T4 | Passed. MP4, MOV, M4V, MKV, WebM, AVI and M4A import and are transcribed; a video without audio and a 4 KB WAV that claims 1 Hz are refused with their sentences; WAV, MP3 and Opus import; the source files are unchanged |
| T5 and step 8 | Passed. After delete, restart and restore the files are byte for byte the same, with names, summary, search, audio and citation. **Delete now** removed only the chosen recording, also after a restart |
| T6 | Passed. Five kills during a delete and five during a restore (10 to 180 ms): each time one whole recording in one place. None of the kills is proven to have landed in the middle of a file operation |
| T8 | Passed. With two recordings in Recently Deleted, `v0.5.4` opens the library, searches and renames; back in `v0.5.5` both restore, 18 files identical |
| T9 | Passed, with the stored dates set 40 days back instead of the system clock forward: nothing is removed at the first start |
| T10, offline half | Passed (the Repair row above). The blocked-host half was not run: it needs a change to the system's host list |
| T11, keyboard | Passed. List, open, player (Space, arrows, Home, Option+Up and Option+Down), transcript times and speaker names are reached and worked by keyboard, with a visible focus. No screen reader was run |
| T12 | Passed on macOS, offline. The bundled faces load; a Persian title and Persian and mixed lines, typed into a test transcript, read correctly |
| First start on an empty profile | Passed. Parakeet is downloaded and set up; a quit on the audio step reopens on it; after **Skip** it stays closed |
| Recording, desktop audio only | Passed. The one-time note, capture by the Core Audio tap, an Opus file and a correct transcript |
| Step 9, part | A 3-minute desktop-only recording took 1,076 ms to stop on `v0.5.4` and 1,102 ms on `v0.5.5`; both saved. `F_FULLFSYNC` is accepted for a file and its folder on APFS. The 10-minute recording with the microphone was not run |

**Minor faults seen** are listed in [todo.md](../../todo.md) under v0.5.5.

### Short check of the `0.5.5` build (`dc73953e`)

The signed DMG of **Build & Release Installer** run `52500419018`. Only the version changed since the build above, so nothing else was repeated.

| Check | Result |
|---|---|
| The file and the app | Passed. The DMG matches its update file, Gatekeeper accepts it as a notarized Developer ID, `stapler validate` passes, and the app reports `0.5.5`. It ran from a copy in the test folder |
| A copy of the upgraded test profile | Passed. All 11 recordings, the speaker names, the summary and both chats are there, and no engine asks for Repair |
| Microphone and desktop audio, about 60 s (part of step 4) | Passed. Built-in microphone and speakers, output volume 45 and put back afterwards, two sentences played near the start and near the end. 59.9 s of Opus with both sources, and Qwen3-ASR has every played word: "The first item today is the orchard inventory. We counted one hundred and twelve apple crates." and "Before we finish, the museum visit moves to Thursday afternoon. Marta will book the tickets." Both level displays moved. In the file the microphone's copy of the played sound comes about 90 ms after the desktop track, the same at both ends, so there is no drift. It was measured, not listened to. It is unchanged from `v0.5.4`: a 15 s pair made one right after the other with the same clip, devices and volume gave 90.1 ms on `v0.5.4` and 90.0 ms on `0.5.5`; both were deleted afterwards |
| Microphone only, about 20 s | Passed. 20.1 s of Opus, and the transcript has the first sentence |
| Summary and Chat on the first of them (step 7) | Passed. Both match what was played, and the citation opens the recording at 0:36 |
| Clean-up | Both recordings, their transcripts, the summary and the chat are deleted from the test profile for good |

### Retest of the fixes on macOS (`1a9f92c7`)

The signed DMG of **Build & Release Installer** run `52510360972`, from a copy in the test folder with copies of the test profiles. It holds the fixes for what Phase 6 found on both systems (`2c4bd536` to `23eebb21`, listed in [todo.md](../../todo.md)). Only what they change was checked, each once.

**Gates.** Full suite with these fixes on the Mac: JavaScript 5,201 tests, 5,183 passed, 0 failed, 18 skipped; Python 5,035 passed, 36 skipped. The push run `52509673702` passed. In the run with `qualify_installers` (`52512144783`) the packages and installers of all three systems passed, and two tests of the search service failed on Linux. They depended on the speed of the computer; the tests are repaired (`43feabcc`) and the app did not change.

| Check | Result |
|---|---|
| The file and the app | Passed. The DMG matches its update file, Gatekeeper accepts both as notarized, and the app reports `0.5.5` |
| Summaries & Chat with a `v0.5.4` library | Passed. The header says "Needs repair" before Repair and "Ready" after it |
| No note about low memory on the Qwen3-ASR card | Passed, but weak: about 4.08 GiB counted as free a minute later, and the old note needed less than 4 GiB, so the old build might have shown none either. The rule itself is covered by a test |
| Recording of 20 s with both sources | Passed. The line changed by itself to "Transcript ready." after about 7 s, and every played sentence is in the transcript |
| Cancel | Passed. The line says only "Recording saved" and the audio is kept. It was cancelled 0.6 s after Stop, before the model was seen to work, so a cancel in the middle of its work was not seen |
| Chat source over two lines | Passed. Both lines are highlighted and their neighbours are not |

Both recordings are deleted from the test profile for good. What a screen reader says was not checked by ear.

**Not tested, and still open for a person:** a person speaking into the microphone and listening to the result; the 10-minute recording with both sources (steps 1 and 9, T1); unplugging a microphone and 15 quiet minutes (T2, step 6); a call-mode headset; denied permission for desktop audio or the microphone; the chosen microphone after a change of devices (step 10); VoiceOver in Chat and for T11; a first start without internet on a Mac that never had the app; installing over `v0.5.4` in Applications; T10 with our host blocked; removal after 30 real days; an in-app update, which needs a published release.

## v0.5.5 Phase 6: Omarchy laptop (`2026-12-29`)

Run by script on the packaged app with a test profile, each check once. The profile of the owner was not changed (same checksum), nothing was installed and nothing was built there.

**Code under test.** The AppImage of `d8473e11` from **Build & Release Installer** run `52489137852`, started as it is. It reports `0.5.4`; only the version changed for `0.5.5` (`dc73953e`), and the `0.5.5` AppImage was started later, in the [retest](#retest-of-the-fixes-on-the-omarchy-laptop-1a9f92c7).

**System.** Intel Core i5-4308U (2 cores, 4 threads), 7.7 GiB, Intel integrated graphics, no NVIDIA card. Omarchy `4.6.3`, kernel `7.3.11-2`, Hyprland `0.57.2`, PipeWire `1.6.12`.

**Outcome:** no recording was lost, the app always started and transcription worked. One part of one check failed: Settings offers Parakeet on an NVIDIA card where there is none. `v0.5.4` has the same menu code.

| Check | Result |
|---|---|
| Start, first-run setup | Passed. Parakeet for the processor: 669 MB, ready in 43 s |
| Transcription, import, search | Passed. The two-speaker clip, an MP4 and an MP3; the saved results name the processor |
| Microphone and desktop audio, 20 s | Passed. 20.5 s, both tones whole and in place |
| Speech from the speakers into the microphone | Passed. 46 of 47 words are in the transcript |
| Parts that need an NVIDIA card | **Failed in one part.** Summaries, Chat, Speaker Identification and the graphics card are shown as unsupported, and a CUDA request is refused without using the processor. The menu "Run Parakeet v3 on" still offers "NVIDIA GPU (CUDA)": choosing it shows "Not set up" and offers a download of up to 4.09 GB. "CPU (int8)" brings "Ready" back. The download was not started |
| Export, data ZIP | Passed. Five formats with times; the ZIP (15 files) tests clean |
| Delete, restart, restore, **Delete now** | Passed. Restored byte for byte; only the chosen recording was removed |
| Discard; force quit and recovery | Passed. Nothing is saved after **Discard**. After a force quit the recorder finished the file itself, and the next start took it in and transcribed it |
| Native Wayland window, tray icon | Passed. The icon is drawn; its menu was not tried |

**Performance on this laptop.** The `2026-12-13` numbers are from `release/0.5.0` ([section 15](V0_5_PERFORMANCE_BASELINE.md)). Another program used the processor now and then; the first and third rows were measured under that load.

| Measurement | `2026-12-29` | `2026-12-13` |
|---|---:|---:|
| Start to usable, unpacked, empty profile, median of 3 | 2.32 s | 2.59 s |
| Start to usable, AppImage, median of 3 | 4.13 s | — |
| Memory 0.5 s after the start (RSS, 9 processes) | 914 MiB | 762 MiB |
| Memory 30 s after the start (RSS / PSS) | 680 / 312 MiB | — |
| Processor when idle | about 3% of one core about 34 s after the start; 0.02 to 0.09% once settled (measured again the same day) | — |
| Parakeet, clip of 14.22 s, first after a start / second | 18.1 s / 12.96 s | 11.28 s (which of the two is not known) |
| Parakeet, clip of 3 min 5 s, one run | 48.9 s (3.8 times real time) | — |
| Peak memory during that (RSS / PSS) | 2,297 / 1,909 MiB | — |
| Qwen3-ASR 0.6B on the processor, clip of 14 s | 17.6 s, text exact | — |
| Processor during a 20 s recording | 35 to 45% of one core | — |
| Stop until saved, 20 s recording | 1.4 s | — |

The window stayed usable during a transcription: a click took 19 to 87 ms (medians), 240 ms at worst, with two stalls of 335 and 487 ms just after the import.

**Memory is not a fault of `v0.5.5`.** On the Mac, `v0.5.4` and `0.5.5` were started side by side on empty profiles, twice: 534 and 534 MB against 554 and 544 MB for all processes, and the main process uses 228 to 231 MB in both. **The short clip** was not compared with `v0.5.4` on this laptop. A likely cause is the second reading of speech that the model leaves out, which is new in `v0.5.5`.

### Retest of the fixes on the Omarchy laptop (`1a9f92c7`)

The `0.5.5` AppImage of run `52510360972`, started as it is; size and checksum match its update file. Only what the fixes change was checked, each once, with test profiles.

| Check | Result |
|---|---|
| Start on an empty profile | Passed. The app reports `0.5.5` |
| First-run setup | Passed. Summaries & Chat says what it needs and shows no model menu; Parakeet on the processor was ready in under 50 s |
| No NVIDIA choice in Settings | Passed. "Run Parakeet v3 on" is not shown |
| A saved NVIDIA choice | Passed in what the app does: the choice is still shown, an import is refused, the processor is not used and no recording is added. "CPU (int8)" makes Parakeet ready and the menu goes away. **The wording did not match:** the import window stops earlier with its general text ("Set up transcription in Settings > Transcription first. …"), so the new sentence about the NVIDIA card came only from the import call itself. The text is true and leads to the right page; it is on the list for `v0.5.6` |
| Recording of 20 s | Passed. 20.4 s saved, and the line changed by itself to "Transcript ready." after 17 s |

The recording is deleted for good, and the profile of the owner was not changed.

**Not tested:** the `pacman` and `.deb` packages, an update and an older library, unplugged or changed devices, a long recording, sleep, the tray menu, system file dialogs, a person speaking, and how a recording sounds.

## v0.5.5 Phase 6: CachyOS (`2026-12-29`)

Run by script on the packaged app with a test profile, each check once, in about 16 minutes with downloads. The profile of the owner was not changed (same checksum), and nothing was installed or built.

**Code under test.** The signed `0.5.5` build of `1a9f92c7`, run `52510360972`. Size and checksum of the AppImage match its update file.

**System.** RTX 4070 12 GB, driver `620.85.02`, kernel `7.4.0-6-cachyos`, Hyprland (native Wayland window), PipeWire `1.6.12`, a USB microphone and HDMI output.

**Outcome:** no fault that stops the release. The NVIDIA paths, which neither the Mac nor the Omarchy laptop has, work.

| Check | Result |
|---|---|
| Start on an empty profile | Passed. The app reports `0.5.5` |
| NVIDIA choice for Parakeet | Passed. Settings offers it right after the first start. While it is not set up, an import is refused, the processor is not used and nothing is saved: "Parakeet v3 is not ready on the NVIDIA graphics card. Check it in Settings > Transcription, or choose CPU (int8) there." |
| Repair of models from `v0.5.4` | Passed. Parakeet on NVIDIA 42 s, Qwen3-ASR 0.6B and 1.7B about 12 s, Summaries & Chat about 40 s, then all "Ready". Speaker Identification needs none |
| Parakeet, Qwen3-ASR 1.7B, search | Passed on the graphics card: the saved results name `cuda` and the processes held 2,940 and 2,904 MiB on it. Both texts are right |
| Summary and Chat, Qwen3.5 9B | Passed on the graphics card. The Chat source opens the right recording with the passage highlighted |
| Speaker Identification | Passed on the graphics card with a clip made for it: two speakers, split at the right place, and a name stays after a restart. The clip in the repository gives one speaker, as in October |
| Microphone and desktop audio, 20 s | Passed. 20.096 s, both tones whole and in place |
| Discard | Passed. Nothing is saved and nothing is offered for recovery |
| Desktop audio alone while nothing plays | As designed: a quiet file is saved, because Linux delivers silence (recording contract). The app does not say that it heard nothing. The check list expected a message and was wrong for Linux |
| Desktop output removed while recording | Passed, with a temporary virtual output: one warning, the audio before it is kept, Stop works |
| Look, and the package verifier | Passed for the unpacked app, AppImage, `pacman` and `.deb` |

**Processor use,** all app processes, share of one core: 0.12% when idle (60 s from 30 s after the start), 15.9% while recording, about half of it the GPU process that draws the window.

**Not tested:** installing a package, an update over an installed app, the tray, a real device unplugged, a long recording, and how a recording sounds.

## v0.5.5 Phase 6: Windows (`2026-12-29`)

Run by script on the unpacked app with test profiles, each check once, in about 22 minutes with the Repair downloads. The library of the owner and the installed app were not used (same checksum), and nothing was installed or built.

**Code under test.** The `0.5.5` build of `1a9f92c7`, run `52510360972`. Size and checksum of the installer match its update file; it was unpacked, not run. The `v0.5.4` side of the update is the published installer, unpacked the same way.

**System.** Windows 11 Pro build 26320, RTX 4070, driver `621.47`, CUDA 13.5.

**Outcome:** no fault that stops the release. All ten checks of the list passed.

| Check | Result |
|---|---|
| Start on an empty profile, first-run setup cut off and opened again | Passed. The app reports `0.5.5` and offers Parakeet on the NVIDIA card right after the start |
| A library made with `v0.5.4` | Passed. Recordings, speaker names, summary and chat are the same, 13 files byte for byte; search finds both recordings and the set-up does not come back |
| Repair | Passed. Parakeet on NVIDIA 39 s, Qwen3-ASR 1.7B 17 s, Summaries & Chat 39 s, then "Ready". Speaker Identification needs none |
| Import before the Repair of Parakeet on NVIDIA | With the NVIDIA version alone, or with NVIDIA chosen in Settings, the import is refused with "Parakeet v3 needs repair. Close this window, repair it in Settings > Transcription, then import again." With the processor version set up too and nothing chosen, it runs on the processor without a message |
| Parakeet, Qwen3-ASR 1.7B, search | Passed on the graphics card (`cuda` in the saved results, the processes in `nvidia-smi`). One name was heard as "Zaira" instead of "Zyra" by Qwen3-ASR |
| Summary and Chat, Gemma 4 12B | Passed. The Chat source opens the right recording with the passage highlighted |
| Speaker Identification | Passed. Two speakers; a name stays after a restart and is used in the summary |
| Microphone and desktop audio, 20 s | Passed. 20.32 s, both tones whole and in place |
| Discard; desktop audio alone while nothing plays | Passed. Nothing is saved; "No desktop audio was recorded…" |
| Delete, restart, restore, **Delete now** | Passed. Four files came back identical; only they were removed |
| Export, data ZIP | Passed. Five formats with names and times; the ZIP (39 entries) tests clean |
| Look of Record, History, Chat and Settings | Passed |

**Processor use,** all app processes, share of one core: 0.26% when idle, 48.2% while recording, 32% of it the GPU process and 15% the page.

**Not tested:** the installer itself, SmartScreen, the Store package, a device unplugged or switched off, a recording longer than 20 s, a download cut off, and how a recording sounds. The hosted run `52512144783` installed, started and removed the installer of the same code.

## v0.5.4 Phase 5: check of the signed build on macOS (`2026-12-25`)

A short check on purpose: each check ran once, by script, on the packaged app, with test profiles and made-up recordings spoken by the system voices. Only the cache measurement at the end ran three times per cell.

**Code under test.** The build is from `f9c2773c`. The commits that came after it on the branch, up to `eca0e493`, change one recorder file that only Windows uses and the package list of the Linux `.deb` with its verify script. macOS uses neither, so the app was not built again. The package version was still `0.5.3`. The full suite is on record for this code from Phases 4 and 4b and was not repeated, because this phase changed no code.

**System.** Apple M4 Pro, 48 GB, macOS `26.7.4`. The output volume was at zero during every recording: desktop audio is captured before the volume control, so the recordings were silent in the room.

**Outcome:** the finished app works on the Mac, and nothing needed a fix. The quantized cache for Summaries & Chat stays off on macOS. Open: notarization, which belongs to the release.

| # | Check | Result |
|---|---|---|
| 1 | `npm run build:mac` with an empty `build/resources`, then both verify scripts | Passed. The build, `verify:mac:packaged`, `verify:mac:installer` and `codesign --verify --deep --strict` all exit 0. Signed with the Developer ID certificate and a secure timestamp, and not notarized, so Gatekeeper refuses it as expected ("Unnotarized Developer ID"). DMG `1,007,225,359` bytes, SHA-256 `2bf24f267f346f5fb4865b9fd859208a3329568abbae53f9b7604e0dd94e5c09`. ZIP `952,991,887` bytes, SHA-256 `a4e4a3cf76606fa0623f9e6ab8dcc47ab6ce6ddc323453bcaafdec77a6a30c25`. The build took 23 minutes, 19 of them for signing |
| 2 | First start with an empty profile | Passed. The language step is the first of five. With Persian alone Qwen3-ASR is recommended, Parakeet v3 says "Can’t transcribe Persian", and Record will start with Persian. With Persian and Bulgarian each engine names the language it can take, and Record starts with Auto-detect |
| 3 | No transcription model installed | Passed. Record and the prompt before a recording say "Transcription isn’t set up" and name no engine. A 9 s recording of desktop audio is saved as audio only |
| 4 | The set-up button in Chat, as the first opening of Settings | Passed. It lands on the Summaries & Chat card, with the focus on the card and the card in view |
| 5 | Qwen3-ASR 0.6B set up with its Download button in Settings and chosen there, then **Transcribe** on the audio-only recording | Passed. Set up in 22 s. The recording was transcribed with Qwen3-ASR in 4 s, word for word |
| 6 | A profile with the models of an older install: Repair of the summary runtime | Passed in 6 s, to `llama.cpp` `b13171` |
| 7 | Import of a WAV, an MP3 and an Opus file | Passed. English, Italian and German speech, each transcribed correctly with Parakeet v3 in 3 to 6 s, with the right language found |
| 8 | Summaries with Qwen3.5 9B | Passed. The Italian recording got an Italian summary with one click (25 s) and an English one after English was chosen; the English recording got an English one. Each saved summary has its run stats (runtime build, context size, one chunk, two prompts, no second try) |
| 9 | Chat | Passed. An English question was answered in 10 s with three sources. "Please answer in French from now on. When does the shop open?" was asked ten times, each in a new chat: ten answers in French, each with a source. None of them left out a paragraph, so the note for a left-out paragraph, and its copy and export, were not seen in the app; they stay covered by tests. The ZIP export held all eleven chats and no local path |
| 10 | A download that breaks and goes on: the smallest summary model (`2,556,640,128` bytes) through a local proxy that cut the connection once, after 900 MB | Passed. The download went on by itself from the partial file. The second connection carried 1,668 MB, and 2,568 MB passed the proxy in all, so nothing was fetched twice. The model was verified and ended Ready |
| 11 | Recorder timing after a held helper: ScreenCaptureKit forced, the helper held for 5 s during a 51 s recording of desktop audio with a beep every half second | Passed. The beeps after the hold are 0.1 ms from the place of those before it, and the file is as long as the recording within 0.01 s. The three beeps the system kept during the hold are in their place; the seven that played during the rest of the hold are missing, as expected. A run without a hold found all 98 beeps, also within 0.1 ms. ScreenCaptureKit was forced in a copy of the built app; the build in `dist` was not changed |
| 12 | A library made with the published `v0.5.3` (three recordings), opened with the new build | Passed. The set-up did not come back, all three recordings are listed, a search finds each of them (English and Italian words), a transcript opens, Parakeet v3 is ready without Repair, and "your languages" is filled in with English. A new import works beside the old recordings. All 13 old recording files have the same hashes as before; only the library file changed, for the new recording |

### Quantized cache for Summaries & Chat on Metal (slice `5.2`)

The pass limits were written down before the first run. `q8_0` counts as clearly good only when every run finishes; when it finds at most one planted fact fewer in the long prompt and at most two fewer in the summaries; when it reads and writes at 95% or more of the default speed, a summary takes at most 10% longer and needs at most one second try more; when it saves at least 300 MiB; and when the prompt cache costs under 1% of a summary. Otherwise it stays off.

Qwen3.5 9B was measured, the only model of the list in `src/ai-addon/summary-kv-cache.js` that is installed on this Mac. `llama.cpp` `b13171` on Metal, a context of 32,768, the server flags the app itself uses, a fresh server for every run, and the two cache types took turns. The text is a made-up meeting of 76 minutes with 12 planted facts.

**Test A, one long prompt** (29,992 tokens, 12 questions), the method of the Windows measurement:

| Three runs each | Default cache (`f16`) | `q8_0` |
|---|---|---|
| Facts recalled, of 12 | 12, 12, 12 | 12, 12, 12 |
| Reading the prompt, tokens/s | 361, 353, 352 | 356, 355, 352 |
| Writing the answer, tokens/s | 31.1, 31.0, 30.9 | 34.3, 34.1, 34.0 |
| Memory of the server after loading, and at its highest, MiB | 1,278 and 1,514 | 801 and 1,037 |

**Test B, the app's own summary** of the same text, with the `detailed` profile and the run stats:

| Three runs each | Default cache (`f16`) | `q8_0` |
|---|---|---|
| Facts in the summary, of 12 | 12, 6, 11 | 7, 7, 12 |
| Time, s | 365, 388, 337 | 388, 373, 451 |
| Second tries | 2, 2, 1 | 2, 2, 3 |
| Splits | 0 | 0 |
| Highest memory of the server, MiB | 2,481 | 2,012 |
| Time between two requests, as a share of the summary | 0.1% | 0.1% |

**Decision: the cache stays off on macOS,** as it ships today, and no code changed. Test A passed every limit: the same facts, the same reading speed, 10% faster writing and 477 MiB less memory. Test B missed two limits: the three `q8_0` summaries found 26 facts against 29 (the limit was two fewer), and they needed 7 second tries against 5 (the limit was one more). Its other limits held: every summary finished, and the middle one took 6% longer. The memory is the process's own (`phys_footprint`); the model file is mapped from disk and is not in it. The time between two requests is an upper limit for the prompt cache, which removed and stored entries of 210 to 766 MiB in every run with both cache types.

What stands behind the miss is not the cache alone. In every one of the six summaries the first try of the first chunk ran into the output limit of 2,600 tokens and was written again more concisely, and the shorter second version keeps fewer facts: three of the four runs in which both chunks were written again found 6 or 7 facts (the fourth found 12), and the two runs that kept one chunk as first written found 11 and 12. With `q8_0` the second chunk was written again in 3 of 3 runs, with the default cache in 1 of 3. Three runs cannot tell whether that is the cache or chance, so the result is "not clearly good". Between 34% and 66% of the time of each summary went into first tries that were thrown away; that is the open item about long recordings in `todo.md`, and the measurement is worth repeating once it is solved.

**Not tested on the Mac in this phase:** notarization and the first opening of a downloaded DMG; a recording with the microphone, which would have recorded the room at night (desktop audio only); an unplugged microphone or output, sleep and a headset; Speaker Identification; a Retry from Qwen3-ASR back to Parakeet v3; a summary with a second model, although one was downloaded; the other three models of the cache list, which are not installed here; and the Chat note for a left-out paragraph, which did not come up in ten tries.

**For a person at the Mac, optional, nothing waits for it:** open the DMG from `dist` once and drag the app out, to see the window and the Gatekeeper message of a build that is not notarized; make one recording with the microphone and desktop audio and unplug or switch the microphone in the middle; close the lid for a minute during a recording; and ask Chat a question whose answer ends in a remark about something the recordings do not say, to see the note below a shortened answer and its copy button.

## v0.5.4 Phase 6: short check on Windows (`2026-12-25`)

A short check on purpose: each check ran once, by script, on the packaged app. It is not a qualification round like the one for `v0.5.3`. All runs used test profiles and synthetic speech.

**Code under test.** Checks 1 to 4 ran on the build of `0b96d947`. The app was then built again from the fix `e4df6375`, pushed as `2ed5abcc`, and checks 1 and 5 to 9 and the Store checks ran on that build. The two builds differ in one file of the recorder, `backend/audio/windows_silent_output.py`. `a0df5b38` changed only comments and documents after that.

**System.** Windows 11 x64 (build 26300), NVIDIA GeForce RTX 4070 `12 GB`, driver `621.47`, CUDA 13.5. The package version was still `0.5.3`.

**Outcome:** the app works on Windows, and so does the Store version. One fault in the new code for desktop audio was found and fixed.

| # | Check | Result |
|---|---|---|
| 1 | Installer from an empty `build/resources`, then start the app | Passed on both builds. Final installer `204,836,697` bytes, unsigned |
| 2 | First start with Persian and Bulgarian picked | Passed. The language step comes first and names an engine for each language: Parakeet v3 for Bulgarian, Qwen3-ASR for Persian. The graphics card step did not appear, because CUDA 13 is already installed here |
| 3 | Quit during the download of the smallest summary model (`2.38 GB`), start again, download again | Passed. No partial file was left, the model was not shown as installed, and the second download ended ready |
| 4 | A library made with `v0.5.3`, opened with the new build | Passed. The old recording is listed, search finds it, and the set-up did not come back. Parakeet on the processor gave readable Italian with one word missing, as `v0.5.3` does. Retry with Qwen3-ASR 1.7B on the graphics card gave complete Italian in 7.6 s. The summary was in English, and the Chat answer had a source |
| 4 | The check of `5.16` with the app's own Python | Passed. No overflow, so the exact setting stays off and speed is as before |
| 5 | 20 s with microphone and desktop audio, tones at 5 and 18 s, transcribed on the graphics card | Passed. The file is 20.20 s long and both tones are whole. They are 13.000 s apart, played 12.997 s apart. Speech played at a low level kept its place within 1.2 ms |
| 6 | Desktop audio alone while nothing plays | **Failed first**, passed after the fix below. The message appears and the next recording works |
| 7 | The recorded output is switched off during a recording with the microphone | Passed. One warning, the audio from before is whole, and the stop works. Switched off by script; a pulled headset was not tried |
| 8 | 15 minutes with microphone and desktop audio, half of the processor cores busy in between | Passed. The file is 900.20 s long. The tones, at 65 and 890 s, are 824.93 s apart, played 824.94 s apart. Four stretches of quiet speech in between kept their place within 0.6 ms, so no silence was added while something played |
| 9 | Two minutes of sleep during a recording | Passed. The PC slept for 113 s and a wake-up timer woke it. The stop worked, and the tones from before and after the sleep are whole. The file is 45.8 s long for 152 s by the clock: the time asleep is left out on both tracks. Recorded from the Realtek output, because a monitor that switches off takes its audio output with it |

**Store version**, with the test identity and unsigned:

| # | Check | Result |
|---|---|---|
| S1 | `npm run build:msix` and `npm run verify:msix` | Passed for the package and the unpacked app. `695,784,053` bytes, SHA-256 `56a96544d3962accc6cf937182b07e0f8e041caf3b0d933bdb65d405081fa0f2` |
| S2 | Unpacked Store app in a new test profile | Passed. With Persian picked the set-up says that Persian needs Qwen3-ASR, which is not in this version, offers Parakeet v3 with "Can’t transcribe Persian", and can be finished. The Italian import gave readable Italian on the processor, an English summary, and an English Chat answer with a source. Summary and Chat used `llama-server`; the one-shot `llama-cli` path did not run |
| S3 | The package in Windows Sandbox (Windows 11 build 26100, no graphics card) | Passed. Installed, started from the Start menu entry, Parakeet v3 set up in the app, and one import transcribed on the processor in readable Italian. Data only in the package's own folder. The package was signed for the guest with a throwaway certificate that only the guest trusted |

### Fault found and fixed: silence on the desktop was not recognised

A desktop-only recording in which nothing played was saved as a silent file, without the "no desktop audio" message that `v0.5.3` shows. The silent output stream that is new in `v0.5.4` keeps audio blocks coming, and the recorder took only exact zeros for silence. On this PC silence arrives with noise of 1 step of 32,768 on seven of the eight outputs and of 2 steps on one. So silence was never recognised, and the clock never measured a pause. A block with no sample above 2 now counts as silence. New tests cover silence with this noise. The full Python suite passed on the fix: `3,958` passed and `79` skipped. Limit: the value was measured on one PC. On a device with louder noise a silent file would still be saved.

**Hosted runs:** the tests on Windows and Linux passed at `2ed5abcc` (run `51697942946`).

**Not tested on Windows:** signing, a PC with only CUDA 12 or without VNNI, Bluetooth headsets, a headset pulled out by hand, outputs at 96 and 192 kHz, exclusive-mode players, a library file held by another program, long paths, a build from a path with spaces, recording in the Store version, and the Windows App Certification Kit.

## v0.5.4: short check on CachyOS (`2026-12-25`)

A very short check on a real CachyOS desktop, by script, each check once: only what WSL could not show, which is the desktop, real sound devices and the graphics card. It is not a qualification round. All runs used a test profile.

**Code under test:** `d9d819e5`, package version `0.5.4`. **System:** CachyOS with kernel `7.4.0-4-cachyos`, Hyprland `0.57.2` on Wayland, PipeWire `1.6.12`, WirePlumber `0.5.21`, NVIDIA GeForce RTX 4070 `12 GB` with driver `620.85.02`.

**Outcome:** the app works on this desktop, and nothing needed a fix.

| # | Check | Result |
|---|---|---|
| K1 | `npm ci`, `npm run build:linux`, the packaging check for all four forms, then start `dist/linux-unpacked` | Passed. AppImage, `.deb` and pacman package have version `0.5.4`. The window is a native Wayland window, the tray icon is active, and the start-up checks pass. The app logged no error of its own; Chromium wrote one line, that Wayland "is not compatible with Vulkan" |
| K2 | Record 20 s with the default microphone (a USB webcam) and the default output (HDMI), with a quiet 1,000 Hz tone of 6 s on the output | Passed. The file is 20.2 s long, with 0 gaps filled for both sources. The tone is there while it played, and the sound of the microphone at about -40 dB before and after it. Only length and level were looked at, and the recording was deleted right after |
| K3 | The synthetic English speech file of the tests, transcribed with Parakeet v3 on the graphics card, then search | Passed. Every sentence is there; one name is spelled "Zyra" instead of "Zira". Search finds a word of it. The saved result names `cuda`, and the driver listed the app's speech process with up to 3.0 GB. The app's log does not name the device |
| K4 | One summary and one Chat question with Qwen3.5 9B on the graphics card | Passed. The summary took 4.8 s, the Chat answer 7.1 s with the model load, and it is right and has its source. `llama-server` used 6.3 GB on the card. The summary gave two tasks to a speaker by name, although the transcript has no speaker names |

The models and the graphics card runtimes were copied from an existing installation, so no download or set-up was tried.

**Not tested:** installing the packages, other microphones and outputs, Bluetooth, a microphone gap, a long recording, sleep, an old library, the import window, other languages, Qwen3-ASR, speaker identification and Omarchy.

## v0.5.4 Phase 6: Linux recorder and package in WSL (`2026-12-25`)

**This ran in Arch Linux in WSL with made-up sound devices, not on a CachyOS or Omarchy desktop.** So no sound hardware, no Hyprland and no installed graphics driver were tested, and this is no claim that `v0.5.4` was tested on those systems. It was done because the new timing code of the Linux recorder had never run on a real sound server.

**Code under test:** `2de987bc`, which has the app code of `2ed5abcc`. **System:** Arch Linux in WSL 2 on the PC of the Windows check, with its own PipeWire `1.6.12` and WirePlumber `0.5.21`, not the sound server that WSL brings. The microphone and the desktop output are null devices of that server. Beeps of 0.5 s play every 5 s, at 440 Hz into the microphone and at 1,000 Hz on the desktop.

| # | Check | Result |
|---|---|---|
| L1 | 15 minutes without a gap, half of the processor cores busy for 8 minutes of it | Passed. 0 gaps filled for both sources. The file is 900.18 s long, and all 180 pairs of beeps are 2.506 s apart, from the first minute to the last |
| L2 | A microphone gap of 15 s | Passed. The microphone delivered nothing for 14.95 s. The recorder gave the "no microphone audio" warning and filled one gap with 14.924 s of silence. The file is 80.16 s long. The distance between the two kinds of beeps is 2.503 s before the gap and 2.512 s after it. It ran beside L1 and a build, so not on a quiet computer |
| L3 | The recorder held up for 3 s | Passed. 0 gaps filled for both sources, and every distance is 2.513 s |
| L4 | `npm run build:linux`, then the pacman package: install, start on a hidden screen, set up Parakeet v3, record 20 s, transcribe on the processor, search | Passed. The file is 20.3 s long, the English text has every sentence, and search finds a word of it |

`npm run build:linux` made the AppImage, the `.deb` and the pacman package. On Arch the build needs `rustup` and `libxcrypt-compat`. Not tested here: the graphics card, summaries and Chat, a gap on the desktop side, a discard or mute during a gap, sleep, and real devices.

## v0.5.4 `.deb` package on Ubuntu 24.04 in WSL (`2026-12-25`)

**This ran in WSL, not on an Ubuntu desktop,** so `.deb` stays experimental. It was the first time the package was installed with `apt` instead of only being unpacked and inspected. **Packages under test:** the published `v0.5.3`, and a `v0.5.4` build of `0ef9f7cf`. **System:** a new Ubuntu 24.04 with a normal user, its own PipeWire with made-up devices, and a hidden screen.

| # | Check | Result |
|---|---|---|
| U1 | `v0.5.3` on a system without a desktop, `sudo apt install ./AvaNevis-Setup-0.5.3.deb` | **Failed.** It installs without an error, but the app stops at once with `undefined symbol: snd_device_name_get_hint`. No package is called `libasound2` any more, and `apt` chose the incomplete `liboss4-salsa-asound2`. With `libasound2t64` there, as on the standard 24.04 desktop, the app starts as a normal user with the page sandbox on |
| U2 | `v0.5.4` over the broken `v0.5.3`, plain `apt install` | Passed. `apt` puts `libasound2t64` in place of the stand-in, the app starts, and the language setting is kept |
| U3 | Record 20 s, set up Parakeet v3, transcribe on the processor, search | Passed. The file is 20.08 s long and has both sources; the English text is right, and search finds a word of it |
| U4 | `sudo apt remove avanevis` | Passed. Program, command, menu entry, icons and AppArmor profile are gone; all files of the recordings folder are unchanged |
| U5 | `v0.5.4` with neither sound library installed | Passed. `apt` chooses `libasound2t64`, and the app starts |

By `apt`'s own dependency check on package lists, without an installation, the new entry also chooses the right library on Ubuntu 22.04 and 26.04 and on Debian 13. `v0.5.3` makes the same wrong choice on an empty 26.04; the 26.04 desktop was not looked at.

**One case is left:** if `libasound2-data` is installed beside the stand-in, `apt` refuses the upgrade, and the app stays broken. `sudo apt install ./AvaNevis-Setup-<version>.deb libasound2t64` should solve it, by the same dependency check. An installation broken by `v0.5.3` alone does not have that package.

**Not tested:** a real desktop session, tray, password store, sound hardware and NVIDIA. AppArmor is off in WSL: the profile is in the package, its path is right and the parser accepts it, but nobody has seen it loaded on a real Ubuntu, where Chromium's sandbox probably needs it.

## v0.5.3 Phase 6 qualification

Every line names the commit and the build it ran on. A fix to product code after a run is listed here together with the checks that were repeated. What was not run is written down as open, with its reason.

### Code under test

| Commit | What changed for the app since the row above | Checks repeated |
|---|---|---|
| `3f1e85ce` | Start of Phase 6 | — |
| `0911e1eb` | Windows found: a silent microphone no longer covers the recording with hiss. Only `backend/audio` changed | Windows: full suite, both installers and their verifiers, upgrade from `v0.5.2` in Windows Sandbox, first start and recording from the Store package, recording with both sources, discard, crash recovery, stop and quit, Speaker Identification |
| `0911e1eb` | The same row for macOS | macOS: full suite, signed app, DMG and ZIP with their verifiers, recording in all three modes, transcript with Speaker Identification, a quiet and a muted microphone, both crash recoveries, the recovery dialog, and Repair of the summary runtime with a cancel, the set-up, import and ZIP export dialogs, the visualizer and the Chat checks. 6.2, the summary and transcript export dialogs and the other open Phase 3 checks ran on an earlier signed build of `c65408ae` (product code of `3f1e85ce`). The "Parakeet set up" dialog ran from source only. The word error rates ran with the backend of the checkout |
| `a4100bd7` | The hosted Windows tests found: a file that is held for a moment, for example by a virus scanner, ended a set-up of Summaries & Chat with an error. Only that set-up changed, it now tries again for a short time. Final product code | Linux: see the next row. Windows and macOS: the hosted tests only. The installers and app checks above did not run again, because recording, transcription and the screens are the same |
| `a8387897` | Version set to `0.5.3`. No product code | Linux: the installers and all app checks ran on this build |

### Windows

Windows 11 x64 (build 26300), NVIDIA GeForce RTX 4070 `12 GB`, driver `621.47`, Electron `46.0.0-beta.7`, package version still `0.5.2`. All runs used test profiles and synthetic speech. "First build" means the installers built from `01dcf742`, which has the product code of `3f1e85ce`. "Final build" means the installers built from `0911e1eb`.

**Outcome:** the Windows lines of 6.1 to 6.4 passed on the named builds. One fault that spoiled recordings was found and fixed. The owner marked the checks that need a person at the PC as done. Open: signing.

#### 6.1 Suite, installers and clean installs

| Check | Build | Result |
|---|---|---|
| Full suite | `01dcf742` | Passed. JavaScript `3,153` passed and `19` skipped, Python `2,114` passed and `51` skipped, both syntax checks |
| Full suite | `0911e1eb` | Passed. JavaScript `3,153` and `19`, Python `2,119` and `51`, both syntax checks |
| Direct installer (NSIS), unsigned | Final | `204,736,446` bytes, SHA-256 `b04564a99fa15eee71f7136dcf5b168e746fa4e79adc1f59633fae2a82323132`. Python trim, Parakeet base runtime and Speakrs verifiers passed |
| Store package (MSIX) with a test identity, unsigned | Final | `695,663,749` bytes, SHA-256 `79e066e74a727760ad484141e4c62104f8e86d9e85412d512ab5cbb0577ce984`. `verify:msix` passed for the package and the unpacked app |
| Direct in Windows Sandbox: `v0.5.2` installed, Parakeet set up, one import; then the upgrade through the wizard; a new import and a 15 s recording of desktop audio | First and final | Passed. Recording, transcript and library had the same hashes after the upgrade, the model files the same number and total size, and setup did not open again |
| The upgrade while AvaNevis runs | First | Passed. The wizard asks to close it and goes on |
| Direct uninstall, then a clean install with the four-step setup | First | Passed. App, shortcuts and registry entry gone. All 20 user data files are left with the same total size; the 11 files of the library had the same hashes |
| Store package in Windows Sandbox: install, start from the Start menu entry, setup, import, 15 s recording of desktop audio, remove | First and final | Passed. Data only in the package's own folder. Windows deletes that folder when the package is removed |

The Sandbox guest is Windows 11 build 26100 without a GPU and without a microphone. The Store package was signed for the guest with a throwaway certificate that only the guest trusted.

**Hosted runs:** at `0911e1eb` the tests on Windows, Linux and macOS, the frontend job and the audits passed. The job that builds the packaged macOS app got no hosted Mac at `01dcf742` and on the first try at `0911e1eb`. The second try at `0911e1eb` got one and passed (run `51216846130`). The packaged app was also built and checked on the Mac, see the macOS section. The run at `b60d7a80`, which has the same product code as `0911e1eb`, failed one Windows test of the summary set-up with a file lock. That is a real weakness and is fixed in `a4100bd7`. At `a8387897`, the final product code, the tests on Windows and Linux, the frontend job, the audits and the packaged macOS app passed (run `51327378147`). The macOS tests got no hosted Mac there. They passed on the next commit, which only moves that job to `macos-15` (run `51330350808`).

#### Fault found and fixed: a silent microphone became hiss

A microphone that is muted on the headset or in Windows delivers silence. The 16-bit capture adds one bit of rounding noise to it. When a recording is saved, a quiet track is made louder, and that boost had no lower limit. It raised the noise to a loud hiss over the whole recording. The raw audio is deleted after the save, so such a recording could not be repaired. `v0.5.2` has the same code.

The microphone in this test was a virtual cable with nothing playing into it. It delivered only the values -1, 0 and 1. A real headset with its mute switch was not tried.

| Recording with a silent microphone and quiet tones on the desktop | Level of the sound | Level of the pauses |
|---|---|---|
| First build | `-15.5 dB` | `-15.8 dB` |
| Final build | `-37.0 dB` | `-95.6 dB` |

A track with a peak of `0.0001` or lower now counts as silent and is not boosted. A quiet microphone above that is boosted as before. The tests cover the profiles of all three systems, with and without desktop audio. Limit: a microphone whose own noise is above that value is still made louder when nobody speaks.

#### 6.2 CUDA 13 guidance card in the Store package

**Simulated, first build.** There is no PC with CUDA 12. The Sandbox guest got a stand-in for `nvidia-smi` and a folder with empty CUDA 12.9 files. Without them the card stays hidden. With them it shows "CUDA 12 detected", the guidance and one button that leads to GPU Acceleration; it offers no download. After a folder for CUDA 13 was added, **Re-check** removed the card. The card has never been seen on a PC with a real CUDA 12.

#### 6.3 Summaries: `llama-server` against `llama-cli`

First build's backend, run from the checkout with the installed runtime (`llama.cpp` `b13171`, CUDA 13.5). Summaries did not change in the final build. The measures and the limits of the verdict were written down before the first output. 21 synthetic transcripts: all 11 recording formats in English, and the meeting format in Spanish, French, German, Italian, Portuguese, Chinese, Japanese, Korean, Hindi and Punjabi. They hold 168 planted names and numbers and 28 tasks with an owner. Both paths got the same text, prompts, output schema and profile (`balanced`).

| Measure | Gemma 4 12B, server | Gemma 4 12B, cli | Qwen3.5 9B, server | Qwen3.5 9B, cli |
|---|---|---|---|---|
| Finished | 21 of 21 | 21 of 21 | 21 of 21 | 21 of 21 |
| Planted facts found (of 168) | 157 | 156 | 156 | 157 |
| Tasks with the right owner (of 28) | 26 | 25 | 24 | 25 |
| Numbers that are not in the transcript | 2 | 2 | 2 | 6 |
| Times that are not in the transcript | 0 | 0 | 0 | 1 |
| Open point given as a decision | 0 | 0 | 1 | 2 |
| Lowest share of the right language | 0.97 | 0.96 | 0.97 | 0.93 |
| Time for all 21 | 213 s | 430 s | 163 s | 355 s |

**Verdict: `llama-server` is at least as good as `llama-cli` for both models, and about twice as fast once the model is loaded.** The app starts the server for a summary, and that start is not in the times above; `llama-cli` loads the model again for each prompt, and that is in them. With about 2.4 s for the start, a single short summary was about 1.7 times as fast with Qwen3.5 9B. In no transcript did it lose more than two facts against `llama-cli`. The one "time" of Qwen3.5 9B on `llama-cli` that is not in the transcript is the word `null`, and its six numbers are one invented date that was counted twice in parts. The verdict is the same without them. This covers two of the summary models and one run for each transcript. After the first look the scoring script was corrected once, for both paths: a range of times counts as two times, and the end of a turn counts as a real time. Three cases were run again because a check of the app deleted their temporary folders (see the first note in "Found and not fixed").

**Long summaries are not cut off.** A synthetic talk of 3,000 turns with 12 planted facts, profile `detailed`, through `llama-server`: Gemma 4 12B finished in 167 s with 12 of 12 facts and no repair. Qwen3.5 9B finished in 261 s with 11 of 12 facts after three automatic repairs of its output.

#### 6.4 Dialogs, keyboard and visualizer

Packaged app, first and final build, with the device scale factor of the window set to 1 and 2. The display settings of the PC were not changed.

| Check | Result |
|---|---|
| Import, transcript export, summary language, setup and pre-record dialogs fade in and out in about 0.16 to 0.17 s, keep the focus inside, close with Esc and give the focus back | Passed at both |
| Recovery dialog: Tab stays inside, Esc closes it with a fade, the banner stays | Passed at scale 1, final build |
| ZIP export dialog | Fades in. **Failed:** Tab leaves the dialog, and Esc then does nothing. `v0.5.2` does the same. Not fixed, see below. Its closing fade was not measured |
| Every stop of the Tab key on Record, History, Chat and Settings is visible, has a focus ring and a name | Passed at both |
| Visualizer: no canvas before a recording, one only for the source that is recorded, twice the pixels at scale 2, stopped on another screen, released after the recording | Passed at both |

#### Open checks of earlier phases

Final build, a virtual cable as the microphone and a virtual output for desktop audio.

| Check | Result |
|---|---|
| Recording with both sources, transcribed | Passed. The first word of all 12 sentences is there |
| Discard while recording | Passed, nothing is added |
| App and recorder ended together, then recovered from the dialog | Passed, transcribed |
| Stop, then quit at once | Passed, in History once, nothing to recover |
| Speaker Identification: set up, two synthetic voices with 12 short turns | Two similar voices: 12 of 12 first words, but heard as one speaker. Two clearly different voices: two speakers, 11 of 12 first words. The word "Right" before a pause was in no speaker turn, so it was never transcribed. Stays open for real voices |
| Rename a speaker, then search for the new name | Passed. The search finds that recording only |

The recorder code for Windows, apart from the fix above, is the code of the check on `2026-12-22` ([list](../../tests/manual/recording-smoke-checklist.md#v053-recorder-check-slices-32-to-332)), so its long and timing runs were not repeated.

#### Found and not fixed

All of these are older than `v0.5.3` and none loses a recording. They are in [todo.md](../../todo.md).

- A start of the app removes the temporary summary folders of another AvaNevis edition that is running, for example Direct and Store at the same time. That summary fails and can be started again.
- The Tab key leaves the ZIP export dialog.
- The button of the CUDA guidance card scrolls to GPU Acceleration, but the keyboard focus stays on the button.
- A chosen microphone or output is remembered by its number in the list of Windows. When a device appears or goes away, the choice can come up empty or point to another device. Seen once here: an output went away and the choice was empty.

#### Checks by a person, and what was not checked

- A real microphone and a real output unplugged, a real headset with its mute switch, a microphone that delivers one side only, two real speakers, a notification while the window is behind another one, sleep, a changed clock, and an icon pinned by hand: not part of the runs above, because they need a person at the PC. Marked done by the owner on `2026-12-23`; no measurements were recorded.
- Repair of an old `b9173` runtime and set-up through a folder link: not run on a packaged build; both keep their automated tests.
- Windows 10, a CPU-only PC other than the Sandbox guest, a signed installer and the live update: not part of this phase.

### macOS

**Outcome:** the macOS lines of 6.1, 6.2 and 6.4 passed on the named builds. No fault of `v0.5.3` is open on macOS. The owner marked the checks that need a person at the Mac as done. Open: notarization.

Apple M4 Pro, built-in microphone and speakers, only test profiles. "First build" is the signed, not notarized app from `c65408ae`. "Final build" is the same from `0911e1eb`. The scripts drove the real app, played known sounds at known times and looked for them in the saved files, so nothing here was judged by ear.

**6.1, suite and installer**

| Check | Result |
|---|---|
| Full suite on `0911e1eb` | Passed: 3,158 JS tests with 13 skipped, 2,158 Python tests with 12 skipped, syntax checks. On `01dcf742` one JS test file hung on a Mac whose Node keeps its library in a separate file. Only the test was wrong (`c65408ae`). |
| Signed app, DMG and ZIP | Passed on both builds: both packaging verifiers and the strict signature check. Final DMG: `1,006,905,871` bytes, SHA-256 `a79caca1a8a23f906076726429c02734c9777c3232f097bd1bad456d894fc0e9`. Gatekeeper refuses it, as expected without notarization |
| `soxr` source offer in the package | Present |

**6.2, Parakeet `bfloat16` against `float32`**

The limits were written down before the first run. Speech: FLEURS (CC-BY-4.0), development split, 25 languages, scored with the script of this repository. They ran from the checkout at `c65408ae`, not in the packaged app: the transcription backend of the app, with the Parakeet runtime and model that the app had set up. Both runs used the same audio and the same code. `0911e1eb` does not change transcription. The Greek repeat ran the same way.

| Audio | Samples | Word error rate `bfloat16` | `float32` | Difference | Limit | Result |
|---|---|---|---|---|---|---|
| Clean | 1,000 | 12.98 % | 12.98 % | +0.01 | 0.25, one language 1.0 | Passed, largest +0.54 (Slovenian) |
| Quiet, 40 dB lower | 500 | 18.44 % | 18.37 % | +0.07 | 0.25, one language 1.5 | Passed after one repeat, see below |
| Noisy, 5 dB above noise and other voices | 500 | 32.02 % | 32.10 % | -0.08 | 0.5, one language 2.0 | Passed, largest +1.93 (Danish) |
| One file of 47 minutes in 6 languages | 1 | 12.67 % | 12.67 % | 0.00 | 0.25 | Passed, 4,746 and 4,744 words |

Quiet Greek was over its limit with 20 samples (+2.06, which is 8 words). As the limits demanded, it ran again on 100 new samples: -0.04 quiet and -0.22 clean. `bfloat16` needs 1.75 GB of GPU memory at its peak instead of 3.2 GB, and took 21.6 s instead of 25.7 s for the long file. The noisy numbers are high in some languages with both number formats, so they say nothing against `bfloat16`.

**6.2, stalled microphone writer.** Passed on the first build. The disk write of the microphone was blocked 15 seconds into a recording. The app showed `RECORDING_THREAD_FAILED` while recording, 30.3 s after the stall, and the recorder ended after 61.4 s. The app offered the recording for recovery. The recovered file holds all of the desktop audio, and the microphone up to the stall.

**6.4, dialogs, focus and visualizer.** Passed at scale 1 and 2, with one older fault. The scale was set in the app window, not on a second display. Set-up, import, summary, transcript export and "Parakeet set up" dialogs fade in and out, keep the focus inside and give it back. The recovery dialog fades in and out and keeps the focus inside. At a real start nothing has the focus before it opens, so it has nothing to give back; opened by the test from a focused button, it gave the focus back. The set-up, import and ZIP export dialogs ran again on the final build at both scales, the "Parakeet set up" dialog only from source. The recovery dialog was checked on the final build, only at the scale of the display. The ZIP export dialog lets Tab leave it (`todo.md`). No tab of the app scrolls sideways. The canvases of the visualizer are not created before the first recording, only those of the recorded sources are created, and they are released after Stop. This was measured on the final build at both scales; at scale 2 the canvases have twice the pixels. The picture moves with sound and rests in silence.

**Recording and recovery**

| Check | First build | Final build |
|---|---|---|
| All three capture modes: Stop ends without an error, everything played is in the file, both tracks stay 0.09 s apart | Passed | Passed |
| Transcript of two voices that take short turns: the first word of every turn is there, once. The voices were synthetic | Passed | Every first word is there. One word ("Who") was in the transcript twice, once for each speaker. `v0.5.2` gives the same result for the same words, see `todo.md` |
| Only the app ended: the recorder saves by itself, in History, in step | Passed | Passed |
| App and recorder ended together, then recovered, in step | Passed | Passed |
| Quiet but audible microphone: raised to a normal level, no loud noise | Passed | Passed |
| Microphone that delivers one bit of noise, as a muted headset does (put in place by a test hook) | Failed: microphone only gave loud hiss at -10 dB. With desktop audio no hiss | Passed: silent, at -90 dB |

The add-on, Chat, export and import checks that Phase 3 left open for macOS all passed on the first build ([list](../../tests/manual/local-ai-addons-checklist.md#v053-last-fixes-of-phase-3)). Of these, the Chat checks and the cancelled Repair were repeated on the final build. The others were not, because `0911e1eb` changes only how loud a saved recording is.

**By a person at the Mac, not part of the runs above:** a real microphone and a real output device unplugged, the first permission dialog, sleep and a changed system clock while recording, a save to Documents with its permission dialog, a real headset with its mute switch, two real people who take short turns, and a screen reader. The notarized build belongs to the release. Marked done by the owner on `2026-12-23`; no measurements were recorded.

### Linux

**Outcome:** the Linux lines of 6.1, 6.2 and 6.4 passed on the packaged app. Faults that were found and not fixed are in [todo.md](../../todo.md). Open: the CPU-only laptop, and the checks that need a person at the PC.

CachyOS x86_64, Linux `7.4.0`, Hyprland `0.57.2` on Wayland, PipeWire, NVIDIA GeForce RTX 4070 `12 GB`, driver `620.85.02`, Electron `46.0.0-beta.7`. Every app check ran on the build from `a8387897`, package version `0.5.3`, with test profiles. The full suite ran just before that commit, on the same content. Microphone and outputs were virtual devices. Scripts drove the real app, played known sounds at known times and looked for them in the saved files, so nothing here was judged by ear.

**6.1, suite and installers**

| Check | Result |
|---|---|
| Full suite | Passed. JavaScript `3,166` passed and `6` skipped, Python `2,169` passed and `6` skipped, both syntax checks |
| AppImage | `268,903,896` bytes, SHA-256 `12482fd1b25c70636095dff3b0c24a1582768e7636ccff2a3d707f1f01ed3afe` |
| `.deb` | `204,054,240` bytes, SHA-256 `958bb011750391db2bf65918394c7681029d8070c673f741f6183b552ba7bac2` |
| pacman package | `248,108,112` bytes, SHA-256 `c8f54d94af6bca1760f4c674c5d0e95a320ab7d602053599f30b662956434bfe` |
| Packaging verifiers for the unpacked app, the three packages and Speakrs. They also look for the `soxr` source offer | Passed |
| First start of the AppImage with an empty profile | Passed. Set-up opens and nothing is downloaded by itself |
| pacman upgrade from `0.5.2-1` to `0.5.3-1` | Passed in a private root, without the install scripts and the dependency check: all `4,591` files are there |
| A profile made with the installed `v0.5.2`, opened with the new app | Passed. Set-up does not open again, the library is kept (the app adds one small file of its own to the folder), Parakeet works without Repair, the add-on files are unchanged. A recording that was interrupted in `v0.5.2` is recovered in step. A new recording is transcribed with Speaker Identification |

The `.deb` was only verified, not installed. These local packages are not the published ones; the release workflow builds its own from the tag.

**6.2, long audio with little space.** The audio was two real recordings from a private library joined to 3 h 02 min, imported as a file. No new recording of several hours was made, by the owner's choice; the longest live recording here was 5 minutes.

| Check | Result |
|---|---|
| 3 h 02 min with Speaker Identification | Passed in 163 s. The decoded audio was in `<userData>/temp/parakeet/`, `/tmp` grew by 84 KB, and nothing was left behind |
| The same length with 100 MB free in the temporary folder; the full decode needs about 349 MB | Passed in 145 s, decoded window by window. **The first test file failed here twice** with `PARAKEET_RUNTIME_INVALID`: its two recordings were joined without converting them, so its time stamps jump at the join. The pass is from a converted copy. The fault is open in `todo.md` |
| The same with Speaker Identification on | Finished in 155 s, with exactly as many characters as the run without it. It probably came back without speakers; the transcript was not read |

**6.2, no usable GPU.** The GPU was hidden from the app. With and without Speaker Identification the job ended after about 4 s with `PARAKEET_GPU_UNAVAILABLE`. No Speakrs process was seen and nothing fell back to the CPU.

**6.4, dialogs, focus, keyboard and visualizer.** Passed at scale 1 and 2 on a virtual display of the compositor, with one older fault. Set-up, import, transcript export, summary and pre-record dialogs fade in and out in about 0.12 s, keep the focus inside, close with Esc and give the focus back. One run on a busy PC measured no fade-in for the transcript export; the others did. The recovery dialog passed at one scale. The ZIP export dialog lets Tab leave it (`todo.md`). Every stop of the Tab key on the four tabs is visible, has a focus ring and a name, and no tab scrolls sideways; on History the first 90 stops were looked at. The visualizer creates no canvas before a recording, only the one of the recorded source, with twice the pixels at scale 2, and releases it afterwards.

**Recorder, add-ons, Chat and export.** The results are in the lists: [recorder check](../../tests/manual/recording-smoke-checklist.md#v053-recorder-check-slices-32-to-332), [second half of Phase 3](../../tests/manual/local-ai-addons-checklist.md#v053-second-half-of-phase-3-transcription-set-up-search-chat-export-and-installer) and [last fixes of Phase 3](../../tests/manual/local-ai-addons-checklist.md#v053-last-fixes-of-phase-3). The hiss of a muted microphone is gone here too: with one bit of noise on the microphone the pauses are at `-87 dB` with desktop audio and at `-90 dB` without. A running summary was cancelled in 0.2 s and left no temporary file.

**Not run**

- The Omarchy laptop without an NVIDIA GPU: no recording and no CPU transcription on it for `v0.5.3`. The Linux tests of the CPU path passed.
- A real microphone and a real output unplugged, sleep, a change of the real system clock, a real headset with its mute switch, two real speakers. They need a person at the PC. Virtual devices and a simulated clock stood in for the first, the third and the fourth.
- A live recording of several hours, and an installed `.deb`.

## v0.5.3 slice 1.5: long diarised summary on real runs (2026-12-21)

Slice `1.5` of `v0.5.3` proves the Phase 1 summary fix on real hardware in two steps. Both steps passed. No transcript or summary text is recorded here.

### Windows step: synthetic transcript, before and after the fix

Windows, NVIDIA GeForce RTX 4070 `12 GB`, Gemma 4 12B `Q4_0`, `llama.cpp` `b13171` on CUDA 13.5, context `32,768`, synthetic 3,000-turn diarised transcript through the real `llama-server`.

| Backend | Result |
|---|---|
| `8b7e4ad` (before the fix) | Fails with HTTP 400 on a `43,794`-token prompt. |
| Fixed backend | Finishes: five chunk prompts of about `22,800` to `23,500` tokens and one merge. |
| `c3b47b6` (repeat) | Finishes: five chunks, one merge, `126 s`. |

### CachyOS step: the original recording with Gemma 4

The recording from `2026-12-18` that first showed `Local summary server returned HTTP 400.` at `Summarizing transcript chunk.` was summarised to the end on the first attempt.

The app ran from the `release/0.5.3` checkout at `dff570d2` (`electron .`, package version `0.5.2`, Electron `46.0.0-beta.5`). Product code is identical to `c3b47b6`. It used the existing library in Electron `userData` and the installed model and runtime. The run went through the History UI: open the recording, **Generate summary**, choose Gemma 4 12B in the dialog, confirm. Product code was not changed. An observation-only preload in the main process (`electron -r`) copied `llama-server`'s own log lines and the runner's progress events to a file outside the repository, and `nvidia-smi` was sampled every 5 s.

| Item | Value |
|---|---|
| Host | CachyOS x86_64, Linux `7.3.10`, Hyprland/Wayland, NVIDIA GeForce RTX 4070 `12 GB`, driver `620.85.02` |
| Recording | `104 min 15 s`, English, Parakeet v3 transcript of `181,888` bytes, Speakrs diarisation with two speakers, tag `meeting` |
| Model | Gemma 4 12B (`gemma-4-12b`, `gemma-4-12B-it-Q4_0.gguf`), profile `detailed`, format `meeting`, language `en` |
| Runtime | `llama-cpp-b13171-linux-x64-cuda-13.5` (`llama-server`, `llama.cpp` `b13171`) |
| Server arguments | `--ctx-size 32768 --n-gpu-layers 999 --parallel 1 --no-webui --no-warmup --flash-attn auto --cache-ram 1024 --reasoning off --fit off`, no KV cache quantisation |
| GPU and backend | CUDA. The server process had `libggml-cuda.so`, `libcudart.so.13` and `libcublas.so.13` loaded and held `8,218` to `8,220 MiB` of VRAM for the whole job. GPU utilisation was `97` to `100%` in all 20 samples taken during the job. Prompt processing ran at about `2,390` to `2,710` tokens per second and generation at about `45` to `48`. No CPU fallback. |
| Effective context | `32,768` tokens (`n_ctx_slot`). Prompt budget `29,656` = `32,768` less `2,600` output tokens less a `512`-token margin. |
| Chunks | `3`. Prompt tokens `24,593`, `25,051` and `13,028`; output tokens `698`, `518` and `596`. |
| Merges | `1`. `2,860` prompt tokens, `1,464` output tokens. |
| Language checks | `5` (the transcript sample, each chunk summary, the final summary): about `530` to `1,900` prompt tokens each. |
| Splits, retries, errors | None. No HTTP error, no coded failure, and the server reported `truncated = 0` for every request. |
| Duration | `109.3 s` from confirming the dialog to `Local summary completed.` The runner process ran for `101.4 s`; the model loaded in `1.0 s` from a warm file cache. |
| Repair gate | Did not fire. The status check reported the model and runtime as valid and not outdated, because the runtime was already at the pinned `b13171` (last validated `2026-12-18`). Repair was not run and nothing was downloaded; the runner had the Hugging Face offline environment set. |
| What the app wrote | The summary JSON and Markdown sidecars, the recording's `ai.summary` entry in `meetings.json` (`status: completed`) and the search index. The transcript and every other recording were unchanged. |
| Clean-up | No `avanevis-summary-*` temp folder was left. The app quit with exit code 0, `llama-server` exited with code 0 and VRAM returned to its idle level. One model process ran at a time. |

Not covered by this run: the `SUMMARY_RUNTIME_REPAIR_REQUIRED` refusal on real hardware, because no installed model needed Repair on this machine. It is covered by automated tests only. The backend from before the fix was not re-run against this recording; the before-and-after comparison is the Windows step.

## Windows v0.5.2 branch qualification (2026-12-17)

Tested `release/0.5.2` from `d7ea651` with the fixes in this change. The package version was still 0.5.1. These unsigned local builds are separate from the published 0.5.1 artifacts. SHA-256 for the final builds follows.

| Build | SHA-256 |
|---|---|
| Direct x64 NSIS | `8ded2ab10ba23c55534f73cce83dedd780d629aa286c7fc718389bbd437e8463` |
| Store x64 MSIX, test identity | `524365ea82a783c45d353a813f41f1eabd86e4c65b75ec52bfa3faf43ded239c` |

Used isolated profiles and the repository's 14.22 s synthetic English two-voice WAV. Exercised packaged renderer controls and preload calls over loopback. No host capture. The checks below span rebuilds, with final artifact retests identified separately.

The packaged Qwen3-ASR 0.6B results below used the earlier Q4_K weights.
See the [Q8_0 comparison and legacy CPU limitations](qwen3-asr-accuracy.md)
for the replacement. Packaged Q8_0 qualification remains open.

- **Direct CPU.** Windows 11 Enterprise Sandbox build 26100, 8 GiB, AVX2, microphone disabled, no hardware GPU, CUDA or installed VC runtime. Silent NSIS install succeeded. Onboarding initially downloaded Qwen3-ASR 0.6B but failed at `crispasr --version` with `0xC0000135`. Exposing the existing Python DLL directory alone failed. Adding VCOMP140 succeeded. After staging OpenMP from the same pinned VC143 archive and exposing the bundled DLLs in the Qwen worker, onboarding reached Ready in a fresh profile.
- **Recording and import.** Played the WAV inside the guest and recorded 21.82 s via desktop-only WASAPI loopback. Stop and finalize produced a searchable CPU Qwen transcript and captions. Native WAV import, retry with the saved model, and SRT/VTT serialization of its segment cue passed. The fixture term matched both recordings before any reindex. Retrying the import with Parakeet CPU int8 also succeeded. Both entries and Qwen setup survived process restart. A test notification showed, both Start links and the toast CLSID existed, and silent uninstall cleared links, CLSID, executable, uninstall entry and processes while retaining the isolated recordings.
- **Direct GPU.** Windows 11 build 26300, RTX 4070, driver 621.47, CUDA 13.5 and cuDNN 9. CUDA setup initially succeeded but status lost the system probe and listed no models. With the cache fix, Qwen 0.6B imported the WAV and 1.7B retried it on CUDA. Settings listed both as Ready. Selecting 1.7B and entering mixed Persian/English vocabulary persisted across restart. The renderer computed RTL for Persian-first text, LTR for English-first text and isolated LTR timestamps. SRT and WebVTT serializers produced the expected 0–14.22 s interval.
- **Store.** Verified both unpacked and archived MSIX layouts with `npm run verify:msix`. Ran the unpacked Store build on the same GPU host. Store mode disabled self-update and blocked Qwen setup with `STORE_RUNTIME_DOWNLOAD_DISABLED`. The same restriction had mistakenly blocked bundled Parakeet jobs after successful setup. The new regression failed before the fix. On the rebuilt Store tree the failed import retried on CUDA float32, a second import used CPU int8, and both produced search hits. Qwen remained blocked.
- **Final Direct retest.** Reinstalled the final NSIS in the guest and retried both saved recordings. Parakeet and Qwen CPU both returned the fixture term. Audio-only stop and finalize saved a third recording with `AUDIO_ONLY_NOT_TRANSCRIBED` and no queued work. Discarding another session left three entries. Final unpacked Direct also retried 1.7B on CUDA with the expected term and one caption cue.
- **Checks.** Node 24.22.1 and Python 3.14.11. `npm run test:all` passed (2,079 JS and 1,131 Python passed, 14 JS and 10 Python skipped). All 289 pinned download probes passed.

**Non-blocking limits (v0.5.2 Windows qualification).** The remaining untested items are accepted as non-blocking for `v0.5.2` Windows qualification: no Windows 10 i5-3470 or physical non-AVX2 hardware, physical microphone or simultaneous physical sources, consented Farsi speech or medical accuracy measurements (mixed text checks cover direction, not speech accuracy), native subtitle Save As dialog, interactive installer walkthrough, five-minute network trace, signed Store activation, WindowsApps isolation, WACK or Partner Center run. No trust changes or publishing; repeat installed-package checks on signed release artifacts when cut.

## macOS Apple Silicon v0.5.2 branch qualification (2026-12-18)

Tested `release/0.5.2` at `70095f538174e5ad44ad5a28fc8f3126cf582859` on macOS `26.7.3` (`arm64`, Apple M4 Pro, `48 GiB`). Package version remained `0.5.1`. All packaged runs used freshly built ad-hoc signed `dist/mac-arm64/AvaNevis.app` (`975 MB`), disposable `--user-data-dir` profiles, `ELECTRON_RUN_AS_NODE` cleared, and nonprivate repository fixtures (`tests/fixtures/speakrs-two-speaker-16k.wav`, `tests/fixtures/summary-context-qualification-fa.md`, `tests/fixtures/summary-context-qualification-en.md`). Real user data remained untouched.

- **Automated checks.** Node `v26.15.0` and Python `3.14.11`. `npm run test:all` passed (`2,085` JS and `1,163` Python passed, `0` failed, `10` JS and `7` Python skipped). `AVANEVIS_SKIP_DIST_CLEAN=1 npm run build:mac:dir` and `npm run verify:mac:packaged` passed (ad-hoc deep strict `codesign`, `1,611` unchecked-hash `.pyc` files, `parakeet-mlx-metal-v1` base runtime `6,717` files / `224` signed Mach-O, `ffmpeg`, `audiocapture-helper`, and `speakrs-cli`).
- **Launch & onboarding.** Packaged app launched to interactive in `459 ms` (`app: 0.5.1`, `electron: 46.0.0-beta.5`, `python: 3.14.11`, `distributionMode: direct`) with zero renderer console errors or uncaught exceptions. Fresh-profile onboarding modal opened with both Parakeet v3 and Qwen3-ASR engine cards.
- **Qwen3-ASR 0.6B `Q8_0` setup, validate & Repair.** Initial status reported `crispasr-macos-arm64-metal-v0.8.60` (`metal`), `qwen3-asr-0.6b` pinned to `Q8_0` (`1,006,809,760` B), and `qwen3-asr-1.7b` pinned to `Q4_K` (`1,607,208,832` B). Live setup from the `avanevis-r2` mirror + CrispASR Metal runtime reached `ready` in `22.94 s` (including SHA-256/`extractedSha256` checks and 1 s silent-WAV Metal inference). Explicit validation passed in `2.56 s`, and Repair on the installed `Q8_0` model passed in `0.89 s`.
- **Local Metal transcription, search, playback & reopen.** Finalizing a copy of the `14.22 s` English two-speaker WAV with `qwen3-asr-0.6b` completed on Metal (`device: mps`, `computeType: q8_0`, `detectedLanguage: en`) in `1.54 s`, writing a `492`-char Markdown transcript and `.captions.json`. FTS5 `searchHistory` matched `agenda` (`1` hit), and renderer `<audio>` metadata loaded cleanly (`duration: 14.2245 s`, `readyState: 4`). After clean quit (`exit 0`, `155 ms`) and reopen (`487 ms`), onboarding stayed dismissed, Qwen3-ASR 0.6B remained `ready`, the saved transcript was byte-identical, and mixed Persian/English custom vocabulary (`سپهر, نوبت‌کشی, AvaNevis`) persisted.
- **Persian/RTL rendering.** In History detail view, the Persian fixture rendered `3/3` segments with `dir="auto"` resolving to computed `rtl` and `3/3` isolated `dir="ltr"` timestamps; the English fixture rendered `3/3` segments as computed `ltr`.
- **Parakeet v3 MLX path.** Live Parakeet v3 MLX setup (`parakeet-mlx-metal-v1`) reached `ready` in `43.17 s`. Retrying the `14.22 s` WAV with Parakeet completed on `mps` / `bfloat16` (`detectedLanguage: en`, `603` chars, `6` word-timed caption cues).
- **Recording, playback, discard & quit.** A `2.47 s` mic-only recording on `MacBook Pro Microphone` (`Core Audio`, `48 kHz`) saved a playable `.opus` (`29,998` B; `<audio>` metadata `2.481 s`, `readyState: 4`), audio-only finalize recorded `AUDIO_ONLY_NOT_TRANSCRIBED` without enqueuing work, and a second mic-only session discarded cleanly via `cancelRecording({ discard: true })` without changing the meeting count. All quits exited `0` (`137–155 ms`) with `0` console errors, `0` uncaught exceptions, and `0` leftover packaged processes.

**Non-blocking limits (v0.5.2 macOS qualification).** Local checks used an ad-hoc signed `.app` (`build:mac:dir`), not a Developer ID signed/notarized `.dmg` or Gatekeeper/`spctl` run (handled by the hosted release workflow on tag). Not re-run here: live `qwen3-asr-1.7b` (`Q4_K`) Metal download/transcription, real Persian speech accuracy on macOS (Persian check covered RTL/LTR direction and mixed vocabulary persistence), native Open/Save dialogs, desktop CoreAudio tap capture, Speakrs/Summaries & Chat re-smoke, and a 5-minute idle network capture.

## Linux x86_64 v0.5.2 branch qualification (2026-12-18)

Tested `release/0.5.2` from `70095f538174e5ad44ad5a28fc8f3126cf582859` (rebased onto `d7af1411`) with the Linux CUDA 13 status cache fix in this change on CachyOS x86_64 (Linux `7.3.9`, Hyprland/Wayland, PipeWire, NVIDIA GeForce RTX 4070 `12 GB`, driver `620.85.02`). Package version remained `0.5.1`. All packaged runs used freshly built `dist/AvaNevis-Setup-0.5.1.AppImage` (SHA-256 `7472729e0800d873e4819db30512603df60356ac9769e556acae9c73078dbff9`), disposable `--user-data-dir` profiles, `ELECTRON_RUN_AS_NODE` cleared, and `tests/fixtures/speakrs-two-speaker-16k.wav`. Real `~/.config/avanevis/` user data remained untouched.

- **Automated checks & audits.** Node `v26.15.0` and Python `3.14.10` (`.venv`). `WAYLAND_DISPLAY= npm run test:all` passed (`2,092` JS and `1,165` Python passed, `0` failed, `4` JS and `5` Python skipped; `108` JS files and recursive `backend/` Python syntax checks passed). `node scripts/check-pinned-downloads.js` passed (`289/289`). Security audits passed with `0` vulnerabilities: `npm audit --omit=dev`, `.venv/bin/pip-audit -r requirements-linux-build.txt`, and `cargo audit --deny warnings` (`127` + `72` crates). `validate.py` passed (`0` errors, `0` warnings).
- **Packaging & AppImage launch.** `npm run prepare-build`, `electron-builder build --linux AppImage --x64 --publish never`, `node scripts/verify-linux-packaging.js --unpacked --appimage`, and `node scripts/verify-speakrs-packaging.js --packaged` passed (`parakeet-onnx-linux-cpu-v1` `59` files, bundled Python `3.14.11` with `1,662` unchecked-hash `.pyc` files, static non-FUSE2 AppImage runtime). `--appimage-help` passed and direct AppImage launch opened cleanly on Wayland with `0` renderer console errors and `0` uncaught exceptions.
- **Linux CUDA 13 status fix found & verified.** Initial smoke caught that `get-transcription-engine-status` on Linux reported `hasCuda13: false` / `QWEN3_ASR_GPU_UNAVAILABLE` even after CUDA 13 setup succeeded because `getCachedSummaryCudaStatus` was not wired from `src/main.js` into `src/main/transcription-service.js` and `getQwen3AsrEngineStatus` did not pass `allowLiveProbe: opts.refresh === true`. Wiring `getCachedSummaryCudaStatus` and `refresh: true` live probing (with regression coverage in `tests/js/qwen3-asr-ipc.test.js`) resolved the issue: onboarding immediately showed `Runs on NVIDIA GPU` and `get-transcription-engine-status` reported `device: "cuda"`, `hasCuda13: true`, `cpuSupportsAvx2: true`, `runtimeId: "crispasr-linux-x64-cuda13-v0.8.60"`.
- **Qwen3-ASR 0.6B (`Q8_0`) & 1.7B (`Q4_K`) setup and local transcription.** On the rebuilt AppImage:
  - `qwen3-asr-0.6b` (`Q8_0`) CUDA 13 fresh setup reached `ready` in `22.3 s`, explicit validation passed, and transcribing the `14.22 s` English WAV completed in `1.88 s` (`hasAgenda: true`, `1` caption cue, Markdown transcript written).
  - `qwen3-asr-0.6b` (`Q8_0`) CPU AVX2 setup (`crispasr-linux-x86_64`) reused the `Q8_0` model in `2.52 s` and retried the `14.22 s` WAV in `2.12 s` (`hasAgenda: true`).
  - `qwen3-asr-1.7b` (`Q4_K`) CUDA 13 setup reused the CUDA 13 runtime in `26.77 s` and retried the `14.22 s` WAV in `2.02 s` (`hasAgenda: true`).
- **Settings, RTL/LTR & reopen persistence.** Settings → Transcription listed both `0.6B` and `1.7B`, mixed Persian/English custom vocabulary (`فشار خون، echocardiography`, `26 / 1000`) persisted across clean quit (`exit 0`) and AppImage reopen along with both `ready` models and the saved recording. Rendered Persian-first text resolved to computed `rtl`, English-first text to `ltr`, and timestamps remained isolated `ltr`.
- **Parakeet v3 CPU `int8`, PipeWire recording & quit.** Live Parakeet v3 CPU `int8` setup completed in `12.48 s` and retried the `14.22 s` WAV in `1.53 s` (`hasAgenda: true`). A `2.41 s` PipeWire mic-only recording (`Echo-Cancelled Microphone`) saved audio cleanly, and a second session discarded cleanly via `cancelRecording({ discard: true })` without changing the meeting count. All quits exited `0` with `0` console errors, `0` uncaught exceptions, and `0` leftover processes.

**Non-blocking limits (v0.5.2 Linux qualification).** Slim packaged qualification built and tested `linux-unpacked` + `AppImage` (`pacman`/`.deb` targets are built and verified by CI/release workflows). Not re-run here: physical non-AVX2 legacy Linux CPU host, Omarchy CPU-only re-run, live Farsi speech accuracy benchmark on Linux (mixed text checks covered RTL/LTR direction and vocabulary persistence), native GTK Open/Save dialogs, Speakrs/Summaries & Chat re-smoke, and a 5-minute idle network capture.

## Slice 3 workflow baseline and inventory

The baseline is the first attempt of each 2026-12-02 run at `a56b376`. Durations are elapsed minutes and seconds from each job's GitHub Actions start and completion timestamps. All listed jobs succeeded. Parallel job times can overlap.

**[CI run 46867896668](https://github.com/AmirArshad/ava-nevis/actions/runs/46867896668)**

- Backend and packaging: Windows Python `2:22`, macOS Python and packaging `10:39`, Windows frontend and build smoke `4:54`, Ubuntu Python and Linux packaging `8:39`.
- Dependency audits: npm `0:14`, Windows Python `0:45`, macOS Python `0:22`, Linux Python `0:20`, Speakrs Cargo locks `2:11`, Parakeet locks/bootstrap pip/native catalog `0:25`.
- Documentation `0:34`. The historical Pyannote closure jobs ran for `1:12` on Windows and `0:33` on macOS, before the release branch retired them.

**[Release run 46868336855](https://github.com/AmirArshad/ava-nevis/actions/runs/46868336855)**

- Verify Speakrs release artifact checksums `0:13` and stage and verify release legal assets `0:25`.
- Build installers: Windows `5:35`, macOS `12:17`, Linux `6:44`.
- Publish GitHub Release `2:05`.
- The published baseline contains twelve installer and updater assets and three legal assets. [v0.4.1 release assets](https://github.com/AmirArshad/ava-nevis/releases/tag/v0.4.1)

### Updated job and cache inventory

- CI covers pushes to and PRs targeting `release/*`. It retains Windows and macOS backend jobs, the Windows frontend/build smoke, Ubuntu backend/packaging, documentation, and the npm, Python, Cargo, and optional-runtime audits with their existing schedules and Dependabot conditions.
- The Windows and macOS backend pip keys use their respective platform requirements, platform build requirements, and shared development requirements. The audit jobs cache pip downloads for pinned `pip-audit==2.10.1`. The Cargo audit job caches its executable by OS, architecture, and version and checks the executable's version before reuse.
- CI's three packaging hosts and the direct release build matrix cache SHA-256-verified archives by OS, architecture, and download manifest. Both macOS packaging jobs cache the Swift helper's incremental build using a key derived from its sources and Swift toolchain. The direct release keeps its separate Speakrs verification download cache.
- Existing npm and Cargo caches remain in the packaging jobs that use them. CI also retains the Linux backend pip cache and the three packaging hosts' separate Speakrs CPU smoke caches.
- CI's Windows frontend job and the direct release workflow run offline MSIX asset verification. The standalone Store manifest, bundled runtime, and exact MSIX artifact checks remain part of the Store qualification flow.
- The direct release matrix produces twelve installer and updater assets: Windows `.exe`, its blockmap, and `latest.yml`; macOS `.dmg` and `.zip`, their blockmaps, and `latest-mac.yml`; Linux `.AppImage`, `.pkg.tar.zst`, `.deb`, and `latest-linux.yml`. The legal staging job supplies the FFmpeg source archive, third-party notices, and versioned legal ZIP. Signing enforcement, macOS notarization and stapling, and the separate Speakrs verification job remain release gates.

When a restored build-download cache contains a missing or corrupt archive, resource preparation fetches and verifies a fresh copy on the runner. An exact-key hit leaves the hosted cache unchanged because GitHub Actions caches are immutable. If subsequent runs repeatedly download the same archive, delete the affected cache entry for the matching key and ref in the repository's Actions cache settings. A successful run on that ref can then repopulate the same key with verified archives. [GitHub Actions cache hits and misses](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#cache-hits-and-misses)

The local regression suite and offline asset verification complement the [H-9 hosted signing and Gatekeeper results](#h-9-macos-signing-and-gatekeeper-2026-12-11). The remaining native hardware, clean-VM, and portal checks are tracked under [Remaining Open Gates](#remaining-open-gates-v050).

The post-Slice-3 CI runs `47717811778` and `47794423474` reduced the warm `Test Python Backend (macOS)` time from `10:39` to `9:04` and `8:33`, respectively. See the [step-level CI audit](V0_5_CI_PIPELINE_AUDIT.md).

## Windows x64 Qualification — Wave 1 & Store MSIX (`2026-12-06`)

- **Base branch / starting commit:** `release/0.5.0` at `0f7fb8c`, plus Windows-host fixes on `release/0.5.0` (`parseNvidiaSmiMaxCuda` `CUDA UMD Version` support in `src/main-process/system-cuda-detector.js`, Store `ctranslate2/cudnn64_9.dll` pruning + exact-path `nvidia_dll_loader.py` SHA-256 check in `scripts/build-msix.js`, and test fixes in `tests/js/system-cuda-detector.test.js`, `tests/js/ai-addon-setup.test.js`, and `tests/js/msix-packaging.test.js`).
- **Environment:** Windows 11 x64 (`Windows NT 10.0.26300.0`), NVIDIA GeForce RTX 4070 (`Driver Version: 621.47`, `CUDA UMD Version: 13.5`), NVIDIA CUDA `13.5` Toolkit installed (no CUDA `12.x` Toolkit and no cuDNN `9` installed on host), Node `v22.15.0` (`npm 10.9.2`), Electron `46.0.0-alpha.15`, Python `3.13.17` (`.venv`) / bundled standalone Python `3.13.18+20261201`, Rust `1.100.1` (`x86_64-pc-windows-msvc`), `cargo-audit 0.22.2`, Windows SDK `10.0.19041.0`.

### 1. Automated Regression, Supply-Chain, Rust & Legal Gates

- `npm run test:all`: **PASS** (`exit=0`)
  - `test:syntax`: `91` JavaScript files checked under `src/`.
  - `test:js`: `1,448` tests (`1,443 passed, 0 failed, 0 cancelled, 5 skipped`).
  - `test:python`: `1,016 passed, 5 skipped`.
  - `test:python-syntax`: recursive check under `backend/` clean.
- `py -3.13 scripts/agents/validate_setup.py`: **PASS** (`exit=0`, `18` canonical skills validated).
- `py -3.13 scripts/check-build-requirements-closure.py windows`: **PASS** (`exit=0`, `ok requirements-windows-build.txt`).
- `npm audit --omit=dev`: **PASS** (`exit=0`, `0` vulnerabilities).
- `native/speakrs-cli`:
  - `cargo +1.100.1 test --locked`: **PASS** (`10` passed: `9` unit + `1` integration `npz_compat`).
  - `cargo audit --deny warnings`: **PASS** (`118` crate dependencies scanned against `1,617` advisories, `0` vulnerabilities, `0` warnings).
- `native/speakrs-cpu-smoke`:
  - `cargo +1.100.1 test --locked`: **PASS** (`9` unit tests passed).
  - `cargo audit --deny warnings`: **PASS** (`73` crate dependencies scanned against `1,617` advisories, `0` vulnerabilities, `0` warnings).
- `npm run legal:sbom` & `npm run legal:release-assets`: **PASS** (`exit=0`, `68` direct Python pins, `ffmpeg-8.1.2.tar.xz` SHA-256 `464beb5e7bf0c311e68b45ae2f04e9cc2af88851abb4082231742a74d97b524c` verified).
- `scripts/probe-speakrs-windows-cuda.ps1`: **PASS** (`exit=0`, CUDA PTX tiers present, no `hf-hub`/`ort`/`online`, `9/9` Speakrs model files verified, `inference_device=cuda`, `segments=6`, `speakers=1`).

### 2. Direct Windows Build (`dist/win-unpacked` & NSIS)

- `npm run build` (unsigned local build, `package.json` `build.win.target` strictly `nsis`): **PASS** (`exit=0`).
  - Installer artifact: `dist/AvaNevis-Setup-0.4.1.exe` (`272,188,943` bytes, SHA-256 `7f64d6a3e46d33e52b0b1721037f9b71d4c5c0f41166ac41a559d5280e7ba55c`).
- `node scripts/verify-speakrs-packaging.js --packaged` & `--check-product-modes dist/win-unpacked/resources/bin/speakrs-cli.exe`: **PASS** (`exit=0`).
  - `speakrs-cli.exe`: `90,031,616` bytes, SHA-256 `f4f32624c7cbb1e7cff2e2e9b94fde73c19cc55196a6722838cc27324d91b4fb`.
  - `speakrs-two-speaker-16k.wav`: `455,230` bytes, SHA-256 `1eed9687badcdd0d554638c8229fdb48d5c80e21ed1393c3bb5621f0c83bd998`.
- Bundled Python (`dist/win-unpacked/resources/python/python.exe`, `AVANEVIS_PACKAGED=1`, `PYTHONNOUSERSITE=1`):
  - Version `3.13.18`, `ctranslate2==4.9.2`, `faster_whisper==1.2.1`, `onnxruntime==1.32.0` imported cleanly.
  - Confirmed `pip` and `ensurepip` are absent (`importlib.util.find_spec` returned `None` for both).
  - Confirmed `ctranslate2/cudnn64_9.dll` (`266,288` bytes, SHA-256 `9edbcdff73b0af070eb160b2ce66e59feca04aa017351d8eedcc5e8e149967d2`) remains present for direct managed CUDA and matches `src/main-process/windows-cuda.lock.json` `bundledDispatcher`.

### 3. Wave 1 Isolated RTX 4070 Hardware Smokes

All smokes ran in isolated temporary user-data directories; the local user profile remained untouched.

- **Speakrs `0.8.1` CUDA & legacy Pyannote migration:**
  - `loadManifest` normalized a synthetic legacy `diarization.engine === 'pyannote'` manifest to `speakrs` / `notConfigured`.
  - `setupDiarizationAddon` downloaded and validated `9/9` pinned Speakrs `0.8.1` model files via packaged `speakrs-cli.exe`, removed synthetic legacy `ai-addons/dependencies/diarization/` and `ai-addons/tokens/diarization-huggingface-token.bin`, and preserved `recordings/meetings.json` `ai.diarization` metadata.
  - Packaged `speakrs-cli.exe` on `speakrs-two-speaker-16k.wav`: `SPEAKRS_EXCLUSIVE=1` (`device="cuda"`, `annotationSource="exclusive_speaker_diarization"`, `6` segments), `SPEAKRS_EXCLUSIVE=0` (`device="cuda"`, `annotationSource="speaker_diarization"`, `6` segments), `SPEAKRS_NUM_SPEAKERS=2` failed closed (`exit=1`, auto-only error).
- **Whisper CPU (`int8`) + Managed Windows CUDA 12 (`windows-cuda12-cp313-v2`) + `ctranslate2 4.9.2`:**
  - Bundled Python transcribed `speakrs-two-speaker-16k.wav` on CPU `int8` (`1` merged segment, `276` chars).
  - `createWindowsCudaRuntime` installed pinned `windows-cuda12-cp313-v2` (`nvidia-cublas-cu12==12.9.2.10` + `nvidia-cudnn-cu12==9.10.2.21`), probed `ctranslate2==4.9.2` `float16` ready, and transcribed the fixture on `cuda` / `float16` (`1` merged segment, `277` chars).
  - `uninstall()` removed the managed CUDA tree (`isPresent() === false`) and restored CPU `int8` fallback (`1` segment).
- **Parakeet Windows CUDA (`parakeet-onnx-win-cuda-v1`):**
  - `setupParakeet` verified all `18` wheels from `build/parakeet/windows-cuda.lock.json` (including `onnxruntime-gpu==1.23.2`, `onnx-asr==0.12.0`, `numpy==2.5.5`, `packaging==26.4`), `parakeet-tdt-0.6b-v2`, and `silero_vad.onnx`, passed `CUDAExecutionProvider` probe, and reached `ready`.
  - `transcription.parakeet_transcriber` transcribed `speakrs-two-speaker-16k.wav` via `parakeet_bootstrap.py` (`-S -P`) on `cuda` / `float32` (`6` segments, `276` chars, `.captions.json` written).
- **`llama.cpp b13023` Windows CUDA (`12.4` and `13.5`) with `Ternary-Bonsai-2-9B-Q2_0.gguf`:**
  - Verified SHA-256 digests against `src/ai-addon-state.js` for `llama-b13023-bin-win-cuda-12.4-x64.zip` (`375,825,095` B), `cudart-llama-bin-win-cuda-12.4-x64.zip` (`391,443,627` B), `llama-b13023-bin-win-cuda-13.5-x64.zip` (`234,970,348` B), `cudart-llama-bin-win-cuda-13.5-x64.zip` (`426,314,199` B), and `Ternary-Bonsai-2-9B-Q2_0.gguf` (`2,556,640,128` B).
  - `readStoreLlamaCudaMajor` returned `12` for CUDA `12.4` `ggml-cuda.dll` and `13` for CUDA `13.5` `ggml-cuda.dll`.
  - Both `b13023` CUDA `12.4` and CUDA `13.5` passed live RTX 4070 (`-ngl 99`) `llama-cli.exe` (`287.5` / `298.1` prompt t/s, `120.5` / `124.0` gen t/s; `--reasoning off --reasoning-effort none --reasoning-budget 0` returned `READY` at `80.7` gen t/s) and `llama-server.exe` (`/health` + `/v1/chat/completions` HTTP `200`).

### 4. Wave 2 Microsoft Store MSIX Build & Store-Mode Qualification (`MS-4`–`MS-6`, partial `MS-8`)

- **Staged non-NVIDIA Store runtimes:**
  - Trimmed `llama.cpp b13023` CUDA `13.5` (`27` files, `279,247,645` bytes: `llama-cli.exe`, `llama-server.exe`, `llama-cli-impl.dll`, `llama-server-impl.dll`, `llama-common.dll`, `llama.dll`, `mtmd.dll`, `libomp.dll`, `ggml.dll`, `ggml-base.dll`, `ggml-rpc.dll`, `14` `ggml-cpu-*.dll` files, `ggml-cuda.dll`, `LICENSE-LLVM-OpenMP`; zero `cudart`/`cublas*`). Verified `llama-cli.exe` ran on RTX 4070 against the host CUDA `13.5` Toolkit alone (`PATH` restricted to `CUDA\v13.5\bin\x64` and `System32`).
  - Non-NVIDIA Parakeet (`3,181` files, `487,046,730` bytes from the `11` non-NVIDIA wheels in `build/parakeet/windows-cuda.lock.json`) passed `verifyBundledParakeetRuntimeDir({ expectedPythonAbi: 'cp313' })` and `assertNoForbiddenNvidiaPayload`.
- **MSIX build (`node scripts/build-msix.js --test-identity --skip-prepare-build ...`):** **PASS** (`exit=0`)
  - Output artifact (unsigned local test-identity build): `dist/msix/AvaNevis-Store-0.4.1-x64.msix` (`891,271,536` bytes, SHA-256 `2d192a6957fe31e91e050ab959ffdac301674d401f801808eae686488b0e60e1`, `11,656` zip entries).
  - Verified `AppxManifest.xml` (`Identity Name="AvaNevis.LocalTest"`, `Version="0.4.1.0"`, `ProcessorArchitecture="x64"`, `MinVersion="10.0.19041.0"`, `MaxVersionTested="10.0.26100.0"`, `rescap:Capability Name="runFullTrust"`, `DeviceCapability Name="microphone"`, `45` visual assets).
  - Verified inside `.msix`: `app/resources/distribution-mode.json` (`{"mode":"store","channel":"microsoft-store"}`), `app/resources/bin/speakrs-integrity.json` matches raw bytes of `speakrs-cli.exe` and `speakrs-two-speaker-16k.wav`, `27` `llama-cpp` entries, `3,181` `parakeet` entries, `0` `cudnn*` entries, `0` `pip` entries, and `build/resources/python/Lib/site-packages/ctranslate2/cudnn64_9.dll` untouched for direct NSIS.
- **Store-mode runtime checks on `dist/msix/win-unpacked`:** **PASS**
  - `resolveDistributionMode`: `distributionMode: "store"`, `storeChannel: "microsoft-store"`, `allowsRuntimeCodeDownload: false`, `allowsSelfUpdate: false`.
  - `createUpdaterService`: `mode: "store-managed"` with `autoUpdater` unused.
  - `detectWindowsSystemCuda`: on driver `621.47` (`maxCudaVersion: "13.5"`) + CUDA `13.5` Toolkit (no CUDA 12, no cuDNN 9):
    - `llamaCudaMajor: 13`: `recording: ready`, `whisperCpu: ready`, `speakrs: ready`, `llamaCpp: ready`, `whisperGpu` & `parakeetGpu`: `CUDA_12_AND_CUDNN_9_REQUIRED`.
    - `llamaCudaMajor: 12`: `llamaCpp` failed closed (`ready: false`, `MISSING_CUDA_TOOLKIT`).
  - Bundled Store Python (with `ctranslate2/cudnn64_9.dll` pruned and `CUDA_VISIBLE_DEVICES=""`) transcribed `speakrs-two-speaker-16k.wav` on CPU `int8` (`1` segment, `276` chars).
  - Bundled Store `speakrs-cli.exe` ran on RTX 4070 CUDA (`6` segments).
  - Bundled Store `parakeet` passed `verifyBundledParakeetRuntimeDir` and `-S -P` bootstrap import (`onnxruntime 1.23.2`, `onnx_asr`).
  - Bundled Store `llama-cli.exe` (`STORE_OK`, `301.9` prompt t/s, `92.1` gen t/s) and `llama-server.exe` (`/health` + `/v1/chat/completions` HTTP `200`, `"OK"`) ran on RTX 4070 using only host CUDA `13.5` Toolkit `bin\x64` + `System32`.

## Linux x86_64 Qualification — Wave 1 (`2026-12-07`)

- **Base branch / starting commit:** `release/0.5.0` at `70f9dea`.
- **Environment:** `CachyOS Linux` x86_64 (`7.3.8-1-cachyos`), `AMD Ryzen 7 9850X3D` (`8` cores / `16` threads, `30.5 GiB` / `32.78 GB` RAM), `NVIDIA GeForce RTX 4070` (`Driver Version: 620.85.02`, `CUDA UMD Version: 13.5`), system `/opt/cuda` `13.5.37` Toolkit (`nvcc` `release 13.5, V13.5.37`, no system `libcudnn.so.9`), Node `v26.14.0` (`npm 11.21.3`), Electron `46.0.0-alpha.15`, Python `3.13.15` (`.venv`) / bundled standalone Python `3.13.18+20261201`, Rust `1.88.0` (`cargo 1.88.0`), `cargo-audit 0.22.2`.

### 1. Automated Regression, Supply-Chain, Rust & Legal Gates

- `npm run test:all`: **PASS** (`exit=0`)
  - `test:syntax`: `91` JavaScript files checked under `src/`.
  - `test:js`: `1,515` tests (`1,512 passed, 0 failed, 0 cancelled, 3 skipped`).
  - `test:python`: `1,020 passed, 3 skipped` (`41.71s`).
  - `test:python-syntax`: recursive check under `backend/` clean.
- `python3 scripts/agents/validate_setup.py` & `.venv/bin/python scripts/agents/validate_setup.py`: **PASS** (`exit=0`, `18` canonical skills validated).
- `.venv/bin/python scripts/check-build-requirements-closure.py linux`: **PASS** (`exit=0`, `ok requirements-linux-build.txt`).
- `npm audit --omit=dev`: **PASS** (`exit=0`, `0` vulnerabilities).
- `native/speakrs-cli`:
  - `cargo test --locked`: **PASS** (`9` passed: `8` unit + `1` integration `npz_compat`).
  - `cargo audit --deny warnings`: **FAIL** (`exit=1`, `118` crate dependencies scanned against `1,626` advisories; `2` advisories on `serde_json 1.0.154` published `2026-12-06`: `RUSTSEC-2026-0649`, `RUSTSEC-2026-0650`, solution `>=1.0.157`).
- `native/speakrs-cpu-smoke`:
  - `cargo test --locked`: **PASS** (`8` unit tests passed).
  - `cargo audit --deny warnings`: **FAIL** (`exit=1`, `73` crate dependencies scanned against `1,626` advisories; same `2` advisories on `serde_json 1.0.154`: `RUSTSEC-2026-0649`, `RUSTSEC-2026-0650`, solution `>=1.0.157`).
- `npm run legal:sbom` & `npm run legal:release-assets`: **PASS** (`exit=0`, `68` direct Python pins, `ffmpeg-8.1.2.tar.xz` SHA-256 `464beb5e7bf0c311e68b45ae2f04e9cc2af88851abb4082231742a74d97b524c` verified; `legal/PYTHON-BUNDLED-PACKAGES.md` timestamp-only diff restored so tracked files remain clean).

### 2. Packaged Linux Build Verification (`dist/`)

- Packaged artifacts verified (`dist/`):
  - `dist/AvaNevis-Setup-0.4.1.AppImage`: `393,175,710` bytes, SHA-256 `42c047e6d2113bcecf1604f2c126d7797647e43b5f16e44aaecff0359ea35743`.
  - `dist/AvaNevis-Setup-0.4.1.pkg.tar.zst`: `355,224,991` bytes, SHA-256 `5efa87843554a9fe20c884155ea06f14d5d7c55b66a62ecdf8aad6186ac7fa76`.
  - `dist/AvaNevis-Setup-0.4.1.deb`: `292,294,576` bytes, SHA-256 `146c0535d71a6cbd329f613288e5119fd79931c1f2b9c5aed9a3a8cee258a005`.
  - `dist/linux-unpacked/resources/bin/speakrs-cli`: `89,758,568` bytes, SHA-256 `8d649bdc9e0d7631e274492d90032ce386fe5053451f78946e4200701777c55a`.
  - `dist/linux-unpacked/resources/bin/speakrs-two-speaker-16k.wav`: `455,230` bytes, SHA-256 `1eed9687badcdd0d554638c8229fdb48d5c80e21ed1393c3bb5621f0c83bd998`.
- `node scripts/verify-linux-packaging.js --unpacked --appimage --pacman --deb`: **PASS** (`exit=0`).
- `node scripts/verify-speakrs-packaging.js --packaged` & `--check-product-modes dist/linux-unpacked/resources/bin/speakrs-cli`: **PASS** (`exit=0`).
- Bundled Python (`dist/linux-unpacked/resources/python/bin/python3`, `AVANEVIS_PACKAGED=1`, `PYTHONNOUSERSITE=1`):
  - Version `3.13.18`, `ctranslate2==4.9.2`, `faster_whisper==1.2.1`, `onnxruntime==1.32.0` imported cleanly.
  - Confirmed `pip` and `ensurepip` are absent (`importlib.util.find_spec` returned `None` for both).

### 3. Wave 1 Isolated RTX 4070 Hardware Smokes

All smokes ran in isolated `/tmp/avanevis-linux-smoke-*` directories (cleaned up afterward); user profile and Hugging Face caches remained untouched.

- **Whisper CPU (`int8`) + Managed Linux CUDA 12 (`linux-x64-cuda12`) + `ctranslate2 4.9.2`:**
  - Bundled Python transcribed `speakrs-two-speaker-16k.wav` offline (`HF_HUB_OFFLINE=1`, `AVANEVIS_TRANSCRIPTION_LOCAL_FILES_ONLY=1`, `ORT_DISABLE_TELEMETRY=1`, `ORT_RUNNING_UNIT_TESTS=1`) on CPU `int8` (`1` merged segment, `277` chars).
  - `createGpuRuntimeService` installed pinned `LINUX_CUDA12_RUNTIME_CATALOG` (`nvidia-cublas-cu12==12.9.2.10` + `nvidia-cudnn-cu12==9.22.0.52`) via AvaNevis's stdlib-`zipfile` extractor into isolated `ai-addons/cuda/python`, verified all `13/13` `.so` SHA-256s via `verifyLinuxCudaRuntimeIntegrity`, stripped poisoned ambient `LD_LIBRARY_PATH` via `buildManagedLinuxCudaLibraryPath` (emitting only managed `nvidia/cublas/lib`, `nvidia/cudnn/lib`, and `/usr/lib`), probed `ctranslate2==4.9.2` CUDA ready (`statusCode: "ready"`, `matchedProfile: "cuda12"`), and transcribed `speakrs-two-speaker-16k.wav` on `cuda` / `float16` (`1` merged segment, `277` chars).
  - `uninstall-gpu` removed the managed CUDA tree (`fs.existsSync === false`), `resolveCudaStatusForTranscription()` returned `null`, `checkCudaRuntimeStatus()` returned `statusCode: "missingLibraries"`, and CPU `int8` fallback transcribed cleanly (`1` merged segment, `277` chars).
- **Speakrs `0.8.1` CUDA & legacy Pyannote migration:**
  - `loadManifest` normalized a synthetic legacy `diarization.engine === 'pyannote'` manifest to `speakrs` / `notConfigured`.
  - `setupDiarizationAddon` with packaged `speakrs-cli` and managed CUDA 12 `LD_LIBRARY_PATH` downloaded and validated `9/9` pinned Speakrs `0.8.1` model files on `cuda`, removed synthetic legacy `ai-addons/dependencies/diarization/` and `ai-addons/tokens/diarization-huggingface-token.bin`, and preserved `recordings/meetings.json` `ai.diarization` metadata.
  - Packaged `speakrs-cli` on `speakrs-two-speaker-16k.wav` (cleared ambient `LD_LIBRARY_PATH` + managed CUDA 12 `LD_LIBRARY_PATH`): `SPEAKRS_EXCLUSIVE=1` (`device="cuda"`, `annotationSource="exclusive_speaker_diarization"`, `6` segments), `SPEAKRS_EXCLUSIVE=0` (`device="cuda"`, `annotationSource="speaker_diarization"`, `6` segments), `SPEAKRS_NUM_SPEAKERS=2` failed closed (`exit=1`, `SPEAKRS_NUM_SPEAKERS is not supported; speakrs 0.8.1 is auto-only`).
- **`llama.cpp b13023` Linux CUDA `12.8` and `13.5` with `Qwen3.5-9B-Q4_K_M.gguf`:**
  - Verified SHA-256 digests and byte sizes against `src/ai-addon-state.js` for `llama-b13023-bin-ubuntu-cuda-12.8-x64.tar.gz` (`229,947,602` B), `cudart-llama-b13023-bin-ubuntu-cuda-12.8-x64.tar.gz` (`594,373,365` B), `llama-b13023-bin-ubuntu-cuda-13.5-x64.tar.gz` (`233,870,844` B), `cudart-llama-b13023-bin-ubuntu-cuda-13.5-x64.tar.gz` (`444,080,290` B), all `32` common/CUDA runtime `requiredFiles` + `3` `cudart` `.so` files per variant, and `Qwen3.5-9B-Q4_K_M.gguf` (`5,680,522,464` B, SHA-256 `03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8`).
  - `readelf -d` on `llama-cli`, `llama-server`, and `libggml-cuda.so` confirmed zero `libnccl.so.2` dependency (`libggml-cuda.so` links `libcudart.so.12`/`13`, `libcublas.so.12`/`13`, `libcublasLt.so.12`/`13`, and `libcuda.so.1`).
  - Both `b13023` CUDA `12.8` and CUDA `13.5` passed live RTX 4070 (`-ngl 99`, cleared ambient `LD_LIBRARY_PATH` + explicit runtime/`/usr/lib` dirs):
    - CUDA `12.8`: `llama-cli` (`--reasoning off --reasoning-effort none --reasoning-budget 0`) returned `READY` (`501.0` / `462.1` prompt t/s, `72.7` / `66.0` gen t/s); `llama-server` passed `/health` (`200`) + `/v1/chat/completions` (`200` with `LLAMA_API_KEY`, `content: "READY"`, `reasoningContent: null`).
    - CUDA `13.5`: `llama-cli` returned `READY` (`492.4` / `491.4` prompt t/s, `72.1` / `71.1` gen t/s); `llama-server` passed `/health` (`200`) + `/v1/chat/completions` (`200` with `LLAMA_API_KEY`, `content: "READY"`, `reasoningContent: null`).

### 4. Linux CUDA 13 Feasibility Notes

- **Dependency & binary inspection:**
  - `ctranslate2==4.9.2` (`libctranslate2-f05ccfd2.so.4.9.2`): `readelf -d` shows `$ORIGIN` `RPATH` with system/OpenMP `NEEDED` libraries; `strings` confirms it `dlopen`s `libcublas.so.12` (not `.so.13`).
  - Parakeet Linux (`build/parakeet/linux-cuda.lock.json`): pins `cudaMajor: 12`, `onnxruntime-gpu==1.23.2`, and `nvidia-*-cu12` wheels (`nvidia-cublas-cu12==12.9.2.10`, `nvidia-cudnn-cu12==9.26.0.51`, `nvidia-cuda-nvrtc-cu12==12.9.86`, `nvidia-cuda-runtime-cu12==12.9.79`, `nvidia-cufft-cu12==11.4.1.4`, `nvidia-curand-cu12==10.3.10.19`, `nvidia-nvjitlink-cu12==12.9.86`).
  - Packaged `speakrs-cli`: `readelf -d` shows only `libgcc_s.so.1`, `libm.so.6`, and `libc.so.6`. Empirically passed (`exit=0`, `device="cuda"`, `annotationSource="exclusive_speaker_diarization"`, `6` segments) under (a) cleared `LD_LIBRARY_PATH` (driver `libcuda.so.1` only), (b) `LD_LIBRARY_PATH=/opt/cuda/lib64:/usr/lib` (CUDA `13.5` Toolkit), and (c) managed CUDA 12 `LD_LIBRARY_PATH`. `LD_DEBUG=libs` confirmed `speakrs-cli` only `dlopen`ed `/usr/lib/libcuda.so.1` for its embedded PTX kernels on RTX 4070 (while its embedded `cudakit` strings also support `libcublas.so.12`/`13`, `libcublasLt.so.12`/`13`, `libcudnn.so.9`, and `libnvrtc.so.12`/`13`).
  - `llama.cpp b13023` CUDA `13.5`: empirically ran `llama-cli` (`-ngl 99`) using host `/opt/cuda/lib64` alone (`LD_LIBRARY_PATH=<llama-dir>:/opt/cuda/lib64:/usr/lib`, without the `cudart-13.5` tarball) and returned `READY` (`461.3` / `482.4` prompt t/s, `67.3` / `65.9` gen t/s), matching the pinned `cudart-13.5` tarball run.
- **Codebase admission blockers for Linux CUDA 13:**
  - `src/main-process/cuda-runtime-helpers.js`: `CUDA_RUNTIME_PROFILES.cuda13.supported` is `false` and `SUPPORTED_TRANSCRIPTION_CUDA_PROFILE_IDS` is `['cuda12']`.
  - `src/main-process/linux-cuda-runtime-catalog.js`: `LINUX_CUDA12_RUNTIME_CATALOG` pins only `cudaMajor: 12` (`13` required `.so` files) and lists `libcublas.so.13` / `libcublaslt.so.13` under `unsupportedLibraryPrefixes`.
  - `src/main/gpu-runtime-service.js`: `getLinuxCudaCatalog` defaults to `getLinuxCuda12RuntimeCatalog`; `verifyLinuxCudaIntegrityForLiveProbe` and `checkCudaRuntimeStatus` reject CUDA 13 libraries (`unsupportedRuntimeMajor`), and `resolveLinuxCudaDriverLibraryDirs` allowlists only `/usr/lib`, `/usr/lib64`, and `/usr/lib/x86_64-linux-gnu` (excluding `/opt/cuda/lib64`). Both Linux Speakrs (`getLinuxSpeakrsUnavailableReason`) and Linux Summaries & Chat (`getLinuxSummaryUnavailableReason`) gate on `isLinuxCudaStatusReadyForAdmission(cudaStatus)`.
  - `src/ai-addon-state.js` & `src/ai-addon/manifest-store.js`: `SUMMARY_RUNTIME_CUDA13_ARTIFACTS['linux-x64']` (`llama-cpp-b13023-linux-x64-cuda-13.5`) is pinned and audited by `validateSummaryRuntimeArtifact`, and `getSummaryRuntimeArtifactForPlatform` supports `options.cudaMajor === 13`, but no production caller passes `{ cudaMajor: 13 }` yet, so Linux remains on `b13023RuntimeArtifacts['linux-x64']` (`cuda-12.8`).
- **v0.5.0 takeaway:** Linux Whisper (`ctranslate2 4.9.2`), Parakeet (`onnxruntime-gpu 1.23.2`), Speakrs admission, and default `llama.cpp b13023` stay pinned to managed CUDA 12 (`linux-x64-cuda12` + `cuda-12.8`) for `v0.5.0`; `b13023` CUDA `13.5` (`cudart-13.5` and host `/opt/cuda/lib64`) is empirically verified for future Linux CUDA 13 opt-in.

### 5. Electron `46.0.0-beta.2` Pin Refresh (`2026-12-10`)

- **Slice / base:** L-1 (plan Section 10) on `release/0.5.0` at `9c26a09`; same CachyOS x86_64 host (Hyprland/Wayland session, a Secret Service provider reachable over the session D-Bus).
- **Pin:** `electron` `46.0.0-beta.1` → `46.0.0-beta.2` (exact). `npm view electron versions` listed `46.0.0-beta.2` as the newest Electron 46 release, with no `46.0.0` stable (`latest` dist-tag `45.7.0`). Runtime reports Electron `46.0.0-beta.2`, Chromium `160.0.8195.11`, Node `26.14.0`. Only the `electron` entries changed in `package-lock.json` (version, tarball URL, integrity).
- **`electron-builder`:** `26.18.0` remains the newest stable (only `27.0.0-alpha.*` is newer); left unchanged. The full `npm audit` still reports `10` moderate dev-only advisories through `glob`, and the only offered fix is a downgrade to `electron-builder 25.1.8`.
- `npm ci`: **PASS** (`exit=0`). `npm audit --omit=dev`: **PASS** (`exit=0`, `0` vulnerabilities).
- `WAYLAND_DISPLAY= npm run test:all`: **PASS** (`exit=0`)
  - `test:syntax`: `95` JavaScript files checked under `src/`.
  - `test:js`: `1,614` tests (`1,611 passed, 0 failed, 0 cancelled, 3 skipped`).
  - `test:python`: `1,029 passed, 3 skipped` (`41.23s`).
  - `test:python-syntax`: recursive check under `backend/` clean.
- **Linux `safeStorage` on the new pin (dev runs, disposable scratch profiles, real app profile untouched):**
  - `AVANEVIS_SAFESTORAGE_SMOKE=1 electron . --user-data-dir=<scratch>`: **PASS** (`exit=0`). Backend `gnome_libsecret`, `encryptionAvailable: true`, `isBasicText: false`, `v11`/`v12`-gated round-trip `true`, `ok: true`, legal notices readable, and Speakrs plus Summaries & Chat reported unsupported without a managed CUDA runtime.
  - `tests/fixtures/electron/token-migration-smoke.js` in `async-roundtrip` mode:
    - `--password-store=gnome-libsecret`: backend `gnome_libsecret`, ciphertext prefix `v11`, `protectedByAppPolicy: true`, round-trip `true`, `shouldReEncrypt: false`.
    - `--password-store=basic`: backend `basic_text`, prefix `v10`, `protectedByAppPolicy: false` (rejected as expected).
    - `gnome-libsecret` with an unreachable D-Bus session bus: backend label still `gnome_libsecret` and async availability `true`, but prefix `v10` (fixed-key fallback), `protectedByAppPolicy: false` (rejected as expected).
  - The `v11` (desktop keyring) / `v12` (Secret portal) / `v10` (fixed key) mapping from `46.0.0-beta.1` still holds. The pinned-version gates in `src/ai-addon-token-store.js` and `src/main-process/linux-electron-bootstrap.js` now name `46.0.0-beta.2`. The legacy Electron 45 → 46 upgrade/downgrade path in `scripts/run-electron-token-migration-smoke.js` was not rerun, because it needs a separate Electron 45 binary. The `v12` Secret-portal path was not exercised on this host.
- **Legal:** No legal or SBOM input names the Electron version (`legal:sbom` covers only Python pins), so `legal:sbom` / `legal:release-assets` were not rerun.
- **Follow-up:** The packaged AppImage `safeStorage` check ran in L-4 (section 6). For the final release pin and its remaining Linux checks, see [Pre-H-9 Gate A](#pre-h-9-gate-a--final-electron-pin-2026-12-11).

### 6. Linux Integration Checkpoint — `L-4` (`2026-12-10`)

- **Slice / base:** L-4 (plan Section 10) on `release/0.5.0` at `f25d831`; same CachyOS x86_64 host (Hyprland/Wayland/PipeWire, RTX 4070, driver `620.85.02`). Integrates L-1 (Electron `46.0.0-beta.2`), L-2 (Linux Python trims), L-2b (unchecked-hash bytecode) and L-3 (Windows/Store trims, code only). No source change was needed, so `npm run test:all` was not rerun; the L-3 result on `f25d831` (`exit=0`) stands.
- `npm run build:linux` (one run): **PASS** (`exit=0`). The prepare step applied the Linux trims and compiled `1,752/1,752` sources to unchecked-hash bytecode (`30,433,389` B). Artifacts and SHA-256s are in [V0_5_BUNDLE_AUDIT.md](V0_5_BUNDLE_AUDIT.md) §1.2 G: AppImage `334,617,418` B, `pacman` `306,928,914` B, `deb` `253,017,140` B, `linux-unpacked` `948,067,329` B.
- `npm run verify:linux:packaged -- --unpacked --appimage --pacman --deb`: **PASS** (`exit=0`). `node scripts/verify-speakrs-packaging.js --packaged`: **PASS** (`exit=0`).
- **Bytecode in every package format:**
  - The verifier's own coverage: in `linux-unpacked`, the header, coverage and orphan checks plus the runtime probe that re-hashes all `1,752` sources with the packaged interpreter; in the AppImage, `pacman` and `deb` payloads, the static checks only (magic, unchecked-hash flags, location, coverage, no orphans, no backend bytecode), not the source re-hash.
  - Full source-hash check added in L-4 for all four layouts: the AppImage, `pacman` and `deb` payloads were extracted to a scratch area, and a checker run with each payload's own interpreter (`-I -B`) compared every embedded hash with `importlib.util.source_hash` of the shipped source. Each layout: `1,752` `.pyc`, `1,752` unchecked-hash, `1,752` hash matches, `0` mismatches, `0` orphans, `0` sources without bytecode, and all `1,752` files byte-identical to `linux-unpacked`.
  - `python -v` from the extracted AppImage interpreter with the packaged env (`AVANEVIS_PACKAGED=1`, `PYTHONNOUSERSITE=1`, `PYTHONDONTWRITEBYTECODE=1`, `-s`, `HF_HUB_OFFLINE=1`) importing `sqlite3, json, ssl, faster_whisper, numpy, onnxruntime, av, ctranslate2, huggingface_hub, soxr`: `exit=0`, `284` modules loaded from `.pyc` (`145` stdlib, `139` site-packages), `0` "bytecode is stale" messages, `0` source compiles. The run left every `.pyc` path, size and mtime unchanged.
- **Packaged AppImage `safeStorage` (Electron `46.0.0-beta.2`, disposable `--user-data-dir`):**
  - `AVANEVIS_SAFESTORAGE_SMOKE=1 AVANEVIS_ALLOW_SMOKE_HOOKS=1 <AppImage> --user-data-dir=<scratch>` (packaged builds need the second variable): **PASS** (`exit=0`). Backend `gnome_libsecret`, `encryptionAvailable: true`, `isBasicText: false`, `v11`/`v12`-gated round-trip `true`, `ok: true`, legal notices readable, packaged Python/ffmpeg/backend paths inside the AppImage mount, and Speakrs plus Summaries & Chat reported unsupported without a managed CUDA runtime. The hook reports the gate result, not the prefix itself.
  - Exact prefix: the shipped Electron binary from the AppImage payload, copied beside a scratch probe app (`resources/app/`; fuses allow this: `OnlyLoadAppFromAsar` and asar integrity are disabled), with `--password-store=gnome-libsecret` and a scratch profile: Electron `46.0.0-beta.2`, backend `gnome_libsecret`, ciphertext prefix `v11`, round-trip `true`, `shouldReEncrypt: false`. `v12` (Secret portal) was not exercised on this host.
- **Non-FUSE2 AppImage runtime:** `file -b` reports `static-pie linked` with `0` `NEEDED` entries; `<AppImage> --appimage-help` with `PATH=/usr/bin:/bin` and an empty environment: **PASS** (`exit=0`, no `libfuse.so.2` or "AppImages require FUSE" text). The host has `libfuse.so.2` installed, so this proves the runtime does not link it, not a launch on a fuse2-free host.
- **Packaged AppImage launch smoke** (isolated `--user-data-dir`, `HOME`, `XDG_*`, offline HF with a scratch copy of the cached Whisper `small` model, CDP on a random local port):
  - Main window ready (`document` complete, loading screen hidden, `isInitializing` false, `#record-btn` present) at about `1.3 s` from spawn. Startup checks passed (Python `3.13.18`, FFmpeg `n8.1.2`); the log shows no app errors. It has two Chromium lines: a systemd `AttachProcessesToUnit` D-Bus failure and the Wayland "not compatible with Vulkan" notice. The app also ran its normal update check (`0.4.1` is current).
  - Python-backed calls: `getSystemInfo()` returned `app`/`electron`/`python`; `listMeetings()` returned an array; `getAudioDevices()` returned `2` inputs plus loopbacks with no error.
  - Transcription through the packaged app: `finalizeRecordingTranscription` on a copy of `tests/fixtures/speakrs-two-speaker-16k.wav` (`language: en`, `modelSize: small`, no CUDA runtime): queue `ready`, meeting `transcriptionStatus: completed`, `whisper` on `cpu` / `int8`, transcript written (`455` chars). This is the recording-finalize IPC, not the import dialog: `select-import-audio` needs a native file chooser and was not exercised.
  - Quit: DevTools `Browser.close` (Electron `app.quit()`, the same `before-quit` path as tray Quit) exited with code `0` in about `3.7 s`, with no leftover processes. SIGTERM is not a clean quit path by design: it closes the window, which opens the close dialog. A first attempt that sent SIGTERM was force-killed after `20 s`.
- **Performance rerun:** see [V0_5_PERFORMANCE_BASELINE.md](V0_5_PERFORMANCE_BASELINE.md) §11. The full suite on `dist/linux-unpacked` (`exit=0`): cold start `renderer_interactive_ms` `317.4 ms` (`[305.6–409.5]`, baseline `347.2`), `15m` CPU `int8` RTF `0.393` (baseline `0.429`), `15m` CUDA 12 RTF `0.086` (baseline `0.081`), `5m` CPU/CUDA `0.358`/`0.080` (baseline `0.395`/`0.085`). Cold start and `15m` CPU are within noise, and the RTF moves sit in native decode and are not attributed to the trims. `model_load_ms` (which includes the `faster_whisper`/`ctranslate2` import) fell by `208–310 ms` in every mode, consistent with the bytecode now being used. Open finding: in `3` of `6` CPU E2E trials across two runs, the transcript appeared `25–33 s` after the queue reported `ready` (baseline about `150 ms`). Not diagnosed; see §11.4.
- **Real-profile incident (disclosed):** while setting up the prefix probe, a first attempt symlinked the payload's Electron binary, which resolved to the real AppImage payload and started the packaged app for about `60 s` with no `--user-data-dir`, so it opened the real profile. It touched only Chromium caches, `Preferences`, `search/history-index.sqlite` (normal startup) and left stale `Singleton*` lock files from the killed process (Chromium clears stale locks on the next launch). `recordings/` (including `meetings.json`) and the Hugging Face cache were not modified. All recorded runs above used disposable profiles.
- **Not run here:** Parakeet v3 hardware smokes (L-5), Speakrs and Summaries & Chat runtime checks, recording capture, and `npm run test:all` (no source change).

## Linux x86_64 Parakeet v3 Qualification — `L-5` (`2026-12-10`)

- **Slice / base:** L-5 (plan Section 10, Workstream A) on `release/0.5.0` at `a4549e7`; same CachyOS x86_64 host (Hyprland/Wayland/PipeWire, RTX 4070, driver `620.85.02`).
- **Builds:**
  - The first CPU `int8` setup, the CPU setup cancel and the first CPU transcriptions ran on the L-4 AppImage from `f25d831`. They found defects 1–3 below.
  - `npm run build:linux` was then run once with fixes 1–3 (`exit=0`): AppImage `334,617,299` B (SHA-256 `4c210b1f67d40dda3ddf5bcde229a214239fb549d800b6649c4c85fd47ffbdde`), `deb` `253,017,344` B, `pacman` `306,938,578` B. `verify:linux:packaged -- --unpacked --appimage --pacman --deb` passed (`exit=0`). All later packaged evidence uses this rebuild.
  - Fixes 4 and 5 were made after the rebuild. They were verified in a dev Electron run (`electron .` from the checkout) against the same disposable profile. **The packaged build in `dist/` does not contain fixes 4 and 5.**
- **Method:**
  - Every launch used an explicit disposable `--user-data-dir`, with isolated `HOME`/`XDG_*`, offline Hugging Face and no token.
  - The app was driven over a random local DevTools port through its real renderer paths: Settings adapter select, the setup/Repair/Remove buttons (with the `confirm` text recorded), and `finalizeRecordingTranscription` on audio copied into the profile's `recordings/`.
  - Quit used `Browser.close` (the `before-quit` path). Process, `/proc/<pid>/maps` and `nvidia-smi` samples were taken during each job.
  - Multi-GB adapters ran in a disk-backed temporary profile: in a RAM-backed `/tmp` profile, CUDA Repair correctly refused with `Not enough free disk space … Free 1.50 GB and retry.`
  - The real profile's `recordings/` mtime listing was identical before and after.
- **Fixtures:** all are derived from `tests/fixtures/speakrs-two-speaker-16k.wav` (two synthetic English voices, reference text in `generate_speakrs_fixture.ps1`): `14.22 s` as is, and `113.8 s` / `455.2 s` as 8× / 32× loops. **Non-English fixtures were not exercised.** The host has no local TTS and no non-English speech audio, and fetching clips was out of scope (no network beyond the app's own setup). Non-English auto-detection on Linux therefore remains open. macOS covered fr/es/de.
- **CPU `int8` (`parakeet-onnx-linux-cpu-v1`, lock `f3132fb2…`):**
  - The consent dialog showed `Model and runtime download: 646 MB`; after fix 3 it also shows `Free disk space needed: 750 MB`. Progress showed bytes, speed and ETA through downloading → verifying → validating. Ready in `12.1 s` (`13.1 s` in the second profile).
  - Downloads matched the catalog SHA-256s: model `670,619,803` B, VAD `2,327,524` B, `onnx-asr` wheel `3,980,006` B (total `676,927,333` B).
  - Cancel at `169 MB` returned to `Not set up` with no error banner and no staged files.
  - A Repair of a Ready adapter, cancelled at `210 MB`, kept it `Ready`, again with no error and no staged files.
- **CUDA `fp32` (`parakeet-onnx-linux-cuda-v1`, lock `aba035b1…`, its own 17-wheel CUDA 12 closure inside the Parakeet runtime tree):**
  - Consent showed `Free disk space needed: 8.7 GB` (after fix 3). Ready in `87.5 s`.
  - Download `4,633,672,303` B = wheels `2,081,399,060` B + fp32 model `2,549,945,719` B + VAD; every file matched the pinned hashes. The extracted runtime is `3,449,668,480` B.
  - Cancel at `654 MB` left CPU Ready and nothing partial.
  - The transcriber mapped `libonnxruntime_providers_cuda.so`, `libcudnn.so.9`, `libcublas(Lt).so.12`, `libcudart.so.12`, cuFFT and cuRAND, all from the profile's Parakeet runtime tree.
  - `nvidia-smi` listed the transcriber PID at `3612–3798 MiB`. After exit the PID was gone and used VRAM returned to its pre-job baseline (about `970 MiB`, including two unrelated desktop GPU processes).
- **Transcription (English, `language: auto`)** — child wall time including model load:

  | Clip | Parakeet v3 CPU `int8` | Parakeet v3 CUDA `fp32` | Whisper `small` CPU `int8` |
  | --- | ---: | ---: | ---: |
  | `14.22 s` | `1.14–1.20 s` (RTF `0.08`) | `1.25–1.34 s` (RTF `0.09`) | `1.45 s` (RTF `0.10`) |
  | `113.8 s` | `3.68–3.69 s` (RTF `0.032`) | `2.48–2.50 s` (RTF `0.022`) | `41.8 s` (RTF `0.367`) |
  | `455.2 s` | — | `6.37 s` (RTF `0.014`) | — |

  - Meetings were stored with `transcriptionEngine: parakeet`, device `cpu`/`int8` or `cuda`/`float32`, `language: en`, and (after fix 2) `detectedLanguage: en` and `languageSource: parakeet-v3-auto`.
  - `.captions.json` had word precision with `5` / `41` / `162` cues (CPU `161` on `455 s`) and a `sha256:` source hash. The Markdown header read `Parakeet v3` / `Language: English`. Audio hashes were unchanged.
- **English parity note (Decision A1), WER against the reference** (lowercased, punctuation stripped; "10" vs "ten" counted as an error):

  | Engine | `14.22 s` | `113.8 s` |
  | --- | ---: | ---: |
  | Parakeet v3, CPU and CUDA (identical text) | `4.3%` | `4.8%` |
  | Whisper `small` | `6.4%` | `28.2%` |

  - Parakeet's only errors are "Zyra" for "Zira" and "10" for "ten".
  - Whisper `small` also wrote "prepare" and, on the 8× loop, dropped about 1.5 repetitions and inserted a hallucinated phrase.
  - The looped synthetic clip exaggerates Whisper's long-window weakness, so read this as a sanity check, not a benchmark.
  - A v2 parity run was not possible: staging real v2 weights would need a download outside the app's flow.
- **Fail-closed and recovery:**
  - **GPU hidden** (`CUDA_VISIBLE_DEVICES=-1`): the passive status stays Ready. Validate returns `PARAKEET_GPU_UNAVAILABLE` ("CPU and Whisper are not substituted"). A transcription fails with `PARAKEET_GPU_UNAVAILABLE` after the probe and spawns no transcriber.
  - **Broken CUDA runtime** (one cuDNN library moved out): status is `Repair required` ("Parakeet files are missing or damaged. Run Repair to reinstall them."). Transcription fails with `PARAKEET_ARTIFACT_INVALID` while CPU stays Ready.
  - **Broken CPU runtime** (stray bytecode written into the tree): same `Repair required`. Repair through the UI returned to Ready in `12.1 s`.
  - **CUDA removed through Settings** (GPU-runtime confirm text): runtime and fp32 model deleted while CPU stays Ready (int8 model and VAD kept). A later CUDA transcription fails with `PARAKEET_SELECTION_UNAVAILABLE` and spawns no probe or transcriber.
- **Switching:**
  - Selecting CPU → CUDA → CPU → Whisper in Settings ran each meeting on the selected device.
  - Four jobs enqueued together (Whisper, Parakeet CUDA, Whisper, Parakeet CPU) ran strictly one transcriber at a time, with each model process exiting before the next started.
- **Cancel during transcription** (`455 s` clip, cancelled `3 s` after the transcriber started):
  - On both adapters the child was terminated, VRAM was released, and no candidate transcript or captions file remained.
  - On the packaged build, the meeting recorded the false `Transcription was terminated because the app is quitting.` (defect 5). Ordinary Retry after a relaunch succeeded (CUDA `11.8 s`, CPU `13.5 s`).
  - With fix 5 (dev run, same profile), the meeting records `Cancelled by user` and the queue phase is `failed/cancelled`. An ordinary Retry in the same session completed on CPU (`12.7 s`) and CUDA (`7.0 s`).
- **Legacy v2:**
  - Constructed in the disposable profile: v2 model directory `0bbb45a3…` with the exact v2 file layout and sizes (sparse placeholders, not real weights), the v2 CUDA runtime generation `1cbf7c61…`, and a v2 recording in `meetings.json`.
  - Status showed `legacyV2Installed: true` (`2,513,132,826` B). Consent said the v2 files "will be cleaned up automatically after v3 is activated". The CUDA card showed `Repair required`.
  - The v2 recording rendered in History (`8` segments). CPU v3 setup removed the v2 model directory. CUDA Repair (the upgrade path) reached Ready in `87.5 s` and pruned the v2 runtime generation.
  - Recording, transcript and `meetings.json` hashes were unchanged; only the app's empty lock files were added. v2 inference itself was not exercised.
- **Defects found and fixed** (each has a regression test confirmed to fail on the pre-fix code):
  1. `backend/transcription/parakeet_segments.py`: a whitespace-only word-boundary token was dropped and glued the next word to the previous one ("starts at10,"). It now starts a new word.
  2. `src/main/meeting-manager-client.js`: `detectedLanguage` and `languageSource` were dropped from the `--result-json` handoff, so Parakeet meetings lost auto-detection provenance.
  3. `src/main/parakeet-setup.js`: not-installed statuses had no `requiredFreeBytes`, so the consent dialog never showed the free-disk line.
  4. `src/renderer/summary-ui-helpers.js`: History showed raw codes (`Transcription failed: PARAKEET_ARTIFACT_INVALID`). It now shows Repair/driver/engine guidance. With the GPU hidden, History showed the guidance and not the code (dev run).
  5. `src/main/transcription-service.js`: a user cancel of an active Parakeet job was persisted as a quit termination and left the cancel flag set. It now matches the Whisper job.
- **Tests:** focused JS (`104`) and Python suites pass. `WAYLAND_DISPLAY= npm run test:all` passed (`exit=0`; JS `1650` tests, `0` failed; Python `1030` passed, `3` skipped).
- **Downloads in total:** CPU `676,927,333` B (three installs plus two cancelled partials), CUDA `4,633,672,303` B (two installs plus one cancelled partial), all from the app's pinned allowlisted sources. All disposable profiles and models were deleted afterwards.
- **Still open:** non-English European fixtures and auto-detection on Linux; fixes 4 and 5 in a packaged build (the next build will carry them); Windows x64 Parakeet v3 smoke.

## macOS Apple Silicon Parakeet v3 Qualification (`2026-12-09`)

- **Branch / scope:** `feat/v0.5.0-parakeet-v3` (Workstream A, Decisions A1 & A2: `parakeet-tdt-0.6b-v3` replacing v2 for new installs, `parakeet-mlx 0.8.0` on Apple Silicon Metal, plus new ONNX `int8` `670.6 MB` CPU adapter for Windows/Linux x64).
- **Environment:** macOS `25.6.0` (`darwin/arm64`, Apple M4 Pro), Python `3.13.18` (`.venv`), `/usr/local/bin/ffmpeg`.
- **Lockfile & setup (`parakeet-mlx-metal-v1`):**
  - Regenerated `build/parakeet/macos-metal.lock.json` (`lockDigest`: `ae7009b2dd19bcb3d2b5d0da87e73d563bb9f7aba26fa9229943da3c284a48c0`) pinning `parakeet-mlx==0.8.0` (`parakeet_mlx-0.8.0-py3-none-any.whl`, `42,856` B, SHA-256 `8055de83bb75097d3286ce68168356db9abe72431bd8c0b719bc5661ec5b2f0c`, full `extractedFiles` SHA-256 inventory) and `mlx-community/parakeet-tdt-0.6b-v3` (`ed2b7e8c15f9aaa0b5772e2efb986255eaef7e15`: `config.json` `244,093` B + `model.safetensors` `2,508,288,736` B).
  - Isolated `setupParakeet` verified all `53` wheels and both v3 model files, passed live Metal probe, reached `ready` (`device="metal"`, `executionPrecision="float32"`, `modelId="parakeet-tdt-0.6b-v3"`, `76.2s` end-to-end download + verify + probe), detected synthetic legacy v2 directory (`8ae155301e23d820d82aa60d24817c900e69e487`) pre-setup (`legacyV2Installed: true`), and cleaned it up automatically on v3 activation (`legacyV2Installed: false`, directory removed).
- **Offline multi-language fixtures (`HF_HUB_OFFLINE=1`, `parakeet_bootstrap.py -S -P`, `.captions.json` written with `sha256:` `sourceTranscriptHash`):**
  - **English** (`tests/fixtures/speakrs-two-speaker-16k.wav`, `14.22s`): `4,091 ms` (cold compile + inference, RTF `0.288`), `device="metal"`, `computeType="float32"`, `language="en"`, `detectedLanguage="en"`, `languageSource="parakeet-v3-auto"`, `6` segments, `6` caption cues, `Parakeet v3` Markdown header.
  - **French** (`7.07s` 16 kHz mono): `868 ms` (RTF `0.123`, `8.1×` realtime), `detectedLanguage="fr"`, `2` caption cues, accurate French transcript (`"Bonjour tout le monde, aujourd'hui nous testons la reconnaissance vocale locale..."`).
  - **Spanish** (`5.20s` 16 kHz mono): `790 ms` (RTF `0.152`, `6.6×` realtime), `detectedLanguage="es"`, `2` caption cues, accurate Spanish transcript (`"Hola a todos, hoy estamos probando la transcripción local..."`).
  - **German** (`6.32s` 16 kHz mono): `913 ms` (RTF `0.144`, `6.9×` realtime), `detectedLanguage="de"`, `2` caption cues, accurate German transcript (`"Hallo zusammen, heute testen wir die lokale Spracherkennung..."`).
- **Cancellation:**
  - In-flight transcription abort via `AbortController` terminated cleanly in `302 ms` (`AI_ADDON_SETUP_CANCELLED`) with zero partial `.md` or `.captions.json` output written.
  - In-flight `setupParakeet` abort terminated cleanly in `3 ms` (`AI_ADDON_SETUP_CANCELLED`) leaving status `not-installed`.

## macOS Apple Silicon Qualification — Packaged Build & Hardware Smokes (`2026-12-09`)

- **Base branch / starting commit:** `release/0.5.0` at `47cc0d5` (subbranch `feat/v0.5.0-macos-qualification`).
- **Environment:** macOS `26.7.3` (`25G342`, Darwin `25.6.0`, `arm64`), Apple M4 Pro (`14` logical cores, `48.00 GiB` unified RAM), Node `v26.14.0` (`npm 11.21.3`), Electron `46.0.0-beta.1`, Python `3.13.18` (`.venv` and bundled standalone Python), Swift `6.4`, Rust `1.100.1` (`aarch64-apple-darwin`).

### 1. Packaging Closure, Supply-Chain & Ad-Hoc Build Verification (`dist/`)

- `.venv/bin/python scripts/check-build-requirements-closure.py macos`: **PASS** (`exit=0`, `ok requirements-macos-build.txt`).
- `.venv/bin/pip-audit -r requirements-macos-build.txt --no-deps --disable-pip` (`pip-audit 2.10.1`): **PASS** (`exit=0`, `No known vulnerabilities found`).
- `npm run build:mac` (ad-hoc signed; `package.json` `build.mac.identity: "-"` and `build.mac.notarize: false` preserved): **PASS** (`exit=0`).
  - `dist/AvaNevis-Setup-0.4.1.dmg`: `946,805,263` bytes (`902.94 MiB` / `946.81 MB`), SHA-256 `9972a7caa01d8343600a6a47f30a1d40e01c0a6643e682e3b09173e4808e3ae5`.
  - `dist/AvaNevis-Setup-0.4.1.zip`: `919,313,319` bytes (`876.73 MiB` / `919.31 MB`), SHA-256 `b3e04b94c963362c03dddd44b9e8bb697f8a9f9199383947a21c9a96b10f8471`.
  - `dist/latest-mac.yml`: `500` bytes, SHA-256 `aa1a46aea8b5ffd3ff227c05de0167926bc1317d8b58f6fd98238a4ae742b9cf`.
  - `dist/mac-arm64/AvaNevis.app`: `915,963,825` bytes logical (`873.53 MiB` / `915.96 MB`, `9,426` regular files, `23` symlinks, `1,033` dirs; `du -sh`: `929M` on APFS, `894M` on HFS+ inside DMG).
  - Bundled binaries: `Contents/Resources/bin/speakrs-cli` (`1,391,648` B, SHA-256 `71da632680c0fe7037c14c504067f6ce6231875dd504f298ec42917eab01f3e4`), `Contents/Resources/bin/audiocapture-helper` (`195,424` B, SHA-256 `e1263640b47855a864d581df79962c3b1788cbcb51cca3014ec9fc2aa62a1067`), `Contents/Resources/ffmpeg/ffmpeg` (`34,650,512` B, SHA-256 `d5b36a35d77e228392f93f6f4945ce0dcd996eb632567d4450835bf56485676b`).
- `npm run verify:mac:packaged`: **PASS** (`exit=0`, arm64 `ffmpeg`, arm64 `speakrs-cli`, Opus encode, MLX imports, codesigned app & helpers, zero bundled `torch`).
- `npm run verify:mac:installer`: **PASS** (`exit=0`, `hdiutil verify` CRC32 valid, read-only DMG mount + full codesign/runtime verification, clean eject).
- `node scripts/verify-speakrs-packaging.js --packaged` & `--check-product-modes dist/mac-arm64/AvaNevis.app/Contents/Resources/bin/speakrs-cli`: **PASS** (`exit=0`, CPU/fast modes rejected).
- Bundled Python (`dist/mac-arm64/AvaNevis.app/Contents/Resources/python/bin/python3`, `AVANEVIS_PACKAGED=1`, `PYTHONNOUSERSITE=1`, `PYTHONDONTWRITEBYTECODE=1`):
  - CPython `3.13.18`, `mlx_whisper==0.4.3`, `sounddevice==0.5.6`, `numpy==2.5.5` imported cleanly.
  - Confirmed `pip`, `ensurepip`, and `pyannote` are absent (`importlib.util.find_spec` returned `None` for all three, and filesystem scan confirmed zero `pyannote`/`pip` packages).

### 2. Isolated Packaged Apple Silicon Hardware Smokes

All smokes ran against `dist/mac-arm64/AvaNevis.app` in disposable `/tmp/avanevis-macos-smoke-*` directories (cleaned up afterward); `~/Library/Application Support/AvaNevis` and `~/Library/Caches/avanevis` remained untouched.

- **CoreAudio tap + `"Test mic"` preflight:**
  - Packaged `check_permissions.py --skip-screen-recording-check`: **PASS** (`exit=0`, `macos_version: "26.7"`, `microphone.granted: true`, `screen_recording: { granted: null, skipped: true }`, `system_audio_recording: { granted: null, probed: false }`, `desktop_audio: { available: true, backend: "swift" }`, resolved bundled `Contents/Resources/bin/audiocapture-helper`).
  - Packaged `audiocapture-helper`: **PASS** (`exit=0`, `captureBackend: "coreaudio_tap"`, `48000 Hz`, `2 ch`, `32-bit` interleaved float32 PCM, `786,432` PCM bytes / `192` samples / `0` dropped chunks / `0` screen frames over `2,215 ms`, clean stdin-EOF shutdown).
  - Live packaged `AvaNevis.app` `"Test mic"` preflight (`#mic-preflight-btn` over CDP with disposable `--user-data-dir`): **PASS** button binding and state transitions (`"Test mic"` -> `"Stop test"`, `aria-pressed="true"`, `state="requesting"` -> `"Test mic"`, `aria-pressed="false"`, `state="idle"`). Live mic-level meter movement and browser-speech transcript verification under interactive TCC prompts remain manual acceptance items.
- **`mlx-whisper`:**
  - Packaged offline CLI (`transcription.mlx_whisper_transcriber --model small --language en --captions-output ...`, `AVANEVIS_TRANSCRIPTION_LOCAL_FILES_ONLY=1`, `HF_HUB_OFFLINE=1`) on `speakrs-two-speaker-16k.wav`: **PASS** (`exit=0`, `56.82 s` cold compile + decode, `513` B Markdown, `.captions.json` written with `4` cues).
  - Packaged baseline across `9` trials (`3` E2E + `6` fresh-process `5m`/`15m`) recorded in [V0_5_PERFORMANCE_BASELINE.md](V0_5_PERFORMANCE_BASELINE.md) (E2E `5m` TTFT `30.16 s`, `5m` `0.130` RTF / `7.72x`, `15m` `0.122` RTF / `8.22x`, `< 1 GiB` peak Python RSS).
- **Parakeet v3 MLX (`parakeet-mlx-metal-v1`, `parakeet-tdt-0.6b-v3`):**
  - Packaged `setupParakeet` verified `53` wheels + `parakeet-tdt-0.6b-v3` (`ed2b7e8c15f9aaa0b5772e2efb986255eaef7e15`) and passed live Metal probe (`status: "ready"`, `device: "metal"`).
  - Packaged offline `parakeet_bootstrap.py -S -P` `auto-detect` on `speakrs-two-speaker-16k.wav`: **PASS** (`exit=0`, `15.29 s` cold compile + inference, `device: "metal"`, `computeType: "float32"`, `language: "en"`, `detectedLanguage: "en"`, `languageSource: "parakeet-v3-auto"`, `6` segments, `.captions.json` written with `6` cues and `sha256:` `sourceTranscriptHash`).
- **Speakrs CoreML (`0.8.1`), legacy Pyannote migration & speaker-name persistence:**
  - `loadManifest` normalized synthetic `features.diarization.engine === 'pyannote'` to `{ engine: "speakrs", status: "notConfigured", modelId: "speakrs-community1-vbx", speakerCount: "auto" }`.
  - `setupDiarizationAddon` downloaded and validated all `67` pinned CoreML model files (`67f963b`) via packaged `speakrs-cli` in `40.22 s`, removed synthetic legacy `ai-addons/dependencies/diarization/` and `ai-addons/tokens/diarization-huggingface-token.bin`, and preserved historical `recordings/meetings.json` `ai.diarization` metadata.
  - Packaged `speakrs-cli` (`SPEAKRS_MODE=coreml`) on `speakrs-two-speaker-16k.wav`: `SPEAKRS_EXCLUSIVE=1` (`exit=0`, `11.34 s` cold, `device: "coreml"`, `annotationSource: "exclusive_speaker_diarization"`, `6` segments), `SPEAKRS_EXCLUSIVE=0` (`exit=0`, `1.26 s` warm, `device: "coreml"`, `annotationSource: "speaker_diarization"`, `6` segments), `SPEAKRS_NUM_SPEAKERS=2` failed closed (`exit=1`, `SPEAKRS_NUM_SPEAKERS is not supported; speakrs 0.8.1 is auto-only`).
  - Packaged `meeting_manager.py update --speaker-names-json` persisted `{ "SPEAKER_00": "Alice", "SPEAKER_01": "Bob" }` non-destructively under `ai.diarization.speakerNames` in `meetings.json` with transcript-hash validation.
- **`llama.cpp b13023` Metal Summaries & Chat (`Ternary-Bonsai-2-9B-Q2_0.gguf`):**
  - Verified SHA-256 digests against `src/ai-addon-state.js` for `llama-b13023-bin-macos-arm64.tar.gz` (`17,087,465` B, SHA-256 `aa01858e84cb7fd320f0f99283acdccc39e715d3b49c3fc3c93649bfb1ed76a4`) and `Ternary-Bonsai-2-9B-Q2_0.gguf` (`2,556,640,128` B, SHA-256 `1f884aa56aacd2bbbb2e4b7abaead2b1102b74a9c75a23fc33dab916813a384d`).
  - Live Metal (`-ngl 99`, `--reasoning off`) `llama-cli` returned `READY` (`123.1` prompt t/s, `26.4` gen t/s); loopback `llama-server` (`127.0.0.1`, `--no-webui --parallel 1`, `LLAMA_API_KEY`) passed `/health` (`200`) and `/v1/chat/completions` (`200`, `"READY"`).
- **Streaming ZIP64 Export (`storage-export-service.js`):**
  - `exportUserDataZip({ includeAudio: true })` against isolated `userData` wrote `317,168` B (`fileCount: 7`, `totalBytes: 455,797`), confirmed ZIP64 EOCD signature `0x06064b50`, and passed packaged Python `zipfile.ZipFile.testzip()` (`bad: null`) across all `8` archive entries (`manifest.json`, `settings.json`, `recordings/meetings.json`, audio/transcript/`.captions.json`, `chat/threads.json`, and `chat/readable/smoke-chat-t1.md`).

### 3. Hosted `build-release.yml` Dry-Run & macOS Developer ID Notarization (`2026-12-09`)

- **Workflow run:** [Build & Release Installer run `48387994217`](https://github.com/AmirArshad/ava-nevis/actions/runs/48387994217) (`workflow_dispatch` on `release/0.5.0` @ `84a4907`, `require_signed_release=false`, no GitHub Release published).
- **End-to-end job timings (post-Slice-3 & Phase A/B CI speed-ups):**
  - `Stage and verify release legal assets`: **PASS** (`21s`, job `148603653060`)
  - `Verify Speakrs release artifact checksums`: **PASS** (`13s`, job `148603653610`)
  - `Build Windows Installer`: **PASS** (`4m11s`, job `148603816847`, vs `5m35s` `v0.4.1` baseline)
  - `Build Linux Installer`: **PASS** (`6m36s`, job `148603842899`, vs `6m44s` `v0.4.1` baseline)
  - `Build macOS Installer`: **PASS** (`25m0s`, job `148603825556`, including full Developer ID signing, Apple `.app` notarization, and Apple DMG notarization + stapling)
- **macOS Developer ID signing, notarization, and Gatekeeper verification (`macos-26`):**
  - `Build installer (macOS)` signed all nested binaries/helpers (`ffmpeg`, `audiocapture-helper`, `speakrs-cli`), refreshed `speakrs-integrity.json`, re-sealed `AvaNevis.app`, and completed Apple notarization (`notarization successful`).
  - `Notarize and staple macOS DMG` (`scripts/notarize-macos-dmg.sh`, hardened in `84a4907` with resilient `notarytool submit` / `notarytool info` polling and `stapler` retries after earlier run `48366671358` hit a transient `NSURLErrorDomain -1009` runner poll drop) signed, notarized (`Accepted`), stapled, and validated `AvaNevis-Setup-0.4.1.dmg`.
  - `verify-speakrs-packaging.js --packaged`, `verify:mac:packaged`, and `verify:mac:installer` all passed, confirming `codesign --verify --deep --strict`, `xcrun stapler validate` (`The validate action worked!`), and `spctl --assess` (`source=Notarized Developer ID`) on both `AvaNevis.app` and `AvaNevis-Setup-0.4.1.dmg`.
  - Artifacts uploaded: `avanevis-installer-macos`, `avanevis-installer-windows`, `avanevis-installer-linux`, `release-legal`.

## Linux x86_64 Whisper Removal — `H-3` (`2026-12-10`)

- **Base:** `release/0.5.0` with the H-3 changes on `6415605`; same CachyOS x86_64 host (RTX 4070 not used: CPU only).
- **Build:**
  - `npm run build:linux:dir` (`exit=0`) re-staged Python from scratch.
  - `verify:linux:packaged -- --unpacked` passed (`exit=0`): `Bundled Parakeet base runtime verified: parakeet-onnx-linux-cpu-v1/f3132fb2… (59 files)`. No `faster_whisper`, `ctranslate2`, `mlx_whisper` or `av` is in the packaged site-packages.
  - Bytes are in [V0_5_BUNDLE_AUDIT.md](V0_5_BUNDLE_AUDIT.md) §1.2 H.
- **Packaged smoke:**
  - **Setup.** `dist/linux-unpacked/avanevis` ran with an explicit disposable `--user-data-dir` and isolated `HOME`/`XDG_*` under the session scratch directory. It was driven over a local DevTools port. `setupTranscriptionEngine({ engine: 'parakeet' })` stood in for the Settings consent. It downloaded only model and VAD (`672,947,327` B), reached Ready in `11.7 s`, and wrote no runtime to userData.
  - **Import.** The real `selectImportAudio` → `startImportAudio({ language: 'auto' })` IPC imported `tests/fixtures/speakrs-two-speaker-16k.wav`. Only the native file picker was replaced, through the main-process inspector, with the fixture path.
  - **Result.** The import converted to Opus and transcribed in `2.3 s` from start to `completed`. The stored record has `transcriptionEngine: parakeet`, `cpu`/`int8`, `parakeet-onnx-linux-cpu-v1`, `language: en`, `detectedLanguage: en` and `languageSource: parakeet-v3-auto`, with a `Parakeet v3` Markdown header. `.captions.json` is `ready` with `5` word-precision cues. The text matches the L-5 CPU run ("Zyra", "10").
  - **Cleanup.** The profile and downloaded model were deleted afterwards. `~/.config/avanevis` was not used.
- **Whisper-era record (`tests/python/test_whisper_era_records.py`):** a stored v0.4 recording with a `faster-whisper` request/result, a `faster-whisper` caption sidecar, speaker names and tags. It still lists, opens, indexes and searches, and its captions validate. `meetings.json` bytes are unchanged.
- **ONNX VAD qualification retargeted:** `scripts/qualify-onnx-vad.py` now measures the pinned Parakeet Silero VAD (`silero_vad.onnx`, SHA-256 `1a153a22…`), because faster-whisper's bundled VAD no longer ships. A local run of ORT `1.31.1` against `1.32.0` passed: probabilities and boundaries match, silence stays empty, and there are `9` speech segments. The `--check-network` strace check ran only in CI (no strace on this host). The Windows ETW wrapper was not run here.
- **Still open:** Windows NSIS and macOS builds and their verify scripts for the H-3 package set; the hosted CI run of the retargeted VAD steps.

## Linux x86_64 Parakeet GPU on CUDA 13 — `H-5` (`2026-12-10`)

- **Base:** `release/0.5.0` at `e5be523` plus the H-5 changes (uncommitted at smoke time; the commits carry the same tree). Same CachyOS x86_64 host (Hyprland/Wayland/PipeWire), RTX 4070, driver `620.85.02`, which reports CUDA UMD `13.5`. This is Linux RTX 4070 evidence only.
- **Upstream facts checked before pinning:**
  - PyPI `onnxruntime-gpu` `1.32.0` wheels (uploaded 2026-11-13, no PyPI advisories) are a CUDA 13 build. Their `build_and_package_info.py` says `cuda_version='13.0'`. The Linux `libonnxruntime_providers_cuda.so` has `NEEDED` entries for `libcublasLt.so.13`, `libcublas.so.13`, `libcurand.so.10` and `libcudart.so.13`, and dlopens cuFFT and cuDNN 9. The Windows provider imports `cublasLt64_13.dll` and `cublas64_13.dll`.
  - Its `cuda` extra requires `nvidia-cuda-nvrtc~=13.0`, `nvidia-cuda-runtime~=13.0`, `nvidia-cufft~=12.0` and `nvidia-curand~=10.0`. Its `cudnn` extra requires `nvidia-cudnn-cu13~=9.0`.
  - Pins are the CUDA 13.5.0 GA wheel set (2026-11-04) plus cuDNN `9.28.1.4` (2026-11-06): `nvidia-cublas 13.10.0.20`, `nvidia-cuda-nvrtc` / `nvidia-cuda-runtime` / `nvidia-nvjitlink 13.5.37`, `nvidia-cufft 12.5.0.14` and `nvidia-curand 10.4.5.25`. The 13.5.1 set (2026-12-07) was days old, and its `nvidia-cublas 13.10.1.6` has no Windows wheel.
  - Both locks were generated with `scripts/update-parakeet-lock-wheel.js` in its new closure mode, which downloads each pinned wheel, hashes and inventories it, and checks the full closure including extras. Linux lock digest `14752bae…` (was `aba035b1…`); Windows `df6b1976…` (was `3d25ba6c…`).
- **Build:** `npm run build:linux:dir` `exit=0`; `npm run verify:linux:packaged -- --unpacked` `exit=0` (bundled base runtime `parakeet-onnx-linux-cpu-v1/f3132fb2…`, 59 files). The packaged backend carries the new loader checks.
- **Method:** Same as L-5. `dist/linux-unpacked/avanevis` ran with an explicit disposable `--user-data-dir` on a disk-backed `/var/tmp/avanevis-h5-smoke-*` profile, isolated `HOME`/`XDG_*`, offline Hugging Face and no token. It was driven over a local DevTools port through the real preload IPC (`setupTranscriptionEngine`, `cancelTranscriptionEngineSetup`, `finalizeRecordingTranscription`, `cancelPendingTranscription`). Fixtures were `tests/fixtures/speakrs-two-speaker-16k.wav` and 8×/32×/128× loops made from it with the bundled ffmpeg. The profile was deleted afterwards. The `~/.config/avanevis` listing was identical before and after.
- **Explicit GPU setup (`parakeet-onnx-linux-cuda-v1`):**
  - Status before setup: `not-installed`, `downloadBytes 4,141,460,644` (wheels `1,589,187,401` + fp32 model + VAD), `requiredFreeBytes 7,777,196,233`.
  - A first attempt cancelled at `1,344,394,002` B returned `AI_ADDON_SETUP_CANCELLED`. Status went back to `not-installed` and the staging folder was empty.
  - The full install reached `ready` in `73.7 s` (downloading `66.2 s`, verifying, then validating). Total transferred matched the planned `4,141,460,644` B, and every file is SHA-256-checked against the lock before promotion. The installed generation is `2,621,617,015` B.
  - TCP peers sampled every 5 s during the download were Fastly (`151.101.128.223`, PyPI files) and AWS/CloudFront (`3.174.141.*`, `13.39.241.58`, `35.181.165.132`, Hugging Face). Two connections were also open when the app was idle, so they are not part of setup: a Google address (`142.250.140.113`) and a second address that was unidentified at the time. Neither was investigated in H-5; `H-16` below identifies both as Electron's spellcheck dictionary download.
- **Transcription on `cuda`/`float32`** (end-to-end from `finalizeRecordingTranscription` to queue `ready`, including probe and model load): `14.22 s` clip `2.96 s` (a later run after Repair took `6.75 s`); `113.8 s` loop `3.94 s`. Stored results had `device: cuda`, `computeType: float32`, `language: en`, `detectedLanguage: en`, `languageSource: parakeet-v3-auto`, a `.captions.json` and the `Parakeet v3` header. The text matches L-5 ("Morning, Zyra.").
- **`/proc/<pid>/maps` of the Parakeet transcriber** (PID sampled mid-job, `3,766 MiB` in `nvidia-smi`): all CUDA libraries came from the pinned generation `…/parakeet-onnx-linux-cuda-v1/14752bae…/`:
  - `nvidia/cu13/lib/libcublasLt.so.13`, `libcublas.so.13`, `libcudart.so.13`, `libcurand.so.10`
  - `nvidia/cudnn/lib/libcudnn.so.9`, `libcudnn_adv.so.9`, `libcudnn_graph.so.9`, `libcudnn_ops.so.9`
  - `onnxruntime/capi/libonnxruntime_providers_cuda.so`, `libonnxruntime_providers_shared.so`, `onnxruntime_pybind11_state…so`
  - Outside the runtime and the packaged Python there were only the driver (`/usr/lib/libcuda.so.620.85.02`, `libnvidia-gpucomp`, `libnvidia-nvvm70.so.4`, `libnvidia-ptxjitcompiler`) and libc/libstdc++/libz. There were zero `.so.12` mappings and nothing from `/opt/cuda` or the managed CUDA 12 tree. cuFFT was not mapped for this model.
- **Cancel of a running GPU job** (`455 s`, then `1,821 s` loop): the first job finished (about `6 s`) before the cancel landed. On the second, the cancel `2 s` after the transcriber mapped cuDNN terminated it (`3,780 MiB` before). VRAM returned to the `955 MiB` desktop baseline. The meeting recorded `Cancelled by user` and no candidate transcript or captions remained.
- **Fail-closed with a damaged pinned library:**
  - *Corrupted, same size* (4 bytes overwritten in `libcudart.so.13`): the passive status stays `ready` (it checks sizes only). Admission hashes the tree, and the job fails with `PARAKEET_RUNTIME_INVALID`. No app Python child was observed and nothing ran on CPU.
  - *Removed* (`libcublasLt.so.13`): status `repair-required` / `PARAKEET_ARTIFACT_INVALID`, and the job fails with `PARAKEET_ARTIFACT_INVALID` in `1.2 s`.
  - *Repair:* `ready` in `74.6 s`. It re-downloads the full pinned set (`4,141,460,644` B, model included), restores both files (`libcudart.so.13` SHA-256 `be114eaa…` again), and the next GPU job completes on `cuda`/`float32`.
- **CPU `int8` default:** set up in the same profile in `11.8 s`.
- **Upgrade from a CUDA 12 runtime:**
  - With the app quit, the CUDA 13 generation was deleted. The pre-H-5 CUDA 12 generation `aba035b1…` was then seeded from the committed `e5be523` Linux lock: its exact `3,315`-file layout (`nvidia/cublas/lib/libcublas.so.12` …) as sparse placeholders of the pinned sizes (`3,449,368,707` B apparent), plus `install.json` and a positive `device.json`. The CUDA 12 bytes were not downloaded again, so CUDA 12 inference itself was not re-run.
  - After relaunch the CUDA card is `repair-required`, `runtimeOutdated: true`, with "An earlier Parakeet runtime is installed. Use Repair in Settings to download the current pinned runtime." It is not admitted.
  - An explicit CUDA request fails with `PARAKEET_ARTIFACT_INVALID` in `0.4 s`, with no probe. New work with no selection resolves to `parakeet-onnx-linux-cpu-v1` and completed on `cpu`/`int8` in `2.4 s`.
  - Repair reached `ready` in `116.1 s` (`4,141,460,644` B planned). The CUDA 12 generation directory was removed, and only `14752bae…` (`2,621,617,015` B) remains. The next CUDA job completed on `cuda`/`float32`, and the default adapter is again the CUDA one.
- **Tests:** new and updated JS and Python tests are listed in the H-5 plan entry. `WAYLAND_DISPLAY= npm run test:all`: `exit=0` on the first run, with no flake rerun (JS `1,633` tests: `1,631` pass, `2` skipped, `0` failed; Python `968` passed, `3` skipped).
- **Downloads in total:** five GPU setups or Repairs (one cancelled at `1.34 GB`, then four complete at `4,141,460,644` B each) and one CPU setup (`672,947,327` B), all through the app's pinned allowlisted sources. Lock generation fetched each pinned wheel once per target into a scratch directory, which was deleted.
- **Still open:** Windows x64 Parakeet CUDA 13 smoke (direct download and Store system CUDA 13 + cuDNN 9); Windows `cu13` DLL preload order on real hardware; Linux non-English fixtures (unchanged from L-5).

## Linux x86_64 Summaries & Chat on CUDA 13.5 — `H-6` (`2026-12-11`)

- **Base:** `release/0.5.0` at `6c87cf2` plus the H-6 changes (same CachyOS x86_64 host, Hyprland/Wayland/PipeWire, NVIDIA GeForce RTX 4070 `12,282 MiB`, driver `620.85.02`, compute capability `8.9`, CUDA UMD `13.5`). Linux RTX 4070 evidence only; Windows direct and MSIX Store runs remain open Windows-host gates.
- **Linux CUDA 13 library decision (Rule C1 & reuse-first):** `llama.cpp b13023` CUDA 13.5 ships its own hash-pinned `cudart-llama-b13023-bin-ubuntu-cuda-13.5-x64.tar.gz` (`libcudart.so.13`, `libcublas.so.13`, `libcublasLt.so.13`; no NCCL). H-5 established that `libcudart.so.13` matches the Parakeet CUDA 13 lock byte-for-byte while `libcublas.so.13` and `libcublasLt.so.13` have different bytes from the PyPI `nvidia-cublas 13.10.0.20` wheel, and Parakeet GPU is optional (users may use Summaries & Chat with bundled Parakeet CPU `int8` alone). Summaries & Chat therefore loads CUDA solely from its own pinned `llama-cpp-b13023-linux-x64-cuda-13.5/extract/` tree (`buildSummaryRuntimeEnv` sets `LD_LIBRARY_PATH` to the runtime and driver dirs only, never the managed CUDA 12 tree, and sets `AVANEVIS_LLAMA_CUDA_LIBRARY_ROOT` and `AVANEVIS_LLAMA_CUDA_MAJOR=13`). Both `backend/summaries/llama_runtime.py` (`run_llama_process`, `llama-cli` / smoke) and `src/main/history-qa-service.js` (`verifyLinuxLlamaCudaMaps`, `llama-server`) verify `/proc/<pid>/maps` and fail closed on any library outside that root, any wrong CUDA major, or missing `libcudart.so.13` / `libcuda.so.*`.
- **Gate isolation (Speaker ID untouched):** Linux Summaries & Chat uses a dedicated `nvidia-smi` GPU/driver probe (`src/main-process/linux-summary-cuda.js`, `>= sm_75`, driver `>= 580.65.06`) exposed via `resolveSummaryCudaStatus` / `getCachedSummaryCudaStatus`. Speaker ID (Speakrs) continues to read only the managed CUDA 12 status (`resolveCudaStatusForTranscription` / `getCachedCudaStatus`), and legacy pre-H-6 CUDA 12 Summaries & Chat installs keep working under that managed CUDA 12 gate until explicit Repair moves them to CUDA 13.5 and removes the old files.
- **Unpacked build & verifier:** `npm run build:linux:dir` (`dist/linux-unpacked` `714,459,593` B, `+38,617` B vs H-5, app code/tests only; zero NVIDIA bundled) and `npm run verify:linux:packaged -- --unpacked` both exited `0`.
- **Packaged smoke (`dist/linux-unpacked/avanevis`, disposable `--user-data-dir`, `HOME` and `XDG_*` under `/tmp`; `~/.config/avanevis` untouched):**
  - **Initial gate without managed CUDA 12 tree:** `userData/ai-addons/cuda/python` absent; `getAiAddonStatus({ checkDevice: true })` reported Summaries & Chat `availability.supported: true` with primary runtime `llama-cpp-b13023-linux-x64-cuda-13.5`, while Speaker ID reported `availability.supported: false` (requires managed CUDA 12).
  - **Explicit setup (`qwen3.5-4b-q4-k-m`):** completed to `ready` (`setupComplete: true`, `runtimeOutdated: false`) in `68.3 s` (`68,332` ms), including download, SHA-256 verification, extraction, and the GPU smoke test with `/proc/<pid>/maps` enforcement. Pinned downloads: `llama-b13023-bin-ubuntu-cuda-13.5-x64.tar.gz` (`233,870,844` B) + `cudart-llama-b13023-bin-ubuntu-cuda-13.5-x64.tar.gz` (`444,080,290` B) = `677,951,134` B runtime archives plus `Qwen3.5-4B-Q4_K_M.gguf` (`2,740,937,888` B) = `3,418,889,022` B total. Installed runtime directory: `914,616,342` B across `55` files (exact match to pinned `expandedBytes`), `0` `.so.12` files.
  - **GPU summary (`tests/fixtures/summary-context-qualification-en.md`):** `generateSummary` completed on RTX 4070 in `9.96 s` (`9,961` ms, `status: completed`, `1,169`-byte Markdown summary).
  - **Grounded Chat with verified citations:** `askHistory` on the seeded recording completed in `2.18 s` (`2,178` ms, `status: answered`, `retrievalMode: direct_full`, `3` verified citations `[E1]`–`[E3]`, `llama-server` resident).
  - **`/proc/<pid>/maps` evidence (identical set on both `llama-cli` and `llama-server`):**
    - Pinned runtime (`.so.13`, under `userData/ai-addons/runtimes/llama-cpp/llama-cpp-b13023-linux-x64-cuda-13.5/extract/cudart-llama-b13023-bin-ubuntu-cuda-13.5-x64/`): `libcudart.so.13`, `libcublas.so.13`, `libcublasLt.so.13`.
    - NVIDIA driver: `/usr/lib/libcuda.so.620.85.02`, `/usr/lib/libnvidia-ptxjitcompiler.so.620.85.02`, `/usr/lib/libnvidia-gpucomp.so.620.85.02`, `/usr/lib/libnvidia-nvvm70.so.4`.
    - Zero `.so.12` libraries and zero CUDA toolkit libraries outside the pinned runtime.
  - **One model process at a time:** with `llama-server` resident after Chat, setting up bundled Parakeet CPU `int8` (`parakeet-onnx-linux-cpu-v1`, `11.9 s`) and running `retryTranscription` on `tests/fixtures/speakrs-two-speaker-16k.wav` unloaded `llama-server` (`reason: competing_compute`, PID exited at `+201` ms) before Parakeet completed transcription (`2.17 s`, `status: ready`).
  - **Fail-closed on missing pinned library:** removing `extract/cudart-llama-b13023-bin-ubuntu-cuda-13.5-x64/libcudart.so.13` caused `validateSummaryModel` to return `status: error` (`runtimeCache.valid: false`, `ENOENT`), `askHistory` to reject (`Install or repair the Summaries & Chat add-on in Settings before using Chat.`), and `generateSummary` to reject (`Summary model setup is not ready.`), with no CPU fallback.
- **Store `S1-A` enforcement (unit-tested on Linux; Windows MSIX build remains open):** `scripts/build-msix.js` (`verifyStagedLlamaCppRuntimeDir`) and `scripts/verify-msix-packaging.js` (`verifyMsixBundledRuntimesFromZip`) now require unambiguous CUDA 13 imports on `ggml-cuda.dll` and reject CUDA 12 variants (`MSIX_LLAMA_RUNTIME_INVALID`).
- **Still open:** Windows direct CUDA 13.5 `llama.cpp` setup/Repair/inference smoke; Windows Store MSIX build and `verify:msix` against a real CUDA 13.5 `llama.cpp` directory and system CUDA 13 Toolkit.

## Linux x86_64 Idle Network Audit — `H-16` (`2026-12-11`)

- **Base:** `release/0.5.0` at `2bd5442` plus the H-16 changes (uncommitted at capture time; the commit carries the same tree). Same CachyOS x86_64 host (Hyprland/Wayland/PipeWire), Electron `46.0.0-beta.2`.
- **Method:** `dist/linux-unpacked/avanevis` ran idle (window open, no input) with an explicit disposable `--user-data-dir` on a disk-backed `/var/tmp/avanevis-h16-smoke-*` profile and isolated `HOME`/`XDG_*`. Three captures ran together over the whole process tree:
  - `strace -f -e trace=socket,connect,bind,sendto,sendmmsg` (strace `7.3`, signature-checked Arch package run from a scratch directory), which records every connection attempt of every child, including short-lived ones;
  - `ss -Htunap` filtered to the app's session every `0.5 s`;
  - Chromium's own `--log-net-log`, which names the URL behind each request made by the Chromium network stack.

  The profile was deleted afterwards and the `~/.config/avanevis` listing was identical before and after.
- **Baseline before the fix** (H-6 build, `330 s` idle): three remote endpoints.
  - `142.251.30.102:443` (Google) from the Chromium network service, `0 s` after launch, open for `240 s`. NetLog: `https://redirector.gvt1.com/edgedl/chrome/dict/en-gb-10-2.bdic`.
  - A Google cache address inside the ISP's network (`:443`, TCP and QUIC; address withheld), open for `105 s`. NetLog: the redirect target `https://rr1---sn-….gvt1.com/edgedl/chrome/dict/en-gb-10-2.bdic`. The redirect URL carries the client's public IP address as a query parameter.
  - `20.26.156.210:443` (`api.github.com`) from the main process `5 s` after launch for `4 s`: the documented update check.
  - The download left `Dictionaries/en-GB-10-2.bdic` in the profile. These are the two idle connections H-5 saw (the same ISP cache, and another Google address). No other host was contacted in `330 s`, and no UDP datagram was sent to an explicit address.
- **Cause:** Electron's built-in spellchecker. It downloads the Hunspell dictionary for the system locale from Google when a session is created. A bare Electron `46.0.0-beta.2` app with one `BrowserWindow` reproduces it, so it is not AvaNevis code.
- **What does and does not stop it** (bare Electron probe, fresh profile per run, same `strace` + NetLog capture):

  | Setting | Result |
  |---|---|
  | none | dictionary downloaded from `redirector.gvt1.com` |
  | `webPreferences.spellcheck: false` | still downloaded |
  | `session.setSpellCheckerEnabled(false)` at `ready` | still downloaded |
  | spellcheck already stored as disabled in the profile from an earlier run, new locale | still downloaded (the new locale's dictionary) |
  | `spellcheck: false` and `setSpellCheckerEnabled(false)` together | still downloaded |
  | `session.setSpellCheckerLanguages([])` at `ready` | no connection |
  | the same, then a second session (`session.fromPartition('electron-updater')`, as `electron-updater` creates) | downloaded again for the new session |
  | `setSpellCheckerLanguages([])` + `setSpellCheckerEnabled(false)` in `app.on('session-created')` | no connection and no URL request for either session, `6/6` runs |
  | the same handler on a profile that an unfixed run had already used (stored prefs, cached `.bdic`), three launches, one with another locale | no connection; the old `.bdic` file stays on disk unused |
  | the same calls deferred by `50 ms` after `session-created` | request to `redirector.gvt1.com` sent: the handler must be synchronous |
  | `setSpellCheckerDictionaryDownloadURL('file:///…/')` alone | `spellcheck-dictionary-download-failure`, the load fails locally, no connection |

  The session's spellcheck service starts loading dictionaries when the session is created, and Electron re-adds the locale default whenever the stored list is empty, so the list must be cleared on every launch and for every session.
- **Chromium switches:** `--disable-background-networking`, `--disable-component-update`, `--disable-domain-reliability` and `--no-pings` do not occur in the Electron `46.0.0-beta.2` binary (string search; `--host-resolver-rules` and `--disable-breakpad` do, as controls). They are Chrome-layer switches that Electron does not compile in, so none was added. The binary does contain Chromium's domain-reliability upload URL, but that code only reports on requests to Google hosts and none remain; no capture shows a connection to it. The plan's original wording assumed they would be needed.
- **DNS over HTTPS:** the binary contains Chromium's DoH provider list. With `/etc/resolv.conf` replaced by `nameserver 1.1.1.1` inside a `bwrap` mount namespace, the fixed probe made no connection in `12 s` of idle, with or without `secureDnsMode: 'off'`, and none in a `45 s` repeat during review. No idle DoH probe exists, so the resolver configuration is unchanged.
- **Fix:** `src/main-process/network-privacy.js`. `installSessionNetworkPrivacy(app)` is registered in `src/main.js` before the single-instance lock and `app.whenReady()`. For every created session it clears the dictionary list, disables spellcheck and sets the dictionary download URL to an inert `file:` location. The main window's `webPreferences` come from `buildMainWindowWebPreferences` (`spellcheck: false`, `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`). `tests/js/network-privacy.test.js` (10 tests) pins the call order, the handler, the window preferences, that nothing else in `src/` configures the spellchecker, and the renderer CSP (`connect-src 'none'`). The wiring test requires the call to be an unconditional top-level statement in `src/main.js`. User-visible change: text fields no longer show spelling underlines on any platform. On macOS `spellcheck: false` and `setSpellCheckerEnabled(false)` switch off the system spellchecker too, although it never downloaded anything.
- **Build:** `npm run build:linux:dir` `exit=0` (`dist/linux-unpacked` `714,474,417` B after the review rebuild); `npm run verify:linux:packaged -- --unpacked` `exit=0` on the pre-review build (the review changed one source comment and was not re-verified with that script).
- **Packaged idle capture after the fix** (manual-package update mode, which is what this host resolves to). Two runs:
  - First run, `420 s`, with `HF_HUB_OFFLINE=1` in the environment and ended by a forced kill, so its NetLog was cut off before any event was written. `strace` and `ss` are complete for it: one remote connection, `20.26.156.210:443` (`api.github.com`), `6 s` after launch, closed `5 s` later.
  - Review run on the rebuilt tree, `900 s`, without `HF_HUB_OFFLINE` (so Python children were free to reach Hugging Face) and with a clean quit so the NetLog is complete. One remote connection in the whole run: `api.github.com:443` from the main process `5 s` after launch, closed about `5 s` later. The log shows `Checking for updates… ✓ App is up to date`.
  - The complete NetLog holds `12` start-up bookkeeping events and no URL request or host lookup: the Chromium network stack contacted nothing.
  - `strace` shows no other `connect()` to a non-loopback address, no `bind()` on an inet socket and no `sendto()`/`sendmmsg()` to an inet address. The `11` unconnected `AF_INET6` datagram sockets at startup are Chromium's local interface enumeration; they send nothing.
  - `Dictionaries/` is empty.
  - A second launch on the same profile (`90 s`) gave the same result: the update check only, the same `12` NetLog events, `Dictionaries/` still empty.
  - Not covered: the 6-hour periodic check (same code path as the startup check), a network change during the run, and a profile with models or add-ons installed.
- **Packaged idle capture in in-app update mode** (`150 s`, same build with `APPIMAGE` set to a placeholder path so `electron-updater` runs and creates its own `electron-updater` session):
  - Two remote hosts, both the update check: `github.com` (`4.159.108.160:443`, `5 s` after launch, open `30 s`) and `release-assets.githubusercontent.com` (`185.199.110.133:443`, kept alive until the end of the run). NetLog URLs: `releases.atom`, `releases/latest`, `releases/tag/v0.4.1`, `releases/download/v0.4.1/latest-linux.yml` and its release-asset redirect. Log: `Update for version 0.4.1 is not available`.
  - No request to `gvt1.com` or any Google host from either session, and `Dictionaries/` is empty.
  - Before each lookup Chromium checks for IPv6 by calling `connect()` on a UDP socket to `[2001:4860:4860::8888]:443`. A datagram `connect()` only asks the kernel for a route and sends no packet (here it returned `ENETUNREACH`, this network has no IPv6). It happens only as part of a lookup the update check already makes.
- **Automated:** `npm run test:all` `exit=0` (JS `1,671` passed / `2` skipped; Python `976` passed / `3` skipped), repeated with the same counts after the review changes to the module comment and the wiring test.
- **Still open:** the same capture on the Windows direct build and the MSIX (which must show no update check either). See the [macOS capture](#h-16-idle-network) for the Apple Silicon result. The `avanevis.com` privacy page is checked against this behaviour in `H-11`.

## Linux x86_64 Driver-Only Speaker ID — `H-7` (`2026-12-11`)

- **Base:** `release/0.5.0` at `b698c18` plus the H-7 changes. Same CachyOS x86_64 host (Hyprland/Wayland/PipeWire, NVIDIA GeForce RTX 4070, driver `620.85.02`, compute capability `8.9`). Linux RTX 4070 evidence only.
- **What changed:**
  - Linux Speaker ID no longer uses the managed CUDA 12 runtime. Setup, validation and queued diarization read the live H-6 `nvidia-smi` status and apply `evaluateLinuxSpeakrsGpuStatus`: `>= sm_75` and driver `>= 525.60.13`, with no CPU fallback.
  - `speakrs-cli` gets no `LD_LIBRARY_PATH` or `ORT_DYLIB_PATH`.
  - The dead Speakrs ONNX Runtime artifact list is gone.
  - Linux managed CUDA 12 install and Repair are retired. An existing tree stays read-only for legacy pre-H-6 CUDA 12 Summaries & Chat installs until a path-jailed startup cleanup can remove it. The rules are in `contracts/local-ai.md`.
- **Packaged build and verifiers** (logs kept outside the repo):

  | Command | Exit | Result |
  |---|---|---|
  | `npm run build:linux:dir` | `0` | `dist/linux-unpacked` is `714,427,895` B, `-46,522` B vs the H-16 rebuild |
  | `node scripts/verify-speakrs-packaging.js` | `0` | `Speakrs catalog pins are complete.` |
  | `node scripts/verify-speakrs-packaging.js --packaged` | `0` | `Packaged Speakrs layout OK` |
  | `node scripts/verify-speakrs-packaging.js --check-product-modes dist/linux-unpacked/resources/bin/speakrs-cli` | `0` | CPU and fast modes rejected |
  | `npm run verify:linux:packaged -- --unpacked` | `0` | passed |

  The packaged `speakrs-cli` has SHA-256 `9de7e140…80be`. `ldd` shows only `libgcc_s`, `libm` and `libc`.
- **Packaged smoke (`dist/linux-unpacked/avanevis`):**
  - **Setup.** The app ran with a disposable `--user-data-dir`, `HOME` and `XDG_*` under the session scratch directory, and was driven over a local DevTools port. Only the native file picker was replaced, through the main-process inspector. `~/.config/avanevis` was not used.
  - **Hostile library path.** The app's ambient `LD_LIBRARY_PATH` pointed at a decoy directory that held a copy of the driver's `libcuda.so.1`.
  - **Gate with no managed tree.** No `ai-addons/cuda` folder existed. `getAiAddonStatus({ checkDevice: true })` reported Speaker ID `notConfigured` with `availability.supported: true` (`cuda`).
  - **Parakeet setup.** Bundled Parakeet CPU `int8` (`parakeet-onnx-linux-cpu-v1`) reached Ready in `14.0 s`.
  - **Speakrs setup.** `setupDiarization({ engine: 'speakrs' })` reached `ready` / `setupComplete: true` in `3.1 s`, including native validation. The installed pack is `32,692,756` B in `9` files. No CUDA runtime was downloaded, and `ai-addons` holds only `models`, `staging` and `manifest.json`.
  - **Fixture run.** `tests/fixtures/speakrs-two-speaker-16k.wav` (`1eed9687…d998`) was imported with `startImportAudio({ language: 'auto' })`. Transcription and guided diarization completed in `3.2 s`.
  - **Diarization result.** `ai.diarization` was `completed` with `device: cuda`, `annotationSource: exclusive_speaker_diarization`, `6` segments and `speakerCount: 1`. This fixture gives one speaker on every backend measured so far (CUDA 12 and CoreML in `DEPENDENCY_MAINTENANCE_2026-10.md`). This run does not show a two-speaker split.
  - **`speakrs-cli` maps.** Every `speakrs-cli` child was sampled from `/proc/<pid>/maps` and `/proc/<pid>/environ` while it ran: setup validation, the first import and the second import.
    - The only NVIDIA objects mapped were `/usr/lib/libcuda.so.620.85.02`, plus `/usr/lib/libnvidia-ptxjitcompiler.so.620.85.02` during setup validation.
    - Every other object was `libc`, `librt`, `libdl`, `libpthread`, `libm`, `libgcc_s`, `ld-linux` and `/etc/ld.so.cache`.
    - There were no `.so.12` libraries, no paths under `ai-addons/cuda` and no decoy library.
    - The environment had no `LD_LIBRARY_PATH`. Its loader-relevant variables were `SPEAKRS_EXCLUSIVE=1`, `SPEAKRS_MODE=cuda`, `SPEAKRS_MODELS_DIR`, `SPEAKRS_CLI_PATH`, `SPEAKRS_CUDA_TUNE_FILE=/dev/null` and the two `ORT_*` telemetry flags.
  - **Speaker names before upgrade.** `Speaker 1` was named `Alice H7` with the real `update-meeting` IPC (transcript hash plus attempt ID), giving `speakerNamesHash` `sha256:8bc6bcba…d48c`.
  - **Seeded leftover tree.** After quit, a fake managed CUDA 12 tree was seeded: `python/` with `.so.12` files, `wheelhouse/`, `wheel-stage-h7/` and `python.tombstone-h7/`. No legacy CUDA 12 Summaries runtime was present.
  - **Cleanup at the next start.** It logged `Retired Linux CUDA cleanup: {"removed":[…/python.tombstone-h7, …/wheel-stage-h7, …/wheelhouse, …/python], "refused":[], "errors":[], "kept":[], "freedBytes":7168, "keptManagedRuntimeForLegacySummaries":false}`. `ai-addons/cuda` was gone within `0.3 s` of launch.
  - **After the upgrade start.** Speaker ID stayed `ready` / `supported: true`. The first meeting's `ai.diarization` was byte-identical to the pre-upgrade snapshot: `speakerNames: { "Speaker 1": "Alice H7" }`, the same `completedAt` and `segmentsPath`, and the same transcript.
  - **Second run.** A second import of the fixture ran Speakrs again (`3.1 s`) with the same maps and environment result. The first meeting's `ai.diarization`, `speakerNamesHash` and transcript were still identical afterwards.
  - **Cleanup.** The app quit cleanly after each phase, and no app or `speakrs-cli` process remained.
- **Not measured here:**
  - A pre-Turing GPU or a driver older than `525.60.13` (unit-tested only, in `linux-summary-cuda.test.js`, `ai-addon-state.test.js` and `speakrs-task2-hardening.test.js`).
  - The keep path, where a legacy CUDA 12 Summaries runtime is present, on hardware (unit-tested in `retired-linux-cuda-cleanup.test.js` on real temp trees; verified on the packaged binary in the `H-9` composite upgrade test below).
  - Windows and macOS Speakrs, which H-7 does not change.

## Linux x86_64 Qualification — `H-9` (`2026-12-11`)

- **Base:** `release/0.5.0` at `48ec4d4` (post-`H-1`–`H-8`, `H-12`–`H-14`, `H-16`). Same CachyOS x86_64 host (Hyprland/Wayland/PipeWire, NVIDIA GeForce RTX 4070, driver `620.85.02`, Node `v26.15.0`, Electron `46.0.0-beta.2`). Every packaged launch ran with an isolated disposable `--user-data-dir`, `HOME`, and `XDG_*` under `/tmp` or `/var/tmp` (deleted afterward); the user's real `~/.config/avanevis/` was never touched.

### 1. Full Linux Installers & Packaging Verification

| Command | Exit | Result |
|---|---|---|
| `npm run build:linux` | `0` | Produced `linux-unpacked` (`714,477,448` B), `AppImage` (`267,882,779` B), `pacman` (`247,316,445` B), `deb` (`202,973,060` B), `latest-linux.yml` (`698` B); `1,639/1,639` unchecked-hash `.pyc` (`29,040,402` B) |
| `npm run verify:linux:packaged -- --unpacked --appimage --pacman --deb` | `0` | Passed across all 4 layouts (including `runtimes/parakeet-base/parakeet-onnx-linux-cpu-v1` `59` files and retired-Whisper guards) |
| `node scripts/verify-speakrs-packaging.js --packaged` & `--check-product-modes` | `0` | Packaged Speakrs layout OK; CPU and fast modes rejected |
| `env -i PATH=/usr/bin:/bin dist/AvaNevis-Setup-0.4.1.AppImage --appimage-help` | `0` | `static-pie linked` ELF; printed help with zero FUSE2 error text |

Exact artifact byte sizes, deltas vs `L-4` (`−19.4%` to `−24.6%`) and `2026-12-07` (`−30.4%` to `−38.2%`), and SHA-256 digests are recorded in [V0_5_BUNDLE_AUDIT.md](V0_5_BUNDLE_AUDIT.md) §1.2 K.

### 2. Composite `v0.4.1 → v0.5.0` Upgrade Profile Test (Disposable Profile)

Seeded one disposable profile with all four legacy artifacts simultaneously:
1. Legacy Pyannote manifest (`engine: "pyannote"`, `modelId: "pyannote/speaker-diarization-3.1"`, `status: "ready"`) + all `5` orphaned Pyannote paths (`dependencies/diarization`, `models/diarization/{hub,xet,.locks}`, `tokens/diarization-huggingface-token.bin`).
2. Historical Whisper-era recording in `recordings/meetings.json` (`transcriptionEngine: "whisper"`, `modelSize: "small"`, `speakerNames: { "Speaker 1": "Alice Legacy", "Speaker 2": "Bob Legacy" }`) + audio WAV (SHA-256 `1eed9687...d998`) + transcript Markdown (SHA-256 `3f894730...1320`) + shared HF cache folder `models--Systran--faster-whisper-small` + orphaned `ai-addons/cuda/windows/{windows-cuda12-cp313-v2-...,active}`.
3. Legacy Parakeet v2 model directory (`models/transcription/parakeet/0bbb45a3...`) + legacy CUDA 12 Parakeet runtime generation (`runtimes/parakeet/parakeet-onnx-linux-cuda-v1/aba035b1...`).
4. Legacy CUDA 12 Summaries & Chat runtime (`runtimes/llama-cpp/llama-cpp-b13023-linux-x64-cuda-12.8`) + Linux managed CUDA 12 tree (`ai-addons/cuda/{python,wheelhouse,wheel-stage-h9,python.staging-h9,python.tombstone-h9}`).

- **Phase 1 (packaged `dist/linux-unpacked/avanevis` launch with legacy CUDA 12 Summaries runtime present):** **PASS** (clean quit `exit=0`).
  - `listMeetings()` returned the historical Whisper recording intact with `speakerNames: { "Speaker 1": "Alice Legacy", "Speaker 2": "Bob Legacy" }`; audio and transcript SHA-256 digests were byte-identical.
  - `getAiAddonStatus({ checkDevice: true })` normalized Pyannote to `engine: "speakrs"`, `status: "notConfigured"`; all `5` orphaned Pyannote paths were removed automatically.
  - `getTranscriptionEngineStatus({ engine: 'parakeet' })` reported `legacyV2Installed: true`.
  - Shared HF Whisper cache (`models--Systran--faster-whisper-small`) remained untouched; orphaned `ai-addons/cuda/windows` entries were removed (`Retired Whisper cleanup`, `0` errors).
  - `Retired Linux CUDA cleanup` removed `wheelhouse`, `wheel-stage-h9`, `python.staging-h9`, and `python.tombstone-h9`, while **preserving** `ai-addons/cuda/python/` (`keptManagedRuntimeForLegacySummaries: true`).
- **Phase 2 (after removing `llama-cpp-b13023-linux-x64-cuda-12.8` to simulate Repair, then relaunching):** **PASS** (clean quit `exit=0`).
  - `Retired Linux CUDA cleanup` removed `ai-addons/cuda/python/` (`keptManagedRuntimeForLegacySummaries: false`) and the empty `ai-addons/cuda/` jail.
  - Historical recording metadata, speaker names, audio SHA-256, and transcript SHA-256 remained byte-identical.

### 3. Packaged Parakeet v3 CPU `int8` Smoke & Pipeline Check

- **Setup:** In a clean disk-backed disposable profile, `setupTranscriptionEngine({ engine: 'parakeet', adapterId: 'parakeet-onnx-linux-cpu-v1', consentAccepted: true })` downloaded model + VAD weights only (reusing bundled `runtimes/parakeet-base`) and reached `status: "ready"`, `device: "cpu"` in `11.73 s`.
- **`14.22 s` English fixture (`tests/fixtures/speakrs-two-speaker-16k.wav`):** completed in `2.52 s` E2E (`RTF 0.177`, `engine: "parakeet"`, `device: "cpu"`, `computeType: "int8"`, `language: "en"`, `detectedLanguage: "en"`, `languageSource: "parakeet-v3-auto"`, `5` caption cues, audio SHA-256 unchanged). WER against the `47`-word reference in `generate_speakrs_fixture.ps1`: **`4.26%`** (`2/47` edits: `"Zyra"` / `"Zira"`, `"10"` / `"ten"`), with `0` glued word-boundary tokens (`"starts at 10,"` spaced cleanly).
- **`300 s` (`5m`) looped fixture:** completed in `14.42 s` E2E (`RTF 0.0481`, `20.81x` real-time, `109` caption cues, `detectedLanguage: "en"`, `0` glued word-boundary tokens across chunk joins). Clean quit `exit=0`.
- **Coverage disclosure:** `tests/` contains only the synthetic English fixture `speakrs-two-speaker-16k.wav`; no local real human-speech meeting clip with reference transcript and no non-English European audio fixtures exist on disk. Real human-speech WER and Linux non-English auto-detection remain open.

### 4. Performance Baseline Rerun

- **Cold start (`--suite cold-start`, `3` trials on `dist/linux-unpacked`):** `renderer_interactive_ms` median **`356.6 ms`** `[352.0–361.7]`, `app_init_complete_ms` **`357.5 ms`**, `first_contentful_paint_ms` **`510.9 ms`**, idle tree `VmRSS` **`948.3 MiB`** (`7` procs). Full table in [V0_5_PERFORMANCE_BASELINE.md](V0_5_PERFORMANCE_BASELINE.md) §12.

## Pre-H-9 Gate A — Final Electron Pin (`2026-12-11`)

- **Release pin:** `npm view electron dist-tags` reported `latest: 45.7.0` and `beta-46-x-y: 46.0.0-beta.3`. The registry version list confirmed `46.0.0-beta.3` was the newest Electron 46 beta and `46.0.0` stable was unpublished. Locked `46.0.0-beta.3` exactly for v0.5.0. The lockfile changed only the root Electron pin and its package entry (version, tarball, integrity). `electron-builder` remains resolved to `26.18.0`.
- **macOS arm64 Keychain `safeStorage`: PASS.** On macOS `26.7.3`, the pinned dev runtime ran a scratch copy of `tests/fixtures/electron/token-migration-smoke.js` with a disposable `--user-data-dir` and a unique Keychain service name. Async encryption was available and allowed by the app policy. The `async-roundtrip` probe encrypted and decrypted a synthetic value with prefix `v10`. The `async-write` and `restart` probes confirmed the ciphertext could be decrypted after restarting with `shouldReEncrypt: false`. The test verified the Keychain item by its service name and removed it along with the scratch profile. The real app profile was untouched.
- **Automated validation:** `npm ci`, `npm audit --omit=dev` (0 vulnerabilities), `npm run test:all` (1,665 JS tests passed, 7 skipped; 974 Python tests passed, 5 skipped), and `python3 scripts/agents/validate_setup.py` exited 0. The suite used a canonical `TMPDIR` on macOS to avoid a path comparison between the symlinked and resolved temp directories.
- **CachyOS re-check — CLOSED (`2026-12-13`, `c30c93f`):** Confirmed Linux `safeStorage` returns `gnome_libsecret` with protected `v11` prefix across `async-roundtrip`, `async-write`, and `restart` (`shouldReEncrypt: false`), rejects `basic_text` (`v10`) and unreachable-D-Bus `v10`, and passed the packaged AppImage `AVANEVIS_SAFESTORAGE_SMOKE=1` hook plus `H-16` idle captures (`330.7 s` unpacked + `121.4 s` AppImage) on `46.0.0-beta.3`. See [Linux x86_64 Final Qualification — H-9 (`2026-12-13`)](#linux-x86_64-final-qualification--h-9-2026-12-13).

## macOS Apple Silicon Local Qualification — H-9 (2026-12-11)

Built on `release/0.5.0` at `9070fdc` with AvaNevis `0.4.1` (pre-version bump), Electron `46.0.0-beta.3`, and bundled CPython `3.13.18`. Host was macOS `26.7.3` (`25G342`), Apple M4 Pro (`14` logical cores, `48` GiB unified RAM).

| Local gate | Exit | Evidence |
|---|---:|---|
| `python3 scripts/check-build-requirements-closure.py macos` | `0` | `ok requirements-macos-build.txt` |
| `.venv/bin/pip-audit` | `0` | No known vulnerabilities found in the installed environment |
| `.venv/bin/pip-audit -r requirements-macos-build.txt --no-deps --disable-pip` | `0` | No known vulnerabilities found in the pinned macOS requirements |
| `cargo audit --deny warnings`, `native/speakrs-cli/Cargo.lock` | `0` | `127` crate dependencies scanned |
| `cargo audit --deny warnings`, `native/speakrs-cpu-smoke/Cargo.lock` | `0` | `73` crate dependencies scanned |
| `npm audit --omit=dev` | `0` | `0` vulnerabilities |
| `npm run build:mac` | `0` | Ad-hoc app signature confirmed. Build used `identity: "-"` and `notarize: false`. |
| `npm run verify:mac:packaged` | `0` | Arm64 Speakrs and FFmpeg checks, audio helper launch, Opus encode, packaged Python imports, retired Whisper dependency rejection, and deep strict signature verification |
| `npm run verify:mac:installer` | `0` | Valid DMG checksum and updater metadata. The app passed the same checks from the read-only mount, which detached successfully. |
| `node scripts/verify-speakrs-packaging.js --packaged` | `0` | Packaged Speakrs layout and integrity passed |

Both app verification runs exercised the H-8 verifier against the actual `runtimes/parakeet-base` payload. It checked `6,717` files for `parakeet-mlx-metal-v1`, with `6,493` full-file hashes and `224` files under the signed Mach-O exception. The separate deep strict app signature check also passed. The lock digest was `ae7009b2dd19bcb3d2b5d0da87e73d563bb9f7aba26fa9229943da3c284a48c0`.

The app measured `958,072,530` logical regular-file bytes and the DMG measured `993,323,535` bytes. The unpacked app and read-only payload each had `1,201` stale timestamp caches out of `1,225`. The packaged interpreter's verbose import probe exited `0` for both. See the [bundle sizes and bytecode probe](V0_5_BUNDLE_AUDIT.md#h-9-macos-bundle-after-h-3-and-h-14-2026-12-11).

The benchmark's macOS process parser fix passed the focused tests (`16` passed). The first `npm run test:all` exited `1` on a Linux CUDA 13 fixture that compared the symlinked macOS temporary path with its physical spelling. With `TMPDIR` resolved through `pwd -P`, the suite exited `0` (JS `1,670` passed and `7` skipped, Python `974` passed and `5` skipped, syntax checks passed).

The corrected packaged benchmark with `--suite all --modes mps` exited `0` with three clean-profile cold starts and three 5-minute Parakeet v3 `mps`/`float32` trials. Median renderer interactivity was `600.7 ms`. The median time to visible transcript was `8,517.9 ms`, with `136` rendered segments in every trial. See the [macOS H-9 performance baseline](V0_5_PERFORMANCE_BASELINE.md#13-macos-parakeet-v3-baseline--h-9-2026-12-11) for the exact trials and method.

### Packaged workflow and composite upgrade smoke

Ran the existing Slice 3 `dist/mac-arm64/AvaNevis.app` with disposable `--user-data-dir`, home and temp directories on the same host. The bundle carries the `0.4.1` version string and contains the pre-bump `release/0.5.0` payload. The upgrade check started from representative seeded legacy data. The real AvaNevis profile was untouched.

- **Composite upgrade.** Two clean packaged launches loaded two legacy Whisper-era recordings. Startup removed the app-owned MLX Whisper cache and all five seeded Pyannote paths (dependency cache, model `hub`, `xet` and `.locks`, and a dummy token file). After loading the legacy Pyannote manifest, `getAiAddonStatus()` reported Speakrs `notConfigured`. Cleanup refused an MLX cache symlink to a sentinel outside the cleanup jail and preserved a shared Hugging Face Whisper cache. Both WAVs, both transcript files, `meetings.json` and both cache sentinels retained their SHA-256 digests. History returned both recordings with the legacy Whisper request/result metadata, historical Pyannote metadata and both names on both launches.
- **Combined recording.** The packaged recorder opened a microphone stream and a CoreAudio process tap in `mic-and-desktop` mode. The tap delivered 1,194 buffers at 48 kHz and the app saved 12.68 seconds of audio. Parakeet transcribed the audible JFK excerpt played through system output. The microphone spool committed 581,632 frames. Microphone-only speech intelligibility and browser playback were outside this run. No permission prompt or manual audio input was needed for the successful run.
- **Import and Parakeet v3.** The packaged preload and main-process importer decoded WAV, saved Opus and queued transcription. MLX Metal (`parakeet-mlx-metal-v1`, persisted as `mps`/`float32`) produced timestamped transcripts and detected French for a synthetic Paris meeting clip and English for the [human-speech JFK fixture](https://github.com/openai/whisper/blob/main/tests/jfk.flac). The French transcript contained the expected meeting day, city and budget topic. The English transcript matched three reference phrases.
- **Speakrs and speaker names.** The bundled Speakrs CLI produced a CoreML sidecar with two speaker labels across four turns in a 36-second synthetic fixture. Both names were saved through the guarded meeting update and read back after a clean restart. The shorter repository fixture produced one label. The longer fixture transcript repeated a short phrase at a speaker transition.
- **Summaries & Chat.** The app selected the `llama-cpp-b13023-darwin-arm64-metal` runtime for Bonsai 2 9B, and the installed server reported build 13023. The app completed an English summary and answered a scoped Chat question. The summary was bound to the current transcript hash and all 13 timestamp references fell within transcript spans. Its rendering of an unspecified “10” as “10 AM” was a model inference. The Chat answer cited two retrieved transcript passages for the design-review time and the named speaker's Tuesday test-schedule commitment. Both citations matched the recording ID, source hash, timestamp interval and supporting excerpt.
- **Portable ZIP64 export.** The packaged exporter wrote a ZIP64 end record and locator. An independent ZIP reader checked archive CRC, relative paths, declared sizes and SHA-256 for all 39 `manifest.json` entries in the final native export, including recordings, captions, summary and Chat artifacts.
- **Native file panels.** The first harness supplied WAV and ZIP paths at the Electron dialog boundary while troubleshooting native panel timing. With a longer wait for the panels to appear, macOS UI automation selected the JFK WAV in the native Open panel, and the app imported and transcribed it. Automation then saved the archive through the native Save panel. The smoke required no manual input.

### H-12 Sponsors footer

Launched the direct app from the read-only DMG and matched its `app.asar` to the unpacked build. The renderer reported direct distribution and showed one visible, in-viewport **Support AvaNevis** link with the exact destination `https://github.com/sponsors/AmirArshad`. A click reached the OS handoff recorder once with that URL. Other Sponsors accounts and a query-bearing variant were blocked before dispatch. The harness intercepted the OS browser handoff. The 25-second no-click DMG NetLog showed zero Chromium URL requests, including to Sponsors.

### H-16 Idle Network

The unpacked direct app idled for 445 seconds and 431 seconds in two clean profiles. Chromium NetLog contained zero URL request events and zero `redirector.gvt1.com`, Hunspell or `.bdic` events in both runs. The app and its immediate children were sampled with `lsof` 411 and 430 times, respectively. The only remote peer observed in those samples appeared on TCP 443 during the startup update check. The second run captured Node network and TLS diagnostics, matching that peer to the TLS server name `api.github.com`. It returned an up-to-date result in manual-package mode. The documented manual-package updater uses Node HTTPS, so its request appears in socket and TLS evidence alongside the Chromium NetLog. Raw captures remain in ignored local logs. The existing Slice 3 test and installer evidence above applies to the unchanged app payload.

## H-9 macOS signing and Gatekeeper (2026-12-11)

Dispatched `build-release.yml` on `release/0.5.0` at `42ac71c` with `require_signed_release=false`. The input applies to both Windows and macOS. The configured macOS credentials selected Developer ID signing and Apple notarization. The dry-run built AvaNevis `0.4.1` ahead of the version bump and skipped the publish job. [GitHub Actions run](https://github.com/AmirArshad/ava-nevis/actions/runs/48817820269)

| Hosted check | Result | Duration |
|---|---|---:|
| Full workflow | Passed, 15:48:52–16:16:54 UTC | 28m 02s |
| macOS installer job | Passed | 27m 19s |
| Build installer, Developer ID signing, and app notarization | Passed, including app notarization success | 17m 26s |
| DMG notarization and stapling | Apple accepted the signed DMG and the stapled ticket validated | 7m 32s |
| `verify:mac:packaged` | Passed, including bundled Parakeet verification, deep strict signing, the app ticket, and Gatekeeper | 11s |
| `verify:mac:installer` | Passed, including updater metadata, the DMG ticket, and the app on the read-only mount | 33s |
| Upload macOS artifact | Passed | 43s |

Both hosted verifiers reported `source=Notarized Developer ID` for the objects they assessed. The bundled Parakeet check passed on the unpacked app and again on the read-only DMG payload. [Hosted macOS job](https://github.com/AmirArshad/ava-nevis/actions/runs/48817820269/job/150098635338)

### Local verification of the hosted DMG

The downloaded `AvaNevis-Setup-0.4.1.dmg` was `1,014,064,054` bytes with SHA-256 `6b2b7d5f12c5ea6bf0e1b0e422e87d7d6a4a32889e38cb3987045526219b4c8e`. On macOS `26.7.3` arm64, disk image verification and the DMG and ZIP size and SHA-512 checks against `latest-mac.yml` passed.

| Local gate | Result |
|---|---|
| Code signature | `codesign --verify --deep --strict` passed for the app on the read-only mount. Strict signature verification also passed for the DMG. |
| Bundled Parakeet signing | The locked `@electron/osx-sign` `walkAsync` over `Contents` included all 224 Mach-O files in `runtimes/parakeet-base` (216 `.so`, 8 `.dylib`) and `mlx.metallib`. Each passed individual strict verification and carried a timestamped Developer ID signature from the same authority as the app and DMG. |
| Apple tickets and Gatekeeper | `xcrun stapler validate` passed on the app and DMG. `spctl --assess --type execute -vv` for the app and the primary-signature `open` assessment for the DMG both returned `source=Notarized Developer ID`. |
| First launch | Applied quarantine to a fresh copy from the DMG and opened it through Launch Services with a disposable profile, home, and temp directory. The standard first-launch dialog confirmed Apple's malware check. Selecting **Open** launched the app under App Translocation with Gatekeeper enabled, without **Open Anyway**. |
| Squirrel.Mac readiness | `isMacAppDeveloperIdSigned` returned `true` against the mounted payload. The running app reported `mode: in-app`, `allowsSelfUpdate: true`, and `manualPackageKind: null`. Its live update check returned `up-to-date` on `0.4.1`. |

The update smoke covered readiness and a live check on the pre-bump build. Downloading and applying a newer release remain part of the final `v0.5.0` update smoke.

### Post-H-15 / `781e9ac` / `838b892` macOS local verification (`2026-12-12`)

Verified `release/0.5.0` at `838b892` (including `781e9ac` UI polish and `838b892` `-s -P -B` macOS Python import check) on macOS `26.7.3` (`arm64`, Apple M4 Pro), Electron `46.0.0-beta.3`, and bundled CPython `3.13.18`.

| Local gate | Exit | Evidence |
|---|---:|---|
| `npm run test:all` | `0` | `97` JS syntax files; `1,708` passed / `7` skipped JS tests; `974` passed / `5` skipped Python tests; Python syntax clean (first parallel run hit a 30 ms timing race in `tests/js/history-qa-service.test.js:820`, clean on rerun) |
| `npm run build:mac:dir` | `0` | Ad-hoc signed (`identity: "-"`, `notarize: false`); `1,684/1,684` unchecked-hash `.pyc` files reconciled (`36,410,556` bytecode bytes) |
| `npm run verify:mac:packaged` | `0` | Bundled `parakeet-mlx-metal-v1` (`6,717` files: `6,493` full-hashed, `224` signed Mach-O); `1,684` unchecked-hash `.pyc` files source-hash verified (`0` backend bytecode); deep strict `codesign --verify` passed |
| `assertMacOSPythonRuntimeImports` (`838b892`) & `-v` probe | `0` | Direct `-s -P -B` import check passed on packaged `python3`; `-s -P -B -v` loaded `164` `.pyc` modules with `0` stale bytecode warnings |

Launched `dist/mac-arm64/AvaNevis.app` over CDP with disposable `--user-data-dir`, `HOME`, `TMPDIR`, and `XDG_*` (`~/Library/Application Support/AvaNevis` untouched) and exited cleanly (`exit=0`) via `Browser.close`:

- **`781e9ac` UI polish:** Record, Settings, GPU Acceleration, AI Add-ons, and About rendered cleanly with `0` console errors, `0` warnings, and `0` page exceptions. Verified `#mic-preflight-status` directly beneath Microphone, 1-model Transcription copy (`Model` / `Runs on` / `Storage used`, updated default-language hint, no Whisper references), updated Speakrs and Summaries & Chat copy with `.diarization-engine-static` removed, `Desktop` visualizer label, and separated About credits.
- **H-16 spellcheck disable:** Typed misspelled text (`"teh mispelled wrd qxzjkv zzzqqq "`) via CDP keyboard events into History search (`#meeting-search`) and Chat input (`#chat-input`); close-up screenshots confirmed zero red spelling underlines.
- **Live waveform & Chromium browser-speech desktop capture:** Started a `desktop-only` recording (`System Audio (ScreenCaptureKit)` via `coreaudio_tap`) while a separate Chromium `<audio>` renderer played `tests/fixtures/speakrs-two-speaker-16k.wav`. The new scrolling rounded-bar `#desktop-waveform` animated across frames (`tallColumns: 110 -> 200 -> 246`, `#mic-visualizer-track` hidden), captured `680` buffers (`2,785,280` B, `peak=0.417907`, `0` screen frames), and saved a `7.26 s` Opus recording (`59,162` B, `mean_volume: -25.2 dB`, `max_volume: -7.7 dB`). Parakeet transcription of that capture was not run in the offline disposable profile.
- **Mic-level meter (`#mic-preflight-btn`):** Verified clean state transitions (`"Test mic"` -> `"Stop test"`, `aria-pressed="true"`, `state="requesting"` -> `"Test mic"`, `aria-pressed="false"`, `state="idle"`). Live mic-level meter movement stayed blocked waiting for interactive macOS TCC microphone approval in this non-interactive session (`getUserMedia` and `sounddevice.InputStream` both waited on TCC).

### `H-17` Live Recording Source Mute macOS verification (`2026-12-12`)

Verified Slice `H-17` on `release/0.5.0` (on top of `25f054d`, working tree) on macOS `26.7.3` (`arm64`, Apple M4 Pro), Electron `46.0.0-beta.3`, and bundled CPython `3.13.18` with zero changes to `swift/AudioCaptureHelper/`, `native/speakrs-cli/`, dependency lockfiles, or `main-process-helpers` / `ai-addon-setup` export key sets.

| Local gate | Exit | Evidence |
|---|---:|---|
| `npm run test:all` | `0` | `97` JS syntax files; `1,720` passed / `7` skipped JS tests (`1,727` total); `983` passed / `5` skipped Python tests; Python syntax clean |
| `python3 scripts/agents/validate_setup.py` | `0` | `18` canonical skills, links, index, YAML, commands, and adapters validated |
| `npm run build:mac:dir` | `0` | Ad-hoc signed (`identity: "-"`, `notarize: false`); `1,684/1,684` unchecked-hash `.pyc` files reconciled (`36,410,556` B) |
| `npm run verify:mac:packaged` | `0` | Bundled `parakeet-mlx-metal-v1` (`6,717` files: `6,493` full-hashed, `224` signed Mach-O); `1,684` `.pyc` verified; deep strict `codesign --verify` passed |

Launched `dist/mac-arm64/AvaNevis.app` over CDP with isolated disposable `--user-data-dir`, `HOME`, `TMPDIR`, and `XDG_*` under `/tmp` (`~/Library/Application Support/AvaNevis` verified byte-for-byte untouched), played a continuous 440 Hz stereo tone via `afplay`, and exited cleanly (`exit=0`, `0` console errors, `0` page exceptions) via `Browser.close`:

- **`desktop-only` live mute, mid-recording reload hydration & `.opus` RMS verification:** Started `desktop-only` (`type=swift`, `backend=coreaudio_tap`, `chunks=1015`, `samples=519680`, `helperBytes=4157440`, `helperScreenFrames=0`). Verified `#mic-visualizer-track` hidden, `#desktop-mute-btn` toggled `aria-pressed="false" -> "true" -> "false"` with `.is-muted` and paired `.icon-unmuted`/`.icon-muted` SVGs, `#desktop-waveform` flattened to quiet centerline while muted (`desktopSamples: 38 -> 0 -> 35`), status pill transitioned `"Recording desktop audio only…" -> "Recording muted (silence)…"` (`#status-indicator.muted`), and top-bar `#recording-presence` transitioned `"Recording" -> "Recording · Muted"` (`.is-all-muted`). Reloading the renderer (`Page.reload`) mid-recording while muted restored `recordingState="recording"`, `captureMode="desktop-only"`, `#desktop-mute-btn` `aria-pressed="true"`, `vis.desktopMuted=true`, and the all-muted status/presence pills cleanly. Decoded saved `.opus` (`146,663` B, `10.83 s`) in 0.5 s windows: `0.0–5.5 s` steady `-21.1 dBFS` tone, `5.5–6.0 s` fade-out edge (`-106.7 dBFS`), `6.0–8.0 s` exact digital zero (`rms=0, peak=0, -180 dBFS`), `8.0–10.5 s` steady `-21.1 dBFS` tone with intact timeline sync.
- **`mic-and-desktop` independent Mic + Desktop mute & `.opus` RMS verification:** Started dual-source capture (`MacBook Pro Microphone` + `System Audio (ScreenCaptureKit)`, `backend=coreaudio_tap`, `chunks=968`, `samples=495616`, `helperBytes=3964928`, `helperScreenFrames=0`). Clicking `#mic-mute-btn` muted Mic only (`vis.micMuted=true`, `vis.desktopMuted=false`, `#status-text="Recording desktop audio (mic muted)…"`, `#recording-presence="Recording · Mic muted"`, desktop track remained live). Clicking `#desktop-mute-btn` muted both (`#status-text="Recording muted (silence)…"`, `#status-indicator.muted`, `#recording-presence="Recording · Muted"` + `.is-all-muted`). Unmuting both restored `"Recording mic + desktop audio…"` and live scrolling bars (`micSamples=26`, `desktopSamples=26`). Decoded saved `.opus` (`142,963` B, `10.23 s`): `0.0–5.5 s` steady `-21.1 dBFS`, `6.0–8.0 s` exact digital zero (`rms=0, peak=0, -180 dBFS`), `8.0–10.0 s` steady `-21.1 dBFS`.
- **Caveats:** Spoken-voice Parakeet v3 transcript exclusion during a muted mic span was not run in this offline (`HF_HUB_OFFLINE=1`) automated smoke (no physical voice input or model download in the disposable profile); spoken-mic transcript verification remains covered by the manual checklist row in `tests/manual/recording-smoke-checklist.md`. Linux PipeWire and Windows WASAPI live mute hardware smokes fold into remaining `H-9`.

### `H-18` High-Capability Qwen4 (`Qwen4-35B-A3B`) macOS verification (`2026-12-12`)

Verified Slice `H-18` on `release/0.5.0` (working tree) on macOS `26.7.3` (`arm64`, Apple M4 Pro, `48 GiB` unified RAM), Electron `46.0.0-beta.3`, bundled CPython `3.13.18`, and the existing pinned `llama.cpp b13023` Metal runtime (zero runtime pin changes, zero added bundle bytes, and unchanged `src/main-process-helpers.js` / `src/ai-addon-setup.js` export key sets).

- **Live Hugging Face pin selected:** `qwen4-35b-a3b` (`Qwen 4 35B-A3B`, `tier: 'high-capability'`, Apache-2.0, `qwen4exp` 35B MoE 3B active + 20B PLE n-gram table; checked `Qwen/`, `ggml-org/Qwen4-35B-A3B-GGUF`, and `unsloth/Qwen4-35B-A3B-GGUF` — no smaller Apache-2.0 Qwen4 size published).
  - Source: `unsloth/Qwen4-35B-A3B-GGUF` at immutable revision `3260a77d6f04ad2a5b227b1915b6a1d148140fad`, 2-shard `UD-IQ2_XXS` totaling **`23,396,782,368` B (`23.40 GB` / `21.79 GiB`)**:
    - Shard 1 (resident 35B MoE weights): `UD-IQ2_XXS/Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf` — `11,876,524,128` B (`11.88 GB`), SHA-256 `a3279790ac5ed52479275f9d7877f473f98261620541184d51a46d4414e2cc3b`.
    - Shard 2 (lazy-loaded 20B PLE n-gram table): `UD-IQ2_XXS/Qwen4-35B-A3B-UD-IQ2_XXS-00002-of-00002.gguf` — `11,520,258,240` B (`11.52 GB`), SHA-256 `419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4`.
- **`b13023` Metal 32k pre-flight & flag findings:**
  - Verified Qwen4's Jinja chat template rejects `--reasoning-effort none` (`Supported efforts are xhigh, high, low and off`); passing `--reasoning off --reasoning-budget 0 --lazy-mode auto` (omitting `--reasoning-effort`) cleanly sets `Reasoning effort is set to off.` with `<think></think>`, enables lazy disk read of `per_layer_token_embd.weight (10986 MiB)`, and offloads `42/42` layers to Metal (`11,650 MiB` MTL0 allocation).
  - Direct `b13023` Metal 32k measurements on Apple M4 Pro: `llama-cli` structured JSON summary **`509.4` prompt t/s**, **`53.9` gen t/s**, peak RSS **`13,279,641,600` B (`12.37 GiB`)**; `llama-server` grounded cited JSON Q&A **`348.4` prompt t/s**, **`54.0` gen t/s**, RSS **`13,399,490,560` B (`12.48 GiB`)** (French language check returned `{"language":"fr","certain":true,"share":1.0}`).
- **Hardware fit gating (`summary-device-fit.js`):**
  - `memoryGuidance: { gpu: 24, unified: 32, minRuntimeBytes: 13399490560, residentWeightBytes: 11876524128 }`.
  - **12 GB discrete GPU (e.g., RTX 4070 `12,282 MiB`):** hard-blocked before download as `needs_more_memory` (`blocked: true`, `minimumRuntimeBytes = 12.83 GiB`).
  - **16 GiB discrete GPU / 24 GiB Apple Silicon:** admitted as `tight` (`blocked: false`, advisory warning).
  - **24+ GiB CUDA GPU / 32–48+ GiB Apple Silicon:** admitted cleanly as `likely_fits` (`blocked: false`); **16 GiB Apple Silicon** hard-blocked as `needs_more_memory` (`blocked: true`).

| Local gate | Exit | Evidence |
|---|---:|---|
| `npm run test:all` | `0` | `97` JS syntax files; `1,725` passed / `7` skipped JS tests (`1,732` total); `988` passed / `5` skipped Python tests; Python syntax clean |
| `python3 scripts/agents/validate_setup.py` | `0` | `18` canonical skills, links, index, YAML, commands, and adapters validated |
| `npm run build:mac:dir` | `0` | Ad-hoc signed (`identity: "-"`, `notarize: false`); `982M` unpacked app |
| `npm run verify:mac:packaged` | `0` | Bundled `parakeet-mlx-metal-v1` (`6,717` files: `6,493` full-hashed, `224` signed Mach-O); `1,684` `.pyc` verified; deep strict `codesign --verify` passed |

Launched `dist/mac-arm64/AvaNevis.app` over CDP with isolated disposable `--user-data-dir`, `HOME`, `TMPDIR`, and `XDG_*` under `/tmp` (`~/Library/Application Support/AvaNevis` verified byte-for-byte untouched) and exited cleanly (`exit=0`) via `Browser.close`:

- **In-app explicit multi-shard setup & shared `b13023` reuse:** Installed `gemma-4-e4b` (`94.6 s`, installing shared `llama-cpp-b13023-darwin-arm64-metal`), then ran explicit `setupSummaryModel({ modelId: 'qwen4-35b-a3b' })` (`415.5 s`). Downloaded both HF subfolder shards (`11,876,524,128` B + `11,520,258,240` B = `23,396,782,368` B) via bundled `hf_model_downloader.py` with `1,128` aggregated progress events, full SHA-256 verification on both shards, zero runtime re-download (shared `b13023` `llama-cli` inode unchanged), and passing `b13023` Metal 32k validation smoke reaching `status: "ready"`.
- **Local Summary generation:** `generateSummary` with `qwen4-35b-a3b` completed in `37.7 s` (`status: "completed"`, `language: "en"`, verified `sourceTranscriptHash`, accurate topics, decisions, action items, owners, due dates, and timestamps committed to `.summary.md` and `.summary.json`).
- **Grounded Chat with verified citations & single-slot model switch:** Grounded Chat turn 1 on `qwen4-35b-a3b` (`direct_full`) answered with `2` verified citations (`[E1]`, `[E2]`) on `llama-server` PID `23656` (`--lazy-mode auto`, live RSS `12.47 GiB`). Switching to `gemma-4-e4b` cleanly unloaded PID `23656` before starting single `llama-server` PID `23695` (`5.17 GiB` RSS, `1` verified citation). Switching back to `qwen4-35b-a3b` cleanly unloaded PID `23695` before starting single `llama-server` PID `23700` (`12.53 GiB` RSS, `2` verified citations).
- **Clean removal & user-data preservation:** `removeSummaryModel({ modelId: 'qwen4-35b-a3b', replacementModelId: 'gemma-4-e4b' })` released the resident `llama-server` (`0` servers running), removed `models/summary/qwen4-35b-a3b/` and both shard files (`23.40 GB` reclaimed), preserved the shared `b13023` runtime for `gemma-4-e4b`, switched default to `gemma-4-e4b`, and left the saved transcript, Qwen4 `.summary.md`/`.summary.json`, `meetings.json` `ai.summary` metadata, and all `6` Chat messages intact. All `/tmp` scratch downloads were removed afterward.

### Local-model runtime evaluation & tuning macOS verification (`2026-12-12`)

Evaluated all three local-model stacks on `release/0.5.0` (on top of `0e725f4`) against live upstream releases (`llama.cpp b13171`, `parakeet-mlx 0.8.1`, `mlx 0.32.5`, `onnx-asr 0.13.0`, `onnxruntime 1.32.0`, `speakrs 0.8.1`) on macOS `26.7.3` (`arm64`, Apple M4 Pro), Electron `46.0.0-beta.3`, and bundled CPython `3.13.18` with unchanged `src/main-process-helpers.js` / `src/ai-addon-setup.js` export key sets and `package.json` version `0.4.1`:

- **Implemented optimizations & pin update:**
  - **Summaries & Chat (`llama.cpp b13023` held):** Unified macOS Qwen3.5 (`qwen3.5-9b-q4-k-m`, `qwen3.5-4b-q4-k-m`) onto shared `llama-cpp-b13023-darwin-arm64-metal` (retaining `b9173`/`v0.3.0`/`b12631`/CUDA 12 as legacy continuity); added `--no-warmup --flash-attn auto --cache-ram 1024` on `llama-server`, `cache_prompt: true` in `qa_runner.py`, and bounded per-family `inference.sampling` presets (`minP: 0` across all 12 catalog + retired entries; family `topK`/`topP` and separated structured JSON `temp=0.1, presencePenalty=0.0` vs General Chat `generalTemp`/`generalPresencePenalty`). Held `b13023` and deferred `-ctk q8_0` to `v0.5.1` because Metal quantized-KV FA buffer fix (`#33887`) and CUDA sparse `q8_0` FA decode (`#33682`) landed post-`b13023` and a `llama.cpp` bump requires Windows/Linux RTX 4070 re-qualification.
  - **Parakeet v3 MLX (`parakeet-mlx 0.8.0 -> 0.8.1`):** Upgraded `build/parakeet/macos-metal.lock.json` (`parakeet_mlx-0.8.1-py3-none-any.whl`, `42,857` B, SHA-256 `cd3cfcd4bfb3cd2ecf6918dc44dbb2ae81a624c020b3afe811544a0cf6e7e889`, `lockDigest` `f80912e27d21f83167a1dce222fed0612c61d48cdefe8f15829b0480c86207b7`) for upstream commit `ab9a23744` (STFT OOB Metal buffer read / NaN fix for `win_length=400 < n_fft=512`), removed redundant post-`generate` `mx.eval(mel)`, and added `mx.clear_cache()` after `load_model()` and every 18 s window in `backend/transcription/parakeet_mlx.py`.
  - **Parakeet v3 ONNX (`onnxruntime 1.32.0` & `onnx-asr 0.12.0` held):** Added tuned `SessionOptions` (`ORT_ENABLE_ALL`, `ORT_SEQUENTIAL`, `inter_op_num_threads=1`, physical-core CPU `intra_op_num_threads` capped at `8`, single-threaded non-spinning Silero VAD) and CUDA EP `provider_options` (`arena_extend_strategy: kSameAsRequested`, `cudnn_conv_algo_search: HEURISTIC`, `do_copy_in_default_stream: '1'`) in `backend/transcription/parakeet_onnx.py`. Deferred `onnx-asr 0.13.0` (breaking VAD/provider API changes) to `v0.5.1`.
  - **Speakrs (`speakrs 0.8.1` held):** Already at latest upstream (`0.8.1`, native CoreML + driver-only `cudakit 0.3.0`); kept frozen `coreml`/`cuda` product modes.

| Local gate | Exit | Evidence |
|---|---:|---|
| `npm run test:all` | `0` | `97` JS syntax files; `1,730` passed / `7` skipped JS tests (`1,737` total); `994` passed / `5` skipped Python tests; Python syntax clean |
| `python3 scripts/agents/validate_setup.py` | `0` | `18` canonical skills, links, index, YAML, commands, and adapters validated |
| `npm run build:mac:dir` | `0` | Ad-hoc signed (`identity: "-"`, `notarize: false`); `982M` unpacked app; `6,717` files verified against `parakeet-mlx 0.8.1` lock |
| `npm run verify:mac:packaged` | `0` | Bundled `parakeet-mlx-metal-v1/f80912e27d21f83167a1dce222fed0612c61d48cdefe8f15829b0480c86207b7` (`6,717` files: `6,493` full-hashed, `224` signed Mach-O); `1,684` `.pyc` verified; deep strict `codesign --verify` passed |

- **Isolated `/tmp` Apple Silicon Metal benchmark (`~/Library/Application Support/AvaNevis` verified untouched, all `/tmp` downloads removed):**
  - **`llama.cpp b13023` Metal (`Ternary-Bonsai-2-9B-Q2_0.gguf`, 32k ctx):** `llama-cli` structured JSON summary with family sampling flags (`--top-p 0.8 --top-k 20 --min-p 0.0 --repeat-penalty 1.0 --presence-penalty 0.0`) passed in `3.436 s` (`cliJsonValid: true`). `llama-server` cold startup dropped from **`0.714 s`** (baseline default warmup + `--cache-ram 8192`) to **`0.339 s`** (`--no-warmup --flash-attn auto --cache-ram 1024`, **`-0.374 s` / `52.4%` faster**). Grounded Chat 2-turn KV prefix reuse (`cache_prompt: true`) dropped from **`6.929 s`** (turn 1 cold prefix) to **`0.908 s`** (turn 2 warm prefix, **`7.6x` speedup**, both valid JSON). General Chat (`temp=0.7`, `presence_penalty=1.0`, `min_p=0.0`) completed in **`0.927 s`** (`326` chars).
  - **Packaged `parakeet-mlx 0.8.1` Metal (`parakeet-tdt-0.6b-v3`, `float32`):** Verified `parakeet_mlx.audio.stft` `0.8.1` fix with zero NaNs (`win_length=400, n_fft=512`), and transcribed an `85.35 s` (5-window) fixture via packaged `python3 -S -P parakeet_bootstrap.py` in **`1.800 s`** (`RTF 0.0211`, `37` segments, `35` word-precision cues, `detectedLanguage: "en"`).

### Post-`0d236d1` macOS Packaged Verification & Legacy Upgrade Smoke — Slice `M-1` / `H-9` Finalization (`2026-12-12`)

Verified `release/0.5.0` on top of `0d236d1` (plus `M-1` legacy-Repair fixes and adversarial-review remediations) on macOS `26.7.3` (`arm64`, Apple M4 Pro), Electron `46.0.0-beta.3`, and bundled CPython `3.13.18`. Every packaged launch used isolated disposable `--user-data-dir`, `HOME`, `TMPDIR`, and `XDG_*` under `/tmp` (deleted afterward); the production recording index (`~/Library/Application Support/AvaNevis/recordings/meetings.json`) contents and modification time were verified unchanged before and after every packaged run.

- **Defects discovered and fixed during `M-1` & remediation:**
  1. `src/ai-addon/summary-setup.js` & `src/ai-addon/manifest-store.js`: legacy-Repair cancel/failure paths and repair guidance previously hardcoded `"CUDA 12"` / `"CUDA 13"` or `"llama.cpp b13023"` literals; updated to positively identify CUDA 12 vs macOS Metal vs generic legacy runtimes and derive target runtime labels from the resolved catalog artifact. Fixed non-default model rollback (checking the repaired model's own validation result independently of `defaultModelId`) and preserved the promoted runtime's `.backup` until validation commits so existing partial destination directories restore cleanly on rollback. Added fail-closed `runtimeOnlyRepair` consent enforcement (`SUMMARY_MODEL_DOWNLOAD_CONSENT_REQUIRED`) if full checksum verification finds corrupted/missing weights, and separated Linux CUDA 13 replacement-runtime eligibility (`repairFit` / `repairAvailable` / `repairBlockedReason`) from installed legacy CUDA 12 usability (`tests/js/ai-addon-setup.test.js`).
  2. `src/renderer/app.js`, `src/renderer/styles.css`, & `src/main/ai-addon-ipc.js`: installed models with `runtimeOutdated: true` now render `.summary-library-model-repair` (styled with `color: var(--text-secondary)` for >= 4.5:1 contrast) and `Repair` gated on replacement-runtime eligibility, show `0 B (already installed)` only when model weights are verified complete (`remainingModelDownloadBytes === 0`) while surfacing actual remaining model weight downloads for partial/incomplete installs, pass `runtimeOnlyRepair: true` only on runtime-only Repair confirmations, and never trigger runtime upgrade downloads in Store mode (`tests/js/summary-model-library-renderer.test.js`).

| Local gate (final remediated working tree on top of `0d236d1`) | Exit | Duration | Evidence |
|---|---:|---:|---|
| `npm run test:all` | `0` | `39 s` | `97` JS syntax files; `1,745` passed / `7` skipped JS tests (`1,752` total); `997` passed / `5` skipped Python tests; Python syntax clean |
| `python3 scripts/agents/validate_setup.py` | `0` | `<1 s` | `18` canonical skills, links, index, YAML, commands, and adapters validated |
| `npm run build:mac` | `0` | `108 s` | Ad-hoc signed (`identity: "-"`, `notarize: false`); `.app` `966,097,330` B (`966.10 MB` / `921.34 MiB`), `.dmg` `1,002,469,785` B (`1,002.47 MB` / `956.03 MiB`), `.zip` `971,232,966` B (`971.23 MB` / `926.24 MiB`); pre-fix `0d236d1` build also exited `0` in `111.78 s` (`.app` `966,084,541` B, `.dmg` `1,002,453,401` B) |
| `npm run verify:mac:packaged` | `0` | `<10 s` | Bundled `parakeet-mlx-metal-v1/f80912e2...` (`6,717` files: `6,493` full-hashed, `224` signed Mach-O); `1,684` unchecked-hash `.pyc` verified; deep strict `codesign --verify` passed |
| `npm run verify:mac:installer` | `0` | `30 s` | Valid DMG CRC32 and `latest-mac.yml`; read-only mounted `.app` passed full packaged checks and detached cleanly |
| `node scripts/verify-speakrs-packaging.js --packaged` | `0` | `<1 s` | Packaged Speakrs layout and raw-byte integrity passed |

*(Note: Smoke 1 and Smoke 2 below ran on the pre-remediation `M-1` packaged working tree prior to the adversarial-review remediation pass; the final remediated build above passed all automated JS/Python regression gates and macOS packaged/installer/Speakrs verifiers.)*

- **Smoke 1 — `H-17` live mute SVG icons, rapid/parallel toggles & `AudioVisualizer` rAF suspension (packaged `AvaNevis.app` over CDP, `mic-and-desktop` with 440 Hz stereo `afplay` tone):** **PASS** (`0` console/page errors, clean discard via `#discard-recording-btn`, clean `Browser.close` `exit=0`).
  - **SVG slash icons in real Chromium:** Unmuted `#mic-mute-btn` and `#desktop-mute-btn` both rendered `.icon-unmuted` `display: block` (`12×12` px) and `.icon-muted` `display: none` (`0×0` px) with `disabled: false`. Muting both switched `.icon-muted` to `display: block` (`12×12` px) and `.icon-unmuted` to `display: none` (`0×0` px) with `aria-pressed="true"`, `.is-muted`, and `disabled: false`. Unmuting restored `.icon-unmuted` (`12×12` px) and `.icon-muted` (`display: none`, `0×0` px) with `disabled: false`.
  - **Rapid/parallel reconciliation:** Burst IPC toggles all succeeded (`allOk: true`) and settled to `mic=true, desktop=false` matching `getRecordingState().mutedSources` (`burstMatchesMain: true`); follow-up UI toggles settled to `mic=false, desktop=true` at both `mid` and `finalDom`, matching main (`finalMatchesMain: true`) with `noLateFlip: true`.
  - **`AudioVisualizer` tab-switch rAF suspension:** Recorded `onTabFrames: 72`, combined `offTabFrames: 0` with `offTabSuspended: true` while off `#record-tab`, and `resumedFrames: 72` with `resumedActive: true` after returning to `#record-tab`.
- **Smoke 2 — macOS legacy `llama.cpp` runtime upgrade, `H-18` `b12631` guard & tuned `b13023` + `parakeet-mlx 0.8.1` E2E (packaged `AvaNevis.app` over CDP, isolated `/tmp` profiles):**
  - **(a) `parakeet-mlx 0.8.1` setup & transcription: PASS.** Explicit setup reused bundled `runtimes/parakeet-base/parakeet-mlx-metal-v1/f80912e2...` (downloaded weights only, `42.44 s`), and `finalizeRecordingTranscription` transcribed `tests/fixtures/speakrs-two-speaker-16k.wav` (`14.22 s`) in `5.38 s` E2E (`engine: "parakeet"`, `device: "mps"`, `computeType: "float32"`, `detectedLanguage: "en"`, `603` chars Markdown + `.captions.json`).
  - **(b) `b12631`/`b9173` legacy detection, `qwen4-35b-a3b` refusal, Cancel Repair preservation & real UI Repair to `b13023`: PASS.**
    - **Phase A (seeded `llama-cpp-b12631-darwin-arm64-metal` + `qwen3.5-9b-q4-k-m`):** Confirmed `qwen3.5-9b-q4-k-m` reported `runtimeOutdated: true` with `legacyCudaMajor: undefined`, `runtimeId: "llama-cpp-b12631-darwin-arm64-metal"`, and Settings UI rendered `.summary-library-model-repair` + `Repair` button. Confirmed `qwen4-35b-a3b` refused `b12631` fallback (`runtimeOutdated: false`, `additionalDownloadBytes: 23,413,869,833` B = full weights + full `b13023` runtime). Clean quit `exit=0`.
    - **Phase B (`b9173` seeding, Cancel Repair & real UI Repair to `b13023`):** Swapped in the real SHA-256-verified `llama-b9173-bin-macos-arm64.tar.gz` (`8,467,310` B) alongside real SHA-256-verified `Qwen3.5-4B-Q4_K_M.gguf`. Confirmed `qwen3.5-4b-q4-k-m` reported `runtimeOutdated: true`, `legacyCudaMajor: undefined`, `additionalDownloadBytes: 17,087,465` B, and UI showed `.summary-library-model-repair` + `Repair`. Canceling Repair during `downloading-runtime` emitted `"Repair was canceled. The model keeps using its older macOS Metal runtime until Repair finishes."` (zero `"CUDA 12/13"` mentions), kept `status: "ready"`, preserved `llama-cpp-b9173-darwin-arm64-metal` intact on disk, and left `b13023` absent. Clicking `Repair` showed the runtime-only confirmation (`"Repair Qwen3.5 4B?"`, `"Model download: 0 B (already installed)"`, `"Runtime download: 16 MB"`), downloaded real `llama-b13023-bin-macos-arm64.tar.gz` from GitHub, verified SHA-256, passed `b13023` Metal 32k validation, and pruned `llama-cpp-b9173-darwin-arm64-metal` in **`9.55 s`** (`runtimeOutdated: false`, `runtimeId: "llama-cpp-b13023-darwin-arm64-metal"`, UI `Repair` button and note cleared).
  - **(c) Summary & tuned `b13023` `llama-server` argv + Turn-1 verified citation + Turn-2 same-PID reuse + safe fail-closed citation rejection + clean unload: PASS.** `generateSummary` with `qwen3.5-4b-q4-k-m` completed in **`12.04 s`** (`status: "completed"`, `language: "en"`, `template: "meeting"`, `938` chars `.summary.md`, verified `sourceTranscriptHash`). Scoped Chat Turn 1 (`"What time does the design review start?"`) completed in **`2.39 s`** (including lazy server startup) with `1` verified citation (`"The design review starts at 10:00 [E1]."`). Live `ps` inspection of resident `llama-server` PID `83019` confirmed `--no-warmup`, `--flash-attn auto`, `--cache-ram 1024`, `--no-webui`, `--parallel 1`, and zero API key in argv. Turn 2 reused the same resident `llama-server` PID `83019` (`7.24 s`) and failed closed safely (`"The local model returned a response whose citations could not be verified against the retrieved transcripts."`, `0` citations). `unloadHistoryQaModel()` cleanly stopped PID `83019` (`0` resident servers), and `Browser.close` exited `0`.
  - **(d) Overall 2-turn harness assertion (`verified citations on both turns`): FAILED** on Turn 2 (`verification_failed`, `0` citations; harness exited with `Error: ASSERTION FAILED: verified citations on both turns`).

### Hosted CI, Installer Qualification & Notarized macOS Dry-Run — Slice `M-2` (`2026-12-12`)

Executed the post-`7d9c695` / `M-1` hosted GitHub Actions qualification sequence on `release/0.5.0` at `314a189` (`314a189b095c993321eb64cd57bca5f3c17f3072`), followed by local Apple Silicon Gatekeeper and Squirrel.Mac verification of the hosted notarized `.dmg`. Hosted CI verifies packaging, audits, signing, and disposable-runner installer smoke; physical hardware acceptance on Windows and Linux remains separate under [Remaining Open Gates](#remaining-open-gates-v050).

#### 1. Push-triggered `ci.yml` — [Run 49032542898](https://github.com/AmirArshad/ava-nevis/actions/runs/49032542898)

- **`H-15` path-filter classification (`Detect Changed Surfaces`, `5s`):** `docs_only=false macos_packaging=false windows_packaging=false linux_packaging=false`. `Build & Verify Packaged App (macOS)` was skipped as designed (and heavy Rust/packaging steps inside Windows/Linux jobs were skipped) while all 3-OS test suites, all 4 security audits, and docs validation ran.
- **Honest Attempt-1 flake note & fix:** Attempt 1 passed `9/10` executed jobs; `Test Python Backend (Windows)` (`1m 32s`) failed on a pre-existing timing race in `tests/python/test_linux_recorder.py::test_linux_enospc_during_desktop_record_is_resource_exhausted_without_retry` (`time.sleep(0.08)` raced `recorder.stop_recording()` on the hosted Windows runner; `314a189` touched no Python code or tests). Rerunning the failed job once (`gh run rerun 49032542898 --failed`) passed in `1m 31s` (`10/10` executed jobs passed, `1` skipped). In this slice, all `10` fixed `time.sleep(0.08)` waits in `tests/python/test_linux_recorder.py` were replaced with deterministic `_wait_until(...)` synchronization (verified locally with `.venv/bin/pytest tests/python/test_linux_recorder.py`: `39 passed`).
- **Per-job durations:** `Detect Changed Surfaces` `5s`, `Validate Documentation` `27s`, `Security audit (npm)` `12s`, `Security audit (python-build-pins)` `16s`, `Security audit (speakrs-cli Cargo.lock)` `17s`, `Security audit (Parakeet locks, bootstrap pip, native catalog)` `18s`, `Test Electron Frontend & Build Smoke` `1m 23s`, `Test Python Backend and Linux Packaging (Ubuntu)` `1m 27s`, `Test Python Backend (macOS)` `2m 42s`, `Test Python Backend (Windows)` `1m 31s` (Attempt 2; Attempt 1 `1m 32s`), `Build & Verify Packaged App (macOS)` `skipped`.

#### 2. `workflow_dispatch` `ci.yml` (`qualify_installers=true`) — [Run 49033501804](https://github.com/AmirArshad/ava-nevis/actions/runs/49033501804)

- **Conclusion:** **PASS** — `11/11` jobs passed on Attempt 1 (`6m 17s` wall, `22:18:31–22:24:48 UTC`).

| Job | Result | Duration | Verified signals |
|---|---|---:|---|
| `Detect Changed Surfaces` | Passed | `2s` | Full packaging enabled (`workflow_dispatch`) |
| `Validate Documentation` | Passed | `37s` | Markdown & link checks |
| `Security audit (npm)` | Passed | `14s` | `0` high/critical npm advisories |
| `Security audit (python-build-pins)` | Passed | `18s` | Windows/macOS/Linux build-pin closures & `pip-audit` clean |
| `Security audit (Parakeet locks, bootstrap pip, native catalog)` | Passed | `18s` | `0` `pip-audit` findings across all `5` Parakeet locks (`parakeet-linux-cpu` `1`, `parakeet-linux-cuda` `17`, `parakeet-macos-metal` `53` incl. `parakeet-mlx 0.8.1`, `parakeet-windows-cpu` `1`, `parakeet-windows-cuda` `18`) + `bootstrap` (`1`); canary verified |
| `Security audit (speakrs-cli Cargo.lock)` | Passed | `23s` | `cargo audit --deny warnings` clean on both Speakrs locks |
| `Test Python Backend (Windows)` | Passed | `1m 53s` | Python unit suite, native closure, and ONNX `1.32.0` vs `1.31.1` ETW/VAD qualification (`0` guarded ETW events, positive control detected, VAD parity & silence empty matched) |
| `Test Python Backend (macOS)` (`macos-26`) | Passed | `2m 56s` | Python unit suite, native closure, PyObjC imports, and JS regression suite |
| `Test Python Backend and Linux Packaging (Ubuntu)` | Passed | `4m 16s` | Full `xvfb-run npm run test:all`, ONNX VAD + `strace` network check, `AppImage`/`pacman`/`deb` builds, and `verify-linux-packaging.js` |
| `Test Electron Frontend & Build Smoke` (Windows) | Passed | `5m 11s` | NSIS installer build, `verify-windows-python-trim.js`, `verify-parakeet-base-runtime.js` (`parakeet-onnx-win-cpu-v1/bef26e4c...`, `59` files full-hashed on unpacked & installed NSIS), and disposable-runner `verify-windows-installer.ps1` NSIS install/uninstall (`Authenticode: NotSigned`) |
| `Build & Verify Packaged App (macOS)` (`macos-26`) | Passed | `6m 07s` | `1,684/1,684` unchecked-hash `.pyc` (`36,410,556` B), `parakeet-mlx-metal-v1/f80912e2...` (`6,717` files: `6,493` full-hashed, `224` signed Mach-O), `verify-macos-packaged-app.sh`, and read-only DMG `verify-macos-installer.sh` |

#### 3. Non-publishing `build-release.yml` dry-run — [Run 49034424953](https://github.com/AmirArshad/ava-nevis/actions/runs/49034424953)

Dispatched `build-release.yml` on `release/0.5.0` at `314a189` (`require_signed_release=false`, `Publish GitHub Release` skipped). All `5/5` executed jobs passed on Attempt 1 (`24m 14s` wall, `22:27:51–22:52:05 UTC`), confirming Developer ID signing, `.app` and `.dmg` Apple notarization, and stapling with both `H-15` (`1,684` `.pyc` files) and `parakeet-mlx 0.8.1`.

| Hosted check | Result | Duration |
|---|---|---:|
| Full workflow (`22:27:51–22:52:05 UTC`) | Passed (`Publish GitHub Release` skipped) | `24m 14s` |
| `Verify Speakrs release artifact checksums` | Passed | `13s` |
| `Stage and verify release legal assets` | Passed | `14s` |
| `Build Windows Installer` | Passed | `4m 07s` |
| `Build Linux Installer` | Passed | `5m 10s` |
| `Build macOS Installer` ([job `150825863691`](https://github.com/AmirArshad/ava-nevis/actions/runs/49034424953/job/150825863691)) | Passed | `23m 54s` |
| ↳ `Build installer (macOS)` (Developer ID signing + `.app` notarization) | Passed (`1,684/1,684` `.pyc`, `36,410,556` B) | `14m 23s` |
| ↳ `Notarize and staple macOS DMG` | Passed (Apple `Accepted` at `281s`, staple validated) | `6m 32s` |
| ↳ `Verify packaged macOS app smoke checks` | Passed (`parakeet-mlx-metal-v1/f80912e2...`, `1,684` `.pyc`, `source=Notarized Developer ID`) | `19s` |
| ↳ `Verify packaged macOS installer` | Passed (DMG + read-only mount `source=Notarized Developer ID`, `1,684` `.pyc`) | `36s` |
| ↳ `Upload installer artifacts` | Passed | `55s` |

#### 4. Local Apple Silicon Gatekeeper & Squirrel.Mac verification of hosted DMG (`49034424953`)

Downloaded `avanevis-installer-macos` into an isolated `/tmp` workspace (unmounted and deleted afterward; `~/Library/Application Support/AvaNevis/recordings/meetings.json` verified untouched before and after) on macOS `26.7.3` `arm64` (Apple M4 Pro).

- **Artifact identity:** `AvaNevis-Setup-0.4.1.dmg` — `1,029,120,950` bytes (`1,029.12 MB` / `981.45 MiB`), SHA-256 `e48d50891173fc01c63fc7c94b3b8413c4610c8910cca65083c796548298839b`; `AvaNevis-Setup-0.4.1.zip` — `971,328,681` bytes. `hdiutil verify` returned `VALID` (`CRC32 $CDA7929B`), and `verifyMacUpdateMetadata` validated both DMG and ZIP sizes and SHA-512 hashes against `latest-mac.yml`.

| Local gate | Result |
|---|---|
| DMG signature, staple & Gatekeeper | `codesign --verify --strict --verbose=2` valid on disk (`satisfies its Designated Requirement`), `xcrun stapler validate` passed, and `spctl --assess --type open --context context:primary-signature --verbose=4` returned `accepted` / `source=Notarized Developer ID`. |
| Read-only mounted `.app` (`947M`) | `codesign --verify --deep --strict --verbose=2` passed, `xcrun stapler validate` passed, `spctl --assess --type execute -vv` returned `accepted` / `source=Notarized Developer ID`, and `scripts/verify-macos-packaged-app.sh` passed (`parakeet-mlx-metal-v1/f80912e2...`: `6,717` files, `6,493` full-hashed, `224` signed Mach-O; `1,684` `.pyc` source-hash verified). |
| Individual Parakeet Mach-O & `mlx.metallib` signing | All `224` bundled Parakeet Mach-O files (`216` `.so`, `8` `.dylib`) plus `mlx.metallib` (`225/225`) passed individual `codesign --verify --strict` with timestamped Developer ID Application signatures matching the app and DMG. |
| Packaged `.pyc` bytecode probe | Confirmed `1,684` `.pyc` files under `Contents/Resources/python`; packaged `python3 -s -P -B -v` loaded `194` `.pyc` modules with `0` stale bytecode warnings and `0` non-backend source compiles. |
| Quarantined Gatekeeper launch & Squirrel.Mac `in-app` | Copied `.app` via `ditto` into a disposable `/tmp` directory, applied `com.apple.quarantine` (`Safari`), confirmed `spctl --assess --type execute -vv` returned `accepted` / `source=Notarized Developer ID`, and launched in an isolated `/tmp` `--user-data-dir`/`HOME`/`TMPDIR`/`XDG_*` with no Gatekeeper warning or block. `isMacAppDeveloperIdSigned` returned `true`, the running app reported `mode: "in-app"`, `allowsSelfUpdate: true`, `manualPackageKind: null`, and live `checkForUpdates()` completed with `status: "up-to-date"` on `0.4.1` (`error: null`). |

### Post-`b55a373` / `5467cc9` macOS Packaged Smoke (`2026-12-13`)

Built and verified `dist/mac-arm64/AvaNevis.app` (`982M`) from `5467cc9` on macOS `26.7.3` `arm64` (Apple Silicon) via `npm run build:mac:dir` and `npm run verify:mac:packaged` (`parakeet-mlx-metal-v1/f80912e2...`, `6,717` files, `224` signed Mach-O, `1,684` unchecked-hash `.pyc` files verified, all helpers codesigned).

- **CoreAudio default-mic channel-direction resolution:** Packaged `python3 -s -P -B backend/device_manager.py` enumerated two CoreAudio inputs (`id: 0` secondary microphone, `id: 1` `MacBook Pro Microphone`) separately from CoreAudio outputs (`id: 2` `MacBook Pro Speakers`) and resolved `defaults.default_input: 1`, `defaults.default_output: 2`. Under restricted sandbox execution where CoreAudio returns `-1`, decoupled input/output `PortAudioError` handling degraded cleanly without crashing.
- **Isolated disposable-profile live UI smoke** (`/tmp` `--user-data-dir`/`HOME`/`TMPDIR`/`XDG_*`; real `~/Library/Application Support/AvaNevis/recordings/meetings.json` SHA-256 verified unchanged before and after):
  - **Default mic & 15s continuous `Test mic`:** `#mic-select` auto-selected `MacBook Pro Microphone (48000 Hz)` (`value="1"`). Clicking `#mic-preflight-btn` transitioned `requesting` → `listening` (`Listening · MacBook Pro Microphone`) → `silent` (`No signal yet · Speak or check mute`) while staying continuously active past `3.4 s` with `0 px` layout shift on `#mic-select` and `#mic-preflight-btn` (`top: 100, height: 36`), then tore down cleanly on click.
  - **`144px` outlined mute buttons & narrow visualizer wrap:** `--track-label-width` resolved to `144px`; `#mic-mute-btn` (`Mute mic`) and `#desktop-mute-btn` (`Mute desktop`) rendered as `144px` solid-bordered buttons with `0` text clipping at both desktop width and `780px` narrow viewport.
  - **Chat Copy & `<= 900px` narrow drawer:** `.chat-copy-answer-btn` copied multi-paragraph + fenced-code-block assistant answers with paragraph/code newlines preserved and no `"Snippet"` header leak. At `780×860`, opening `#chat-sidebar-open-btn` showed `#chat-sidebar-scrim` and set `.chat-main.inert = true`; pressing `Escape` and switching tabs (Chat → History → Chat) both dismissed the drawer and cleared `.chat-main.inert = false`.
  - **Settings model catalog & Import affordance:** `#import-audio-button` rendered in History; Settings rendered all `11` Summaries & Chat catalog rows with collapsed `Details` disclosures at `24px` height (meeting WCAG AA target height).

### Windows prequalification on `43c689d` (2026-12-13)

[Push CI](https://github.com/AmirArshad/ava-nevis/actions/runs/49088854795) and
[manual installer qualification](https://github.com/AmirArshad/ava-nevis/actions/runs/49089523526)
each passed 11/11 jobs on the dependency refresh, before the Windows default-mic fix.

- Hosted Windows built unsigned NSIS (`NotSigned`), passed the packaged Python trim check,
  full-hashed all 59 Parakeet CPU files unpacked and installed, verified installed imports
  and FFmpeg, then uninstalled successfully. The runner checks executable removal.
  Shortcut and toast cleanup after an interactive launch remain open.
- ONNX Runtime 1.32.0 recorded 966 positive-control and zero guarded ETW events.
  Silero VAD matched 1.31.1 probabilities and boundaries with nine speech segments
  and empty silence. This check does not cover idle network traffic.
- macOS host, real Windows artifacts, no Windows code execution. Parallel verification
  of the 18-wheel Windows CUDA lock (`df6b1976…`) cancelled and then passed on retry
  across 3,379 files. Test-identity MSIX staging passed with the 11 non-NVIDIA wheels
  and 27 b13023 files. Both file and buffer PE readers reported CUDA 13.
  The staged trim removed 79 test directories (17,093,590 bytes), one TensorRT DLL
  (910,648 bytes) and 221 development files (2,328,223 bytes). Windows archive,
  signing, sideload, NTFS and hardware checks remain open.

## Linux x86_64 Final Qualification — H-9 (`2026-12-13`)

Completed all remaining CachyOS Linux x86_64 `H-9` gates on `release/0.5.0` at `c30c93f` (post-`46.0.0-beta.3`, `H-15`, `781e9ac`, `H-17`, `H-18`, `7d9c695`, `314a189`, `b55a373`/`5467cc9`, `43c689d`, `d28b83a`). Host: CachyOS Linux (`7.3.8-1-cachyos` x86_64, Hyprland/Wayland/PipeWire, AMD Ryzen 7 9850X3D, 32 GiB RAM, NVIDIA GeForce RTX 4070 `12,282 MiB` VRAM, driver `620.85.02`, compute capability `8.9`). Runtime: Electron `46.0.0-beta.3`, Chromium `160.0.8195.20`, Node `26.15.0`, bundled CPython `3.13.18`, FFmpeg `n8.1.2`, Speakrs `0.8.1`, ONNX Runtime `1.32.0`, `llama.cpp b13023`. Every packaged run used an isolated disposable `--user-data-dir`, `XDG_*`, and `TMPDIR` (deleted afterward), exited cleanly (`0`) via CDP `Browser.close` with zero leftover processes, and left the user's real `~/.config/avanevis/` untouched (directory listing and `recordings/meetings.json` SHA-256 verified identical before and after every slice).

### 1. Dependency Sync, Supply-Chain Audits, Automated Suite & Full Installers (`c30c93f`)

| Gate / Command | Exit | Evidence |
|---|---:|---|
| `npm ci` + `.venv` sync (`requirements-linux-build.txt`) | `0` | Locked Electron `46.0.0-beta.3` and updated `43c689d` Python pins (`filelock 4.5.3`, `hf-xet 1.8.2`, `huggingface-hub 2.7.0`, `idna 3.22`, `flatbuffers 26.12.11`, `protobuf 7.37.0`) |
| `.venv/bin/python scripts/check-build-requirements-closure.py linux` | `0` | `ok requirements-linux-build.txt` |
| `npm audit --omit=dev` & `npm audit --audit-level=high` | `0` | `0` production vulnerabilities; `0` high/critical (`10` moderate dev-only `glob <=14.0.5` via `@electron/asar`/`electron-builder`) |
| `.venv/bin/python -m pip_audit` (pinned requirements & installed `.venv`) | `0` | `0` vulnerabilities |
| `cargo test --locked` & `cargo audit --deny warnings` (`speakrs-cli`, `speakrs-cpu-smoke`) | `0` | `speakrs-cli`: `9` passed, `127` crates scanned (`0` findings); `speakrs-cpu-smoke`: `8` passed, `72` crates scanned (`0` findings) |
| `npm run test:all` | `0` | `26 s` wall: `97` JS syntax files, **`1,764` JS passed** (`2` skipped, `0` failed), **`1,004` Python passed** (`3` skipped), backend syntax clean |
| `python3 scripts/agents/validate_setup.py` | `0` | `18` canonical skills, links, YAML, commands, and adapters valid |
| `npm view electron dist-tags` (Pre-Cut Gate A2 check) | `0` | `latest: 45.7.0`, `beta: 46.0.0-beta.3`, `alpha: 46.0.0-alpha.16` (`46.0.0` stable still unpublished) |
| `npm run build:linux` | `0` | `51 s`; `linux-unpacked` `715,102,949` B (`1,640` unchecked-hash `.pyc` = `29,077,110` B), `AppImage` `268,050,018` B, `pacman` `247,566,778` B, `deb` `203,061,224` B, `latest-linux.yml` `698` B; `after-pack` retired-Whisper check passed |
| `npm run verify:linux:packaged -- --unpacked --appimage --pacman --deb` | `0` | All `4` layouts verified, including `parakeet-onnx-linux-cpu-v1/f3132fb2...` (`59` files) and retired-Whisper guards |
| `node scripts/verify-speakrs-packaging.js` (catalog, `--packaged`, `--check-product-modes`) | `0` | Packaged Speakrs layout OK (`89,758,696` B); CPU and fast modes rejected |
| `env -i PATH=/usr/bin:/bin dist/AvaNevis-Setup-0.4.1.AppImage --appimage-help` | `0` | `static-pie linked` ELF; zero FUSE2 error text |

Exact byte sizes and SHA-256 digests are recorded in [V0_5_BUNDLE_AUDIT.md](V0_5_BUNDLE_AUDIT.md#l-final-linux-installers-post-beta3--h-15--h-17--h-18--7d9c695--b55a373--43c689d-h-9-2026-12-13).

### 2. Electron `46.0.0-beta.3` `safeStorage` `v11`, Direct AppImage Launch, `H-16` Idle Network & Baseline

- **Packaged AppImage `safeStorage` hook:** `AVANEVIS_SAFESTORAGE_SMOKE=1 AVANEVIS_ALLOW_SMOKE_HOOKS=1 ./dist/AvaNevis-Setup-0.4.1.AppImage --user-data-dir=<scratch>` exited `0` (`backend: "gnome_libsecret"`, `encryptionAvailable: true`, `isBasicText: false`, `roundTrip: true`, `ok: true`, `legalNoticesReadable: true`).
- **`token-migration-smoke.js` on `46.0.0-beta.3` (`async-roundtrip`, `async-write`, `restart`):** `--password-store=gnome-libsecret` returned `v11` with `protectedByAppPolicy: true`, `roundTrip: true`, and restart `shouldReEncrypt: false`; both `--password-store=basic` (`basic_text`, `v10`) and `--password-store=gnome-libsecret` with an unreachable D-Bus session bus (`v10`) returned `protectedByAppPolicy: false` (rejected).
- **Direct default AppImage launch:** Launched `dist/AvaNevis-Setup-0.4.1.AppImage` directly (default type2 FUSE invocation, no `--appimage-extract-and-run`). Main window loaded (`#record-btn` visible); `getSystemInfo()` reported `app: "0.4.1"`, `electron: "46.0.0-beta.3"`, `python: "3.13.18"`; `getDistributionMode()` reported `direct` (`allowsSelfUpdate: true`); `getUpdateState()` reported `mode: "in-app"`; `getAudioDevices()` enumerated `2` PipeWire inputs and `3` loopbacks with opaque string IDs; `#app-footer-sponsors-link` (`"Support AvaNevis"`) rendered visible in-viewport pointing to `https://github.com/sponsors/AmirArshad`; clean quit via `Browser.close` (`exit=0`).
- **`H-16` idle network re-capture on `46.0.0-beta.3`:**
  - **Manual-package mode (`dist/linux-unpacked/avanevis`, `330.7 s` idle):** NetLog (`12` events) recorded `0` URL requests, `0` DNS lookups, and `0` forbidden (`redirector.gvt1.com`/Google/Hunspell/`.bdic`) hits; `Dictionaries/` stayed empty; `643` `ss -Htunap` samples (`0.5 s` interval) recorded only the documented startup GitHub update check (`api.github.com:443` at `+5.7 s`).
  - **In-app update mode (`dist/AvaNevis-Setup-0.4.1.AppImage`, `121.4 s` idle):** NetLog (`689` events) recorded only `github.com` and `release-assets.githubusercontent.com` (`releases.atom`, `releases/latest`, `releases/tag/v0.4.1`, `latest-linux.yml`) with `0` forbidden hits across both main and `electron-updater` sessions; `Dictionaries/` stayed empty; `236` `ss -Htunap` samples matched those two GitHub hosts only.
- **Cold-start baseline (`--suite cold-start`, `3` trials):** `renderer_interactive_ms` median **`348.74 ms`** (`342.46–361.64 ms`), `app_init_complete_ms` **`349.40 ms`**, `devtools_ready_ms` **`142.28 ms`**, idle RSS **`956.95 MiB`** (`7` procs, `0` Python). Full table in [V0_5_PERFORMANCE_BASELINE.md](V0_5_PERFORMANCE_BASELINE.md#14-linux-cachyos-final-baseline-electron-4600-beta3-7d9c695--h-9-2026-12-13).

### 3. `781e9ac` + `b55a373`/`5467cc9` UI/UX Polish & `H-17` Live PipeWire Mute + Degradation Smokes

- **Record (`Test mic` & `144px` mute buttons):** `#mic-select` auto-selected a valid opaque PipeWire string ID (`pulse-source:...`). Clicking `#mic-preflight-btn` transitioned `Requesting microphone access…` → `Listening · Default` → `No signal yet · Speak or check mute`, stayed continuously active past `3.4 s` (`4,203 ms` sampled) with **`0 px` layout shift** on `#mic-select` and `#mic-preflight-btn`, and tore down cleanly on click. During live capture, `--track-label-width` resolved to `144px`; `#mic-mute-btn` (`Mute mic`) and `#desktop-mute-btn` (`Mute desktop`) rendered at `144×32 px` solid-bordered (`scrollWidth: 142 === clientWidth: 142`, `0` clipping) at both desktop (`1272×1366`) and narrow (`780×860`) viewports, where `#audio-visualizer` wrapped cleanly with zero overflow.
- **Settings, History, Chat & `H-12` Sponsors:** Settings displayed single-engine Parakeet v3 copy, zero Whisper pickers, CUDA 13 GPU status (`NVIDIA GeForce RTX 4070`, `Driver Detected`), and all `11` Summaries & Chat catalog rows (`7` available with collapsed `24 px` WCAG AA `Details` disclosures + `4` in collapsed `"Models requiring more memory (4)"` including `qwen4-35b-a3b`). History rendered the seeded 3-speaker recording with `#history-speaker-bar` (`"Speakers (3)"`) smart auto-collapsed (`aria-expanded="false"`), expanding cleanly to `3` single-line `32 px` rows, alongside `#import-audio-button` and all `20` Import modal phase/control elements. Chat `.chat-copy-answer-btn` preserved paragraph breaks, fenced code block newlines, and readable citations with zero `"Snippet"` header leak; at `780×860`, opening `#chat-sidebar-open-btn` showed `#chat-sidebar-scrim` and set `.chat-main.inert = true`, and both `Escape` and tab switching (`Chat → History → Chat`) dismissed the drawer and cleared `.chat-main.inert = false`. `#app-footer-sponsors-link` (`"Support AvaNevis"`) rendered visible in-viewport with exact `https://github.com/sponsors/AmirArshad`.
- **`H-17` live PipeWire mic + desktop mute smoke:** Created a temporary PipeWire null sink (`pulse-monitor:ava_h17_sink.monitor`, unloaded afterward with `pactl list short sinks` verified identical before/after) fed a continuous 440 Hz sine wave and recorded `mic-and-desktop` (`17.009 s` saved Opus, `217,288` B). Clicking `#desktop-mute-btn` dispatched `recording-mute-state-changed` (`mutedSources: { mic: false, desktop: true }`), showed `svg.icon-muted` (`14×14 px`, `3` primitives), and updated status/presence pills (`"Recording mic (desktop muted)…"` / `"Recording · Desktop muted"`). A mid-recording `Page.reload()` re-hydrated the active desktop mute state and slash icon cleanly. Clicking `#mic-mute-btn` showed `"Recording muted (silence)…"` / `"Recording · Muted"` (`recording-muted is-all-muted`) and `svg.icon-muted` on both buttons (`5` / `3` primitives). Per-second Goertzel/RMS analysis of the decoded Opus PCM confirmed 440 Hz desktop tone at `-30.1 dBFS` when unmuted (`s 0–6`, `s 14–16`), dropped to `-76.88` to `-82.70 dBFS` (mic room floor only, zero tone leak) while desktop-muted (`s 8–10`), hit exact digital silence **`-180.00 dBFS`** (`s 12`) when both sources were muted, and returned cleanly to `-30.11 dBFS` on unmute.
- **`H-17` vanished-monitor degradation smoke:** Unloaded a temporary PipeWire null sink mid-recording during `mic-and-desktop` capture. `linux_recorder.py` detected monitor disappearance in **`451 ms`**, emitted `recording-warning` (`DESKTOP_MONITOR_VANISHED`) and `recording-mute-state-changed` (`desktopDegraded: true`), kept mic recording alive (`"Recording mic only…"`), disabled `#desktop-mute-btn` (`"Desktop unavailable"`), rejected `setRecordingSourceMute({ source: 'desktop', muted: true })` fail-closed (`RECORDING_SOURCE_UNAVAILABLE`), allowed mic mute/unmute while degraded, and saved `87,063` B Opus cleanly.

### 4. Parakeet v3 CPU `int8` & CUDA 13 `fp32` (`7d9c695` ORT Tuning), Real & Non-English Speech, and Driver-Only Speakrs

- **Parakeet v3 CPU `int8` (`parakeet-onnx-linux-cpu-v1`):** Setup completed in `11.77 s` (model + Silero VAD only; zero runtime written to `userData`). Real `onnx-asr 0.12.0` + `onnxruntime 1.32.0` `load_vad` + `load_model` with `7d9c695` `SessionOptions` logged zero warnings/errors.
- **Parakeet v3 CUDA 13 `fp32` (`parakeet-onnx-linux-cuda-v1`):** Explicit setup (download + extraction + `H-15` parallel `verifyRuntimeHashes` across all lockfile wheels + validation) completed in `90.04 s` (`status: "ready"`, `device: "cuda"`). Real `onnx-asr 0.12.0` + `onnxruntime-gpu 1.32.0` accepted `7d9c695` `SessionOptions` + CUDA EP `provider_options` (`kSameAsRequested`, `HEURISTIC`, `do_copy_in_default_stream`) with zero EP fallback warnings. `/proc/<pid>/maps` during CUDA inference mapped only driver `libcuda.so.620.85.02` + isolated `userData/ai-addons/runtimes/parakeet/parakeet-onnx-linux-cuda-v1/14752bae...` `.so.13`/cuDNN 9/ORT libraries (`0` `.so.12`, `0` `/opt/cuda`). VRAM returned cleanly to baseline (`908 MiB` → `1,040 MiB` → `908 MiB` on quit). Relaunching with `CUDA_VISIBLE_DEVICES=""` and explicit `device: 'cuda'` failed closed (`PARAKEET_GPU_UNAVAILABLE`, `fellBackToCpu: false`).
- **Real human-speech English & non-English European accuracy + Decision `T2`:**
  - Public-domain real human-speech English (`jfk.flac`, `11.00 s`, `22` words): **`0.00%` WER (`0/22`)** on both CPU `int8` (`1.39 s`) and CUDA 13 `fp32` (`1.77 s`), `detectedLanguage: "en"`, `.captions.json` written, `0` glued tokens.
  - Real LibriVox human speech (Multilingual LibriSpeech test clips): **French (`16.50 s`, `47` words)** auto-detected `fr` (`6.38%` CPU / **`0.00%`** CUDA 13 WER), **German (`17.98 s`, `32` words)** auto-detected `de` (`18.75%` CPU / **`9.38%`** CUDA 13 WER), **Spanish (`16.28 s`, `31` words)** auto-detected `es` (**`0.00%`** WER on both CPU & CUDA 13), all `languageSource: "parakeet-v3-auto"`, `.captions.json` written, `0` glued tokens.
  - **Decision `T2` label verification:** Passing explicit picker `language: "en"` on `mls_fr.opus` preserved `transcriptionRequest.language: "en"` while Parakeet auto-detected `detectedLanguage: "fr"` with identical French transcript (`6.38%` WER).
- **Driver-only Speakrs `0.8.1` re-smoke (post-`43c689d` Cargo refresh & `46.0.0-beta.3`):** With no `ai-addons/cuda/` tree and a hostile ambient `LD_LIBRARY_PATH` decoy directory, `setupDiarization({ engine: 'speakrs' })` reached `ready` in `2.96 s` without downloading any CUDA runtime. Guided transcription + diarization on `speakrs-two-speaker-16k.wav` completed in `7.24 s` (`device: "cuda"`, `exclusive_speaker_diarization`, `6` segments); `/proc/<pid>/maps` mapped only `/usr/lib/libcuda.so.620.85.02` (`0` `.so.12`, `0` decoy hits) and `LD_LIBRARY_PATH` was absent from `/proc/<pid>/environ`. Renaming `Speaker 1` → `"Alice C4"` via guarded `update-meeting` persisted byte-identically (`speakerNamesHash`, transcript SHA-256, and audio SHA-256 unchanged) across clean quit and relaunch.

### 5. `H-18` Qwen4 12 GB Hard-Block, Tuned `b13023` CUDA 13.5 Summaries & Chat, ZIP64 Export, and `M-1` Legacy Repair

- **`H-18` 12 GB hard-block & transient cache cleanup:** `getAiAddonStatus({ checkDevice: true })` reported `qwen4-35b-a3b` as `fit.status: "needs_more_memory"` (`fit.blocked: true`, `24 GiB` working memory vs RTX 4070 `12,282 MiB`). `setupSummaryModel({ modelId: 'qwen4-35b-a3b' })` failed closed in `27 ms` with zero `.gguf`/`.download` files created. `clearTransientCaches()` removed a seeded `*.download.hf-download/` directory (`4,096` B) and `*.download` file (`2,048` B) cleanly (`freedBytes: 6144`, `removedCount: 2`).
- **Tuned `b13023` CUDA 13.5 Summaries & Chat (`qwen3.5-9b-q4-k-m`, `7d9c695`):**
  - Fresh setup installed `llama-cpp-b13023-linux-x64-cuda-13.5` + `Qwen3.5-9B-Q4_K_M.gguf` (`5,680,522,464` B) in `122.0 s`.
  - **Summary (`llama-cli`):** Completed in `16.39 s` with exact transcript hash binding. `/proc/<pid>/cmdline` confirmed zero `--no-conversation` flag and `7d9c695` Qwen3.5 sampling (`--ctx-size 32768 --n-gpu-layers -1 --temp 0.1 --no-warmup --single-turn --simple-io --reasoning off --top-p 0.8 --top-k 20 --min-p 0.0 --repeat-penalty 1.0 --presence-penalty 0.0`); `/proc/<pid>/maps` mapped only `b13023` CUDA 13.5 libs + driver `libcuda.so.620.85.02` (`0` `.so.12`, `0` `/opt/cuda`).
  - **Multi-turn Chat (`llama-server`):** Turn 1 (cold start + inference) completed in **`3.15 s`** (`3` verified citations matching recording ID, transcript hash, timestamps, and excerpts; resident VRAM `7,275 MiB`). `/proc/<pid>/cmdline` confirmed `--no-warmup --flash-attn auto --cache-ram 1024 --reasoning off`, and `/proc/<pid>/maps` confirmed `.so.13`-only isolation. Turn 2 (warm follow-up in the same thread, reusing the same `llama-server` PID) completed in **`1.28 s`** (`2.46×` faster, verified citation). Clean quit terminated `llama-server` (`0` leftovers) and released VRAM back to baseline (`7,275 MiB` → `951 MiB` / `898 MiB`).
  - **Portable ZIP64 export:** Exported `10` files (`469,966` B raw / `322,706` B compressed in `13 ms`, excluding `ai-addons`/`whisper-cache`/`search-index`/`tokens`); independent Python `zipfile` check confirmed `testzip()` OK and `10/10` `manifest.json` SHA-256 matches.
- **`M-1` (`314a189`) legacy `b12631` CUDA 12.8 Repair continuity & uninstalled-model CUDA 13 enforcement:**
  - **Phase A (launch with seeded `llama-cpp-b12631-linux-x64-cuda-12.8` + orphaned `ai-addons/cuda/python/` + hardlinked `Qwen3.5-9B-Q4_K_M.gguf`):** `Retired Linux CUDA cleanup` preserved `ai-addons/cuda/python/`; `getAiAddonStatus` reported `summaryRuntimeOutdated: true`, `legacyCudaMajor: 12`, and runtime-only Repair (`677,951,134` B).
  - **Phase B (uninstalled models enforce CUDA 13):** Uninstalled `qwen3.5-4b-q4-k-m` and `gemma-4-e4b` both required the `677,951,134` B CUDA 13.5 `b13023` runtime download rather than reusing the legacy CUDA 12 runtime.
  - **Phase C (live Repair):** Completed in `30.64 s` (runtime-only), installed `llama-cpp-b13023-linux-x64-cuda-13.5`, removed `llama-cpp-b12631-linux-x64-cuda-12.8`, preserved the existing `5.68 GB` GGUF intact (same inode & mtime, zero re-download), cleared `summaryRuntimeOutdated`, and passed a post-Repair `concise` Summary (`13.33 s`, `boundHashMatch: true`).
  - **Phase D (relaunch cleanup):** Next launch logged `Retired Linux CUDA cleanup` with `keptManagedRuntimeForLegacySummaries: false` and removed both `ai-addons/cuda/python` and the empty `ai-addons/cuda` jail.

## Linux x86_64 Omarchy CPU-Only Qualification — H-9 (`2026-12-13`)

Completed autonomous CPU-only qualification on Omarchy Linux (`release/0.5.0` at `3769259`). Host: Omarchy Linux `4.6.1` (`7.3.6-17-omarchy` x86_64, Hyprland/Wayland, PipeWire `1.6.12` with `pipewire-pulse`, **`fuse2`-free** with `libfuse3.so.4` only, Intel Core i5-4308U `2` cores / `4` threads, `7.7 GiB` RAM, Intel Haswell-ULT integrated graphics — **no NVIDIA / CUDA GPU**). Runtime: Electron `46.0.0-beta.3`, Node `26.15.0` (`npm 11.21.3`), Rust `1.100.1`, bundled CPython `3.13.18`, FFmpeg `n8.1.2`, Speakrs `0.8.1`, ONNX Runtime `1.32.0`. Every packaged run used isolated disposable `--user-data-dir`, `HOME`, and `XDG_*` directories (cleaned up afterward), exited cleanly (`0`) via CDP `Browser.close` with zero leftover processes, and left the existing `~/.config/avanevis/recordings/meetings.json` byte-identical (SHA-256 verified before and after) and PipeWire sinks restored to baseline.

### 1. Automated Regression, Audits & Full Installers (`3769259`)

| Gate / Command | Exit | Evidence |
|---|---:|---|
| `npm ci` + Python `3.13.18` `.venv` (`requirements-linux-build.txt` + `requirements-dev.txt`) | `0` | Locked Electron `46.0.0-beta.3` and `29` pinned Linux build/dev Python packages |
| `.venv/bin/python scripts/agents/validate_setup.py` | `0` | `18` canonical skills, links, YAML, commands, and adapters validated |
| `.venv/bin/python scripts/check-build-requirements-closure.py linux` | `0` | `ok requirements-linux-build.txt` |
| `npm audit --omit=dev` & `npm audit --audit-level=high` | `0` | `0` production vulnerabilities; `0` high/critical (`10` moderate dev-only `glob <=14.0.5`) |
| `cargo test --locked` (`native/speakrs-cli`, `native/speakrs-cpu-smoke`) | `0` | `speakrs-cli`: `9` passed (`8` unit + `1` integration); `speakrs-cpu-smoke`: `8` unit passed |
| `npm run test:all` | `0` | `125 s` wall: `97` JS syntax files, **`1,764` JS passed** (`2` skipped, `0` failed), **`1,000` Python passed** (`7` skipped), backend syntax clean |
| `npm run build:linux` | `0` | `323 s` cold build: `AppImage` `268,050,710` B, `pacman` `247,543,525` B, `deb` `203,061,356` B, `latest-linux.yml` `698` B, `speakrs-cli` `89,758,448` B |
| `npm run verify:linux:packaged -- --unpacked --appimage --pacman --deb` | `0` | All `4` layouts verified, including bundled `parakeet-onnx-linux-cpu-v1/f3132fb2...` (`59` files) |
| `node scripts/verify-speakrs-packaging.js` (catalog, `--packaged`, `--check-product-modes`) | `0` | Packaged Speakrs layout OK; CPU and fast modes rejected |
| `env -i PATH=/usr/bin:/bin dist/AvaNevis-Setup-0.4.1.AppImage --appimage-help` | `0` | `static-pie linked` ELF; zero FUSE2 error text on a genuinely `fuse2`-free host |

*(Note: `pip-audit` and `cargo-audit` binaries were not installed on this Omarchy host; both passed with `0` findings on the same pins in CachyOS `H-9` above and hosted CI.)*

### 2. `fuse2`-Free Direct AppImage Launch, `safeStorage` `v11`, `H-16` Idle Network & Cold-Start Baseline

- **True `fuse2`-free AppImage launch:** `pacman -Q fuse2` confirmed `fuse2` is absent (`libfuse3.so.4` only). Launching `dist/AvaNevis-Setup-0.4.1.AppImage` directly (default type2 FUSE invocation, no `--appimage-extract-and-run`) mounted and started cleanly. `getSystemInfo()` reported `app: "0.4.1"`, `electron: "46.0.0-beta.3"`, `python: "3.13.18"`; `getDistributionMode()` reported `direct`; `getUpdateState()` reported `mode: "in-app"`; `#app-footer-sponsors-link` (`"Support AvaNevis"`) rendered visible pointing to `https://github.com/sponsors/AmirArshad`.
- **Electron `46.0.0-beta.3` `safeStorage` on Omarchy Hyprland/Wayland:**
  - Packaged AppImage hook (`AVANEVIS_SAFESTORAGE_SMOKE=1 AVANEVIS_ALLOW_SMOKE_HOOKS=1`): exited `0` (`backend: "gnome_libsecret"`, `encryptionAvailable: true`, `isBasicText: false`, `roundTrip: true`, `ok: true`, `legalNoticesReadable: true`; reported `diarization.supported: false` and `summary.supported: false` with NVIDIA-GPU requirement reasons).
  - `token-migration-smoke.js`: `--password-store=gnome-libsecret` returned `v11` with `protectedByAppPolicy: true`, `roundTrip: true`, and restart `rotation: false`; both `--password-store=basic` (`basic_text`, `v10`) and unreachable D-Bus (`v10`) returned `protectedByAppPolicy: false` (rejected).
- **`H-16` idle network audit (`65 s`, AppImage in-app update mode):** NetLog (`258,270` B) recorded only documented GitHub update endpoints (`github.com` `releases.atom` / `releases/latest` / `releases/tag/v0.4.1` / `latest-linux.yml` and `release-assets.githubusercontent.com`) with **`0` forbidden hits** (`redirector.gvt1.com` / Google / Hunspell / `.bdic`); `Dictionaries/` remained empty (`[]`).
- **Cold-start baseline (`--suite cold-start`, `3` trials on `dist/linux-unpacked/avanevis`):** `devtools_ready_ms` median **`659.02 ms`**, `first_contentful_paint_ms` median **`2,022.50 ms`**, `renderer_interactive_ms` median **`2,402.13 ms`** (`1,973.28–3,643.07 ms`), `app_init_complete_ms` median **`2,587.10 ms`**, idle process-tree RSS median **`762.34 MiB`** (`799,375,360` B, `9` procs). Full table in [V0_5_PERFORMANCE_BASELINE.md](V0_5_PERFORMANCE_BASELINE.md#15-linux-omarchy-cpu-only-baseline-electron-4600-beta3--h-9-2026-12-13).

### 3. No-GPU Fail-Closed Gating, Parakeet v3 CPU `int8`, PipeWire `H-17` & Portable ZIP64 Export

- **Strict no-GPU / CPU-only fail-closed gating (disk-backed isolated profile):**
  - `checkGPU()` reported `{ hasGPU: false, gpuName: null }`; `checkCUDA()` reported `statusCode: "unsupportedPlatform"`.
  - `validateTranscriptionEngine({ engine: 'parakeet', device: 'cuda' })` returned `ok: false` (`PARAKEET_RUNTIME_INVALID`). Explicit `device: 'cuda'` transcription via `finalizeRecordingTranscription` failed closed (`transcriptionStatus: "failed"`, `PARAKEET_SELECTION_UNAVAILABLE`) with zero CPU fallback.
  - Speakrs (`diarization`) and Summaries & Chat (`summary`) both reported `supported: false` with explicit NVIDIA GPU requirement messages; `setupSummaryModel` rejected fail-closed (`"Summaries & Chat on Linux need an NVIDIA GPU (x86_64, Turing or newer) with a driver that supports CUDA 13. CPU and cloud modes are not supported. nvidia-smi was not found. Install the NVIDIA driver."`).
- **Parakeet v3 CPU `int8` (`parakeet-onnx-linux-cpu-v1`) on 2C/4T Haswell CPU:**
  - Explicit setup completed in **`23.75 s`** (`status: "ready"`, `device: "cpu"`), reusing the bundled base runtime with **`0` runtime files written to `userData`**.
  - Transcribed `tests/fixtures/speakrs-two-speaker-16k.wav` (`14.22 s`, `language: "auto"`) in **`11.28 s`** E2E including model load (**`RTF 0.793`**, faster than real time on a 2C/4T laptop CPU): `status: "completed"`, `engine: "parakeet"`, `device: "cpu"`, `computeType: "int8"`, `detectedLanguage: "en"`, `languageSource: "parakeet-v3-auto"`, `5` `.captions.json` cues, `0` glued tokens, and audio hash unchanged.
- **PipeWire (`echo-cancel-source` + ALSA), `Test mic` & `H-17` live mute + vanished-monitor degradation:**
  - `getAudioDevices()` enumerated opaque PipeWire string IDs (`pulse-source:echo-cancel-source`, `pulse-source:alsa_input...`, `pulse-monitor:alsa_output...monitor`).
  - `Test mic` auto-selected `pulse-source:echo-cancel-source`, transitioned `Requesting microphone access…` → `Listening · Default` (`477 ms`) → `Audio detected · Default` (`1,087 ms`), stayed continuously active past `4 s` with **`0 px` layout shift** on `#mic-select` and `#mic-preflight-btn`, and tore down cleanly on click.
  - `H-17` live mute (`mic-and-desktop` with temporary PipeWire null sink + 440 Hz tone): `--track-label-width` resolved to `144px`; `#mic-mute-btn` and `#desktop-mute-btn` rendered `144×32 px` (`0` clipping); mid-recording `Page.reload()` re-hydrated `mutedSources: { mic: false, desktop: true }` (`aria-pressed="true"`, `icon-muted` visible); saved `198,727` B Opus (`16.078 s`), with PCM analysis confirming exact digital silence **`-180.00 dBFS`** when both sources were muted.
  - `H-17` vanished-monitor degradation: unloading the temporary PipeWire null sink mid-recording triggered `DESKTOP_MONITOR_VANISHED` in **`75 ms`** (`451 ms` in initial run), set `desktopDegraded: true`, rejected desktop mute fail-closed (`RECORDING_SOURCE_UNAVAILABLE`), allowed mic mute (`micMuteOk: true`), and saved `79,911` B Opus cleanly.
- **Storage, History FTS5 search, Settings UI & Portable ZIP64 export:** `clearTransientCaches()` removed seeded `*.download.hf-download/` + `*.download` (`freedBytes: 6144`, `removedCount: 2`); FTS5 `searchHistory({ query: 'design review' })` matched the newly transcribed recording (`1` hit); Settings rendered Parakeet v3 copy with zero Whisper pickers and `#import-audio-button` present; Portable ZIP64 export (`createStorageExportService` against the populated profile) archived `10` files (`996,004` B), with independent Python `zipfile` confirming `testzip()` clean (`bad: null`) and `10/10` `manifest.json` SHA-256 matches (`0` mismatches).
- **Out of scope on this CPU-only host:** CUDA 13 Parakeet `fp32`, driver-only Speakrs `0.8.1` inference, and CUDA 13.5 `llama.cpp b13023` Summaries & Chat (all covered by CachyOS RTX 4070 `H-9` above).

## Windows x64 Final Qualification — H-9 (`2026-12-13`)

Completed all RTX 4070 Windows x64 `H-9` gates on `release/0.5.0` at `b83d04a` (post-`46.0.0-beta.3`, `H-15`, `781e9ac`, `H-17`, `H-18`, `7d9c695`, `314a189`, `b55a373`/`5467cc9`, `43c689d`, `d28b83a`, `406c2a3`, `0004954`, `b83d04a`), followed by adversarial review hardening (Windows `MAX_PATH` DLL preflight & WinError 206 diagnostics, single-scan parallel cancellable Parakeet admission, colliding mic label disambiguation, and compact Windows benchmark workspaces). Host: Windows 11 Pro x64 (`10.0.26300`), AMD Ryzen 7 9850X3D (`8C/16T`, `32 GiB` RAM), NVIDIA GeForce RTX 4070 (`12,282 MiB` VRAM, driver `621.47`, CUDA `13.5` Toolkit, no system cuDNN 9), Node `v22.15.0`, Rust `1.100.1` (`x86_64-pc-windows-msvc`), bundled CPython `3.13.18+20261208`, FFmpeg `8.1.2-essentials_build`, Speakrs `0.8.1`, ONNX Runtime `1.32.0`, `llama.cpp b13023`, Electron `46.0.0-beta.3` (Chromium `160.0.8195.20`, Node `26.15.0`). Every packaged run used isolated disposable `--user-data-dir` profiles (deleted afterward), exited cleanly (`0`) with zero leftover processes, and left the real `%APPDATA%\AvaNevis` profile untouched (file count `3,935`, exact total bytes, and `recordings/meetings.json` SHA-256 verified identical before and after every slice).

### 1. Dependency Sync, Supply-Chain Audits, Automated Suite, Direct NSIS & `L-3` Trims

| Gate / Command | Exit | Evidence |
|---|---:|---|
| `npm ci` + `.venv` sync (`requirements-windows-build.txt`) | `0` | Locked Electron `46.0.0-beta.3` and post-`43c689d` Windows Python pins |
| `scripts/check-build-requirements-closure.py windows` | `0` | `ok requirements-windows-build.txt` |
| `npm audit --omit=dev` & `npm audit --audit-level=high` | `0` | `0` production vulnerabilities; `0` high/critical (`10` moderate dev-only `glob <=14.0.5`) |
| `pip-audit` (`.venv` & `requirements-windows-build.txt`) | `0` | `0` vulnerabilities |
| `cargo test --locked` & `cargo audit --deny warnings` (`1.100.1`) | `0` | `speakrs-cli`: `10` passed (`127` crates, `0` advisories); `speakrs-cpu-smoke`: `9` passed (`72` crates, `0` advisories) |
| `py -3.13 scripts/agents/validate_setup.py` + unit tests | `0` | `18` skills valid; `15` passed, `2` skipped |
| `npm run test:all` (pre-hardening & post-hardening) | `0` | Pre-hardening: `1,760` JS passed (`14` skipped) + `1,001` Python passed (`6` skipped) in `59.48 s`; post-hardening integrated head: **`1,763` JS passed (`14` skipped) + `1,002` Python passed (`6` skipped)** |
| `npm run build:dir` + `verify-windows-python-trim.js` (`--prepared` & unpacked) | `0` | `L-3` Stage 1 removed **`67` paths / `120,422,475` B** (`114.84 MiB`: `39` `.pdb` `81.74 MB`, `16` site-packages `tests/` `15.24 MB`, stdlib GUI/dev `10.67 MB`, Tcl/Tk `6.93 MB` + `3.49 MB`, headers/libs `2.36 MB`); repeat `prepare-build` removed **`0`** bytes with identical `resource-manifest.json` SHA-256 (`0e5d660f...`) |
| `npm run build` (NSIS) + post-build verifiers | `0` | `dist/win-unpacked/`: **`716,959,862` B** (`3,582` files); `dist/AvaNevis-Setup-0.4.1.exe`: **`203,681,045` B** (`-68,507,898` B / `-25.17%` vs §1.3 A `272,188,943` B; SHA-256 `a518fb9b208cc57c316d981ea7ba356222354628c7db274337cc43a5c123100f`); `verify-parakeet-base-runtime.js` verified `59/59` files (`bef26e4c...`); `verify-speakrs-packaging.js --packaged` passed |
| Packaged Python import & `.pyc` staleness probe (`-B -s -v`) | `0` | Python `3.13.18`, `ORT_RUNNING_UNIT_TESTS` `'0' → '1'` on `import transcription`, `onnxruntime 1.32.0`, `sqlite3`/`ssl`/`ctypes`/`numpy`/`soxr`/`pyaudiowpatch` OK, retired `faster_whisper`/`ctranslate2`/`mlx_whisper`/`torch` absent; **`0` stale / `0` bad magic / `146/146` `.pyc` loaded**; 5-run median import `meeting_manager` **`91.22 ms`**, `onnxruntime+numpy+soxr+pyaudiowpatch` **`153.62 ms`** (supports deferring Windows `.pyc` work to `v0.5.1`) |

### 2. Store MSIX (`S1-A` CUDA 13.5), Store-Mode Runtime, `safeStorage` & `H-16` Idle Network

- **Store MSIX build & verifiers (`--test-identity --skip-prepare-build`):** Staged SHA-256-verified `llama-b13023-bin-win-cuda-13.5-x64.zip` (`27` files) and `11` non-NVIDIA `cp313` x64 wheels from `build/parakeet/windows-cuda.lock.json`. `parakeetTrim` removed **`301` paths / `20,332,461` B** (`79` test dirs `17,093,590` B, `1` TensorRT DLL `910,648` B, `221` headers/stubs/libs `2,328,223` B). `dist/msix/win-unpacked/`: **`1,287,003,050` B** (`5,300` files); `dist/msix/AvaNevis-Store-0.4.1-x64.msix`: **`690,537,855` B** (`5,353` zip entries, **`-200,733,681` B / `-22.52%`** vs §1.3 A `891,271,536` B; SHA-256 `72b129215be0c7dbaab125adcd4fe3eb1babd88d7547068b5cbfc5495780318c`). Both `npm run verify:msix -- --unpacked` and `--msix --allow-test-identity` passed (`llamaCudaMajor: 13`, `parakeetFiles: 1,751`, `45` visual assets, Speakrs integrity OK, `0` pip / `0` NVIDIA payloads).
- **Store-mode runtime checks (`dist/msix/win-unpacked/AvaNevis.exe`, isolated profile):** Confirmed `distributionMode: "store"`, `allowsSelfUpdate: false`, `allowsRuntimeCodeDownload: false`, and `#app-footer-sponsors-link` hidden (`H-12`). Cold-cache GPU preflight detected RTX 4070 + driver `621.47` + CUDA `13.5` Toolkit: **Summaries & Chat** `ready` (`source: "system_cuda_13"`, bundled non-NVIDIA `llama-cli.exe` `b13023` verified `CUDA0: NVIDIA GeForce RTX 4070` directly against host CUDA 13.5), **Speaker ID** `ready` (`source: "driver"`, token-free), **Parakeet GPU** fail-closed (`MISSING_CUDNN_9`) with official NVIDIA link and working `#recheck-system-cuda-btn`. **Parakeet CPU `int8`** model-only consent declined cleanly (`0` download), then accepted (`672.9 MB` model + VAD in `15.5 s`, zero runtime code downloads) and transcribed `speakrs-two-speaker-16k.wav` in `7.7 s` (`en`, `5` word-precision cues).
- **Electron `46.0.0-beta.3` Windows DPAPI `safeStorage`:** `isAsyncEncryptionAvailable() === true`, immediate encrypt/decrypt and cross-restart round-trip passed (`shouldReEncrypt: false`).
- **`H-16` 5+ minute idle network audits & spellcheck:**
  - **Direct (`dist/win-unpacked/AvaNevis.exe`, `319.8 s` wall / `317.8 s` idle):** NetLog + PID-filtered `Get-NetTCPConnection` recorded only documented GitHub Releases updater requests (`github.com`, `release-assets.githubusercontent.com`); **zero** `redirector.gvt1.com`, Google, or Hunspell dictionary traffic.
  - **Store (`dist/msix/win-unpacked/AvaNevis.exe`, `324.0 s` wall / `322.8 s` idle):** **Zero** external hosts, **zero** outbound URLs, **zero** TCP/SSL connections.
  - **Spellcheck:** Profile `Preferences` confirmed `browser.enable_spellchecking: false`, `dictionaries: []`, `use_spelling_service: false`, and `webPreferences.spellcheck: false`.

### 3. Direct RTX 4070 AI Smokes: Parakeet v3, Speakrs `0.8.1`, `H-18` / `b13023` Summaries & Chat, NTFS & ZIP64

- **Parakeet v3 CPU `int8` & Managed CUDA 13 `fp32` (`parakeet-onnx-win-cuda-v1`, lock `df6b1976...`, `18` wheels):**
  - CPU `int8` consent decline left `0` files; accept completed in `12.41 s`. CUDA 13 setup cancel left `#parakeet-operation-error` hidden; retry completed with `H-15` parallel hashing (`3,381` files, `0` Windows lock errors); Repair completed in `82.85 s`.
  - **DLL load origin & `7d9c695` ORT tuning:** Real `onnxruntime-gpu 1.32.0` + `onnx-asr 0.12.0` `load_vad('silero', ...)` + `load_model(...)` with `CUDAExecutionProvider` options (`kSameAsRequested`, `HEURISTIC`, `do_copy_in_default_stream: 1`) loaded **`16/16` CUDA 13 / cuDNN 9 / ORT CUDA DLLs exclusively from the managed `userData\ai-addons\runtimes\parakeet\...` tree** (`0` host Toolkit DLLs).
  - **Fail-closed GPU admission (`CUDA_VISIBLE_DEVICES=-1`):** Returned `PARAKEET_GPU_UNAVAILABLE` with `fellBackToCpu: false`.
  - **Real human speech, Decision `T2` & silence:** `jfk.wav` (`11.00 s` real human `en`) achieved **`0.00%` WER** on both CPU `int8` (`2.96 s`, RTF `0.269`) and CUDA 13 `fp32` (`4.37 s`, RTF `0.397`); LibriVox `mls_fr_16k.wav` (`16.49 s` real human `fr`) achieved **`6.67%` WER** on CPU `int8` (`2.90 s`, RTF `0.176`) with **Decision `T2`** (`en → fr` auto-detected while preserving `transcriptionRequest.language: "en"`) and **`0.00%` WER** on CUDA 13 `fp32` (`4.51 s`, RTF `0.273`); `5.00 s` pure silence produced empty transcript (`0` cues) in both modes.
- **Speakrs `0.8.1` driver-only CUDA:** Setup cancel (`canceled: true`) and mid-job cancel both produced **zero** false `"Speaker diarization failed."` banners. Retry completed in `3.06 s` (zero `ai-addons/cuda` dir). Guided diarization on `speakrs-two-speaker-16k.wav` produced `6` segments (`11.58 s`); renaming `Speaker 1 → Alice` and transcript SHA-256 persisted across clean restart.
- **`H-18` Qwen4 block & tuned `b13023` CUDA 13.5 Summaries & Chat:** `qwen4-35b-a3b` failed closed in `58 ms` (`needs_more_memory`, `0` files written on `12 GB` RTX 4070). `qwen3.5-9b-q4-k-m` completed setup (`129.21 s`), Repair + validation (`23.28 s`), CLI summary (`22.62 s`, sidecars bound to transcript + speaker hashes), recording-scoped cited Chat Turn 1 (`10,733 ms`, verified `[E1]` citation), warm follow-up Turn 2 (**`1,098 ms`**, **`9.78×`** reuse on same `llama-server.exe` PID), and general Chat (`529 ms`). `Win32_Process` inspection confirmed `--no-warmup --flash-attn auto --cache-ram 1024 --reasoning off` (plus `cache_prompt: true` in `qa_runner.py`). Switching back to CLI summary and quitting released `llama-server.exe` cleanly (`0` leftover processes).
- **NTFS `clear-transient-caches` & Portable ZIP64 Export:** Pass 1 removed seeded `probe.download.hf-download` (`freedBytes: 4096`, `removedCount: 1`), kept `keep.txt` and all installed models intact; Pass 2 returned `0` bytes / `0` errors. ZIP64 export archived `48` files (`4,404,558` B raw → `3,002,629` B zip) in `128 ms`; independent Python `zipfile.testzip()` returned `None`, **`48/48` (`100%`)** `manifest.json` SHA-256s matched, and `0` excluded paths appeared.

### 4. `H-17` Live WASAPI Mute, UI/UX Polish, Composite `v0.4.1 → v0.5.0` Upgrade & Baseline

- **`H-17` live WASAPI mute & discard:** `pytest tests/python/test_recorder_mute_gate.py` passed (`11/11`, Windows test `1/1`). Live packaged `mic-and-desktop` recording (USB webcam WASAPI + VB-Audio loopback fed 440 Hz sine) verified `--track-label-width: 144px` (`144×32 px`, `0` clipping), SVG slash icons, zero levels while muted, mid-recording `Page.reload()` re-hydration (`mutedSources: { mic: true, desktop: true }`), and decoded Opus (`18.091 s`) dropping from `-9.38` to `-22.30 dBFS` unmuted to **`-180.00 dBFS` (`peak: 0`)** digital silence while both-muted. `desktop-only` Case A (silent hardware Realtek loopback, zero WASAPI callbacks) failed closed adding `0` recordings; Case B (active 440 Hz playback muted on VB-Audio loopback) saved `6.505 s` Opus with `-180.00 dBFS` muted silence. Discard returned to `idle` with `0` History or queue items added.
- **`781e9ac` + `b55a373`/`5467cc9` + `d28b83a` UI/UX polish & `H-12` Sponsors:** Default mic auto-selected cleanly (`10` inputs, `0` output leaks) and explicit mic choice persisted across restart; 15-second continuous `Test mic` measured **`0.0 px` layout shift**; Settings showed `GPU Acceleration | CUDA 13 Ready`, single-engine Parakeet v3 copy (`0` Whisper pickers), and `11` Summaries & Chat models (`24 px` `Details`, collapsed 4-model memory-restricted group); Chat Copy preserved paragraphs/code newlines with `0` `"Snippet"` leak; narrow `780×860` drawer scrim, `.chat-main.inert = true`, `Escape`, and tab-switch teardown all passed; Direct `#app-footer-sponsors-link` pointed to `https://github.com/sponsors/AmirArshad`.
- **Composite `v0.4.1 → v0.5.0` upgrade (`b9173` & `b12631` Repair continuity):** Synthetic disposable profiles preserved historical Whisper audio/transcript SHA-256s and speaker names across two launches, reset Pyannote to unconfigured Speakrs and removed all `5/5` legacy trees + dummy DPAPI token, removed old managed Windows CUDA 12, kept shared HF Whisper cache untouched until explicit `removeRetiredWhisperCache` (`freedBytes: 4096`), detected & explicitly removed Parakeet v2, flagged legacy `b9173`/`b12631` installs as `runtimeOutdated: true` (`legacyCudaMajor: 12`) while enforcing CUDA 13 for uninstalled models, and passed live Repair to `b13023` CUDA 13.5 in **`27.37 s`** (`b9173`) and **`26.07 s`** (`b12631`) without re-downloading the `2.74 GB` GGUF.
- **Windows 11 RTX 4070 baseline & `MAX_PATH` finding:** Full `--suite all --modes cpu,cuda --trials 3` passed (`V0_5_PERFORMANCE_BASELINE.md` §16: cold start `2,208.85 ms`, `5m` CPU `int8` E2E **`14.55 s` / `21.00×`**, cold `5m` CUDA 13 `fp32` E2E **`37.52 s` / `8.04×`**). Diagnosed and hardened Win32 Error `206` (`ERROR_FILENAME_EXCED_RANGE`) when deeply nested `--output-dir` pushed `cudnn_engines_runtime_compiled64_9.dll` to `255–259` chars, and fixed serial/duplicate admission scans + cancellation propagation after adversarial review.

## Windows qualification follow-up (2026-12-13)

Windows 11 Pro x64, RTX 4070, driver `621.47`, Toolkit `13.5`. Base `9a21b63` plus the app-local CRT fix below. Both packages still carry the pre-cut version. Gate A2 approves Electron `46.0.0-beta.3` for Direct and Microsoft Store at `v0.5.0`. The earlier RTX results above describe the previous artifacts.

| Rebuilt artifact | Bytes | SHA-256 |
|---|---:|---|
| Direct NSIS `0.4.1` unsigned | 203,879,412 | `9A84C5E559D59E7E766DAF8634A1E817685BBE59395D7B13B4199A257CB4E8AA` |
| Test MSIX `0.4.1.0` unsigned | 691,079,083 | `41C781CBF066A910F9B1ACA30659940ADEF865E308878D0C318F1D74B3373E6C` |
| Test MSIX scratch copy signed with SHA-256 | 690,939,626 | `AAC352CB0D4E49A7B3106C757EC005A28565861F919783CF40BA5FCB7D5157FF` |

**S-1 · Static imports and MS-5.** Recursive normal and delay import inspection found missing app-local VC runtimes for Speakrs, Python ONNX Runtime and Store llama.cpp. After rebuilding, Direct had 7 roots and 190 import edges (15 app-local, 84 API sets, 91 System32). Store had 30 roots and 602 edges (128 app-local, 1 Parakeet sibling, 312 API sets, 155 System32, 6 system Toolkit imports of `cublas64_13.dll` or `cublasLt64_13.dll`). No parser errors or unresolved VC imports remained. Both packaged Python processes imported ONNX Runtime 1.32.0 and loaded all four CRT DLLs from their Python directories (file version `14.44.35211.0`). System32 availability was checked on this host only. Static imports cannot establish dynamic GPU loads or clean-host acceptance.

Adding ONNX Runtime Python extensions (`.pyd`) to the audit gave 8 Direct roots / 212 edges and 32 Store roots / 646 edges, again with no unresolved imports on this host. After review, the revised Store hook passed on scratch copies of real runtime files in both flat and `extract/` layouts. The copied DLLs matched the audited flat build byte for byte. The updated verifier passed on the unpacked tree and both test archives.

Store detection returned `parakeetGpu.ready=false` / `MISSING_CUDNN_9`. Install system cuDNN 9 for CUDA 13 and repeat cold preflight and Re-check, fixture, real speech and silence with `fp32`, recording loaded DLL origins and network activity.

**S-2 · MS-6 and MS-8.** Unpacked and archive verifiers passed. Unsigned/signed entry counts were 5,357/5,359. The signed archive had 45 verified visual assets, 3,388 Python files, 30 llama.cpp files and 1,751 Parakeet files. All eight app-local CRT copies matched unpacked bytes. SignTool signing succeeded but `verify /pa /v` exited 1 (untrusted chain). No sideload or AppX session ran. WACK required elevation before startup, so zero certification checks ran. Partner Center identity remained unset. Verify the exact submission package separately.

**S-3 · Clean guest.** No accessible Windows 11 CPU-only guest. Seven installer wiring tests passed. Both guest workflows, including notification, Settings uninstall, both shortcuts, toast registration and three CPU benchmark trials, remain open. See [Windows steps 5–7](V0_5_WINDOWS.md#5-upgrade-and-remove-direct).

**Regression checks.** The initial suite exposed a 30 ms race in a History Chat cancellation test. Waiting for the second runner callback fixed it. The final `npm run test:all` passed (JavaScript 1,764 passed / 14 skipped, Python 1,002 passed / 6 skipped, both syntax checks passed). Setup validation and 10 setup unit tests passed.

## Store CPU Sandbox retest (2026-12-14)

Windows 11 Enterprise x64 build 26100, 8 GiB Sandbox configuration, remote display only, no NVIDIA driver or CUDA path. Trust was confined to the disposable guest. The previous signed test MSIX launched via AppsFolder with virtualized roaming data, Store-managed updates, hidden Support and no GPU setup. Over 305 seconds of idle sampling, zero app-owned TCP/UDP endpoints were observed. The trace did not establish complete packet attribution. Declining model setup left it uninstalled. Accepting failed with `PARAKEET_RUNTIME_INVALID`. A copied interpreter could not load packaged `_ctypes` even in package context, while in-package Python passed the CPU probe.

Rebuilt test identity `0.4.1.0` with an in-package isolated launcher (signed 693,868,098 bytes, SHA-256 `40CAB998F342D45021C24D6106EE4C188C2014690A5E6CE03238741986D10A20`). Both unpacked and signed archive checks passed. After reinstall in the same Sandbox, setup via renderer IPC reached Ready. Import and Parakeet CPU `int8` transcription completed for the 14.2245 s two-speaker fixture. Playback advanced 1.180721 s. After rebuilding the index, a transcript query matched the correct recording. ZIP64 export passed CRC validation (123,574 bytes, seven entries including audio and Markdown). Removal left zero registrations, Start entries or processes and no package profile.

Repeat cold consent, idle traffic and automatic indexing on a fresh guest with the final package. This run used a local debugging session for interaction. It did not test Store GPU, WACK, production identity, interactive Direct cleanup or the three-trial CPU baseline.

## Direct Windows Sandbox retest (2026-12-14)

Windows 11 Enterprise x64 build 26100, remote display only, no NVIDIA driver or CUDA path. The unsigned pre-cut NSIS installer matched SHA-256 `9A84C5E559D59E7E766DAF8634A1E817685BBE59395D7B13B4199A257CB4E8AA`. Interactive per-user installation and first launch succeeded. Parakeet v3 CPU `int8` setup and transcription of the two-speaker WAV completed. Settings → Apps prompted for the running app to close. Retrying after exit completed removal and retained guest user data.

First launch created only the descriptive shortcut. A supplementary silent reinstall exercised notification registration. A test notification from the installed renderer reported `shown`. Both `AvaNevis.lnk` and `AvaNevis Audio Recorder & Transcriber.lnk` and HKCU toast CLSID `{A7E2C4F1-9B83-4D2E-8F61-1C0A9E5B7D33}` were present before uninstall. After stopping the test processes and uninstalling interactively through Settings → Apps, both links, the CLSID, executable and uninstall entry were absent, with zero app processes. This verifies notification registration and cleanup. The guest had no microphone, so a live recording reminder was not exercised.

## Windows History index checks for v0.5.1 (2026-12-15)

Windows 11 Pro x64 build 26300, NTFS on NVMe (4 KiB clusters), Node 22.15.0, Python 3.13.17, code at `70dd566`. Defender real-time protection stayed on. An EICAR probe in the test folder was blocked, so the folder was not excluded. The real `history-search-service.js`, `search/cli.py` and `history_index.py` ran against a synthetic profile of 1,000 recordings (3,335 files, 49,404 passages). The packaged app and its UI were not used.

**Search latency and main-thread blocking: passed.** The service made zero synchronous file calls in every phase.

| Measurement | Result |
|---|---|
| First index build | 8,298.7 ms (one run) |
| Rebuild on the same files | 1,108.6 ms (one run) |
| Sync with no changes | p50 15.8 ms, max 121.0 ms (n=20) |
| Search, new query | p50 105.0 ms, max 113.0 ms (n=20) |
| Search, cached query | p50 16.3 ms, max 18.8 ms (n=20) |
| Longest main-thread block | 9.1 ms, or 23.0 ms while Defender scanned the same folder |
| Control: the same scan done synchronously | 18.4–22.2 ms block on every scan (n=15) |

The first build was about seven times slower than a rebuild. Defender's first scan of new files is the likely cause, but it was not isolated.

**NTFS timestamps: passed, with one gap.** Writes shared a modified time for at most 1.4 ms, well inside the 25 ms racy-mtime guard. All 40 same-size in-place edits were found by the next sync. `os.scandir()` reports `st_ino` as `0` on Windows, so the inode adds nothing to the Python fingerprint there, and `st_ctime` is the creation time. An in-place edit that keeps both the size and the modified time is therefore missed by every later sync until the index is rebuilt. AvaNevis replaces files atomically, which was detected even with the modified time restored. Only an outside tool that preserves timestamps can cause the gap.

**Sharing violations: passed, with one gap.** A second process held real `FILE_SHARE_NONE` handles on a transcript, a captions file and a summary. Each sync finished without an error, cached no fingerprint, and the next sync after release indexed the new text. While its transcript was locked, a recording lost almost all of its passages (1 left of 156), so it could drop out of search until then. Rebuild succeeded when another process held the index up to about 250 ms past the swap. It failed at about 350 ms, beyond the 380 ms retry budget, with a raw `PermissionError`, and with `disk I/O error` when the index was locked exclusively. Failed rebuilds left no temporary files and the next rebuild worked. Those two errors are not mapped to the "History index is busy" message.

**Follow-up (2026-12-15): both gaps are fixed.** Same machine, Python 3.14.11. Sync now also reads the NTFS change time. It found 200 of 200 in-place edits that kept the size and the modified time, and a sync with no changes over the same 3,335 files went from a p50 of about 8 ms to about 12 ms (n=60, sync function only, without starting Python). Rebuild now reports "History index is busy" when a real handle still holds the index after the last retry, whether the handle is exclusive or only blocks deletion. Denied permissions and disk errors keep their own message.

## macOS Apple Silicon v0.5.1 smoke (2026-12-17)

Host: macOS `26.7.3`, Apple M4 Pro, 48 GB. All runs used throwaway profiles.

**Signed build.** The hosted dry run [50024263742](https://github.com/AmirArshad/ava-nevis/actions/runs/50024263742)
at `ddcda44` passed on Windows, macOS and Linux. `codesign`, `stapler` and `spctl` (Notarized Developer ID)
passed for its DMG and app, and `scripts/verify-macos-packaged-app.sh` passed with
`AVANEVIS_REQUIRE_SIGNED_RELEASE=1`.

The later run [50034141553](https://github.com/AmirArshad/ava-nevis/actions/runs/50034141553) at `161fc6a` also
built all three platforms, and the same signature, notarization and packaging checks passed
(DMG SHA-256 `98481a38d8746b4cd70bf207e081c90744db2a9467df36a33c713c4e872392ef`). Its first macOS job was dropped
because GitHub had no free macOS runner; the rerun passed.

| Check on the signed `ddcda44` app | Result |
|---|---|
| Fresh profile: first-launch setup, Parakeet and Speaker Identification | Ready in 52.5 s and 18.5 s |
| Live microphone meter; System Audio selected by default | Pass |
| Record, stop, transcribe | Started in 2.1 s, stopped in 457 ms |
| Two-speaker import | Correct in 3.0 s |

| Check on the signed `161fc6a` app, Qwen3.5 9B | Result |
|---|---|
| Summaries & Chat Repair with the runtime missing | Ready in 17.6 s |
| Untimed summary in History | Complete in 109.6 s, no invented times |
| Model killed before a Chat answer starts | Restarts and answers |
| Model killed during a Chat answer | Says the model quit and to ask again |
| Missing microphone | Reported as not found, not as a denied permission |
| `llama-cli` fallback with the packaged backend | 3 of 3 complete (1 retried) |

| Check on earlier local `0.5.1` builds (packaged and development) | Result |
|---|---|
| Skipping setup; cancelling a download; reloading the window during one | Pass |
| Audio-only recording, then transcribing it later | Pass |
| Discard, quit and force-quit recovery | Pass |
| English and German transcription; mute and gap handling | Pass |
| Playback, search, five export formats, banners, Repair | Pass |
| Summaries & Chat new install on `b13171` Metal | Ready in 76.7 s |
| Summaries & Chat Repair from `v0.5.0` | 13.4 s, model reused, old runtime removed |
| Summary cancel, quit, model switch and removal, `kill -9` recovery, damaged-install Repair | Pass |
| Long summaries | [50 of 50 complete](V0_5_1_RUNTIME_UPGRADES.md#macos-metal-b13171-apple-m4-pro-48-gb-2026-12-17) |

The smoke found and fixed: a misleading permission message when the selected microphone is unplugged
(`510b79b`), Chat accepting a cut-off answer or reporting a crash as a user stop (`a751095`, `ddcda44`),
System Audio not selected on new profiles (`d1cbdf3`), invented timestamps in untimed summaries (`d468c16`),
malformed `llama-cli` output saved as a summary (`beef478`) and an unconstrained `llama-cli` fallback (`161fc6a`).

**Recheck at `3fe48f2`.** `npm run test:all` passed (2,034 JS and 1,096 Python tests). The hosted macOS job for
this commit was cancelled without getting a runner, so these checks used local builds. The table below is from an
**unsigned** (ad-hoc signed) build.

The main checks were then repeated on a local build signed with the Developer ID certificate (same app code). Its
signature is valid with a secure timestamp, and `scripts/verify-macos-packaged-app.sh` passed. First-launch setup from the
`avanevis` copies (47.8 s and 16.8 s), the two-speaker import, recording, a Qwen3.5 4B summary, the model crash message
and the temp-folder cleanup all passed.

**Notarized build.** A local release build of `3fe48f2` was then signed, notarized by Apple and stapled. The strict
`scripts/verify-macos-installer.sh` run passed, and Gatekeeper accepts the DMG and the app as `Notarized Developer ID`
(DMG SHA-256 `881083cd447cdb861a0ccc3cfcf69f86e8b2c3d06157499a6e205306e51ed9bb`). The app copied from that DMG passed
first-launch setup (44.2 s and 17.2 s), the two-speaker import and a recording. Later code changes, starting with
`6cf15a7`, are not in this build.

| Check on the unsigned `3fe48f2` app | Result |
|---|---|
| Fresh profile: Parakeet and Speaker Identification | Ready in 44.8 s and 16.8 s; every model file came from the `avanevis` copies |
| Parakeet installed by the published `v0.5.0` | Opens as Ready without Repair and transcribes |
| Parakeet Repair with the matching model | 1.7 s, same model file kept, no download |
| Two-speaker import (two distinct synthetic voices) | 2 speakers in 2.2 s |
| Microphone and System Audio: record, stop, transcribe | Started in 1.1 s, stopped in 456 ms |
| Summaries & Chat Repair, then a short Qwen3.5 4B summary | Model kept; complete in 13.4 s |
| Model killed during a summary | Plain pop-up message; the saved summary stays |
| Quit during a summary, then relaunch | Leftover temp folder removed; a newer folder is kept |
| Real buttons in the close dialogs, idle and recording | Cancel, minimize and keep recording work; Stop and Quit saves the recording |

- `tests/fixtures/speakrs-two-speaker-16k.wav` gives one speaker on macOS. The `v0.5.0` binary gives the same result, so
  it is not a regression. Short words at a speaker change can be lost or given to the wrong speaker, as in `161fc6a`.
- The menu-bar icon is visible on a dark background. On a crowded menu bar beside the notch, macOS can hide the wider
  **REC** item during a recording. The icon code is the same as in `v0.5.0`.

Signed off by the maintainer on 2026-12-17: the menu-bar icon on a light background, choosing files in the native
Open and Save panels, and the first-time permission prompts.
Not run: VoiceOver, a download failing while offline, switching AirPods mid-recording, and an in-app update from `v0.5.0`.

### macOS Electron `46.0.0-beta.5` follow-up smoke (`2026-12-17`, `4e44cb17` / `a0d46084`)

Slim packaged re-check on Apple Silicon (`macOS 26.7`) after the pre-release dependency pass (`Electron 46.0.0-beta.5`,
`marked 18.4.2`, `PyYAML 6.0.5`, `tqdm 4.70.2`), using a throwaway `--user-data-dir` profile and `ELECTRON_RUN_AS_NODE`
cleared (`dist/notarized-3fe48f2` untouched):

- **Build & verifier:** `AVANEVIS_SKIP_DIST_CLEAN=1 npm run build:mac:dir` (`dist/mac-arm64/AvaNevis.app`, `975 MB`) and
  `npm run verify:mac:packaged` passed (ad-hoc deep strict codesign valid, bundled Python `3.14.11` with `PyYAML 6.0.5`
  and `tqdm 4.70.2`, `1,611` unchecked-hash `.pyc` files, arm64 `ffmpeg n8.1.2`, `audiocapture-helper`, `speakrs-cli`,
  and `parakeet-mlx-metal-v1` base runtime `6,717` files verified).
- **Launch & console:** Packaged app opened cleanly (`app: 0.5.1`, `electron: 46.0.0-beta.5`, `python: 3.14.11`,
  `ffmpeg: n8.1.2`) with 0 renderer console errors/exceptions and no unexpected app stderr.
- **Menu-bar icon:** `createTray()` initialized cleanly with zero tray warnings/errors; bundled `iconTemplate.png` and
  `iconRecording.png` present in `Contents/Resources`.
- **Record & transcribe:** 2.5 s mic-only recording (`MacBook Pro Microphone`) saved and verified as Opus (`37,962`
  bytes); Parakeet v3 MLX setup (`parakeet-mlx-metal-v1`, `metal`, `parakeet-tdt-0.6b-v3`) and
  `finalizeRecordingTranscription` (`2.16 s`, `transcriptionStatus: completed`, transcript `.md` written on disk) passed.
- **Clean quit & cleanup:** `SIGTERM` exited cleanly with code `0`, 0 leftover packaged processes, and the throwaway
  `--user-data-dir` was deleted.

Not re-run in this follow-up: Developer ID signing/notarization, Speakrs, Summaries & Chat, and `npm run test:all`.

## Windows x64 v0.5.1 smoke (2026-12-17)

Host: Windows 11 x64, RTX 4070 12 GB, plus clean Windows Sandbox guests without an NVIDIA GPU. Every host run
used a throwaway profile and an app extracted from a hosted installer build. Installers ran only in the Sandbox.
Several fixes landed during the smoke, so each table names the build it used.

| Build | Run | Installer SHA-256 | Used for |
|---|---|---|---|
| `ac0a76e` | [50054923766](https://github.com/AmirArshad/ava-nevis/actions/runs/50054923766) | `4e7ed7505dd4c81269e509222899e915eb3b2e3d304f803c0f335dbc9dd6f996` | Recording, Sandbox install and upgrade |
| `2024660` | [50056133812](https://github.com/AmirArshad/ava-nevis/actions/runs/50056133812) | `47388787f998f003601df69ce612ef823ce16c2834b0af7b0eb6f4dd83c9eff8` | GPU upgrade and Repair |
| `e62e720` | [50068422324](https://github.com/AmirArshad/ava-nevis/actions/runs/50068422324) | `3a0ae5401104be5daa475255041d48261a4c88fb1f465374d04b149b5daa938f` | Fresh GPU setup, summaries, Chat, Sandbox recheck |
| `3fe48f2` (final code) | [50079412152](https://github.com/AmirArshad/ava-nevis/actions/runs/50079412152) | `7aa722c22b3144f898093ff440ed77cea4a2a2b2ccacb60ff43b07cbcd60b9e7` | Repair and transcription with the new Parakeet model |

| Install and first launch (Sandbox, no GPU) | Result |
|---|---|
| Interactive install; launch from the shortcut | Pass, 688.5 MB in about 20 s; ready in about 4 s. Only GitHub was contacted |
| First-launch setup: sizes shown, four ways to skip, **Run setup again** | Pass |
| Parakeet CPU setup with the setup window closed mid-download; import and playback | Pass, transcript in 4 s |
| Native Open and Save panels; close dialog idle and while recording | Pass |
| Tray icon on light and dark taskbars; 125% scaling | Pass |
| Offline and interrupted downloads | Plain message, retry works |
| `v0.4.1` → `v0.5.1` over the top | Same data folder, recordings unchanged, setup window stays closed, one uninstall entry. The desktop shortcut kept the old icon |
| Desktop audio source on a fresh profile (`e62e720`) | Selected by default; desktop-only recording saved |
| Uninstall; silent per-machine install and uninstall | Clean, recordings kept, installed files match the installer |

| Recording (host, `ac0a76e`) | Result |
|---|---|
| Audio-only Start with microphone, desktop and both | Started in 3.3–3.9 s including the countdown, stopped in 3.5–3.8 s |
| Discard, mute, quit while recording, forced kill and recovery | Pass |
| Recording during Parakeet setup; damaged-model Repair | Pass, Repair in 13 s |
| CPU transcription of a short recording | 3.1–3.8 s, 46 of 47 words |

| GPU and local AI (host) | Build | Result |
|---|---|---|
| `v0.5.0` profile opened in the new build | `2024660` | Data unchanged, setup window closed, CUDA 12 card hidden, no CPU fallback before Repair |
| Parakeet GPU Repair, then GPU and CPU transcription | `2024660` | Text identical to `v0.5.0` |
| Summaries & Chat Repair to `b13171` (Qwen3.5 4B and 9B) | `2024660` | One Repair moved both in about 25 s (632 MB), models reused, `q8_0` cache on |
| Fresh GPU setup through first-launch setup, then transcription, two speakers, summary and Chat | `e62e720` | Pass |
| Chat and History search in Persian, Greek, Japanese, German, Polish and French | `e62e720` | Pass (each language in Chat or search) |
| Untimed summaries; `llama-cli` fallback; malformed model output | `e62e720` | No invented times in 4 of 4; 3 of 3 valid; saved summary never replaced by bad output |
| Model killed during Chat, while idle and during a summary; quit during a summary | `e62e720` | Nothing partial saved, no process left; app closed in 0.5 s |
| Five export formats and the ZIP | `e62e720` | Pass |
| GPU Repair when the model already matches | `e62e720` | Downloaded the 1.26 GB runtime only, ready 40 s after confirming |
| GPU Repair from `v0.5.0` to the new Parakeet model | `3fe48f2` | 3.9 GB, ready in 148 s; old GPU model and runtime removed, CPU model untouched |
| CPU Repair from `v0.5.0` to the new Parakeet model | `3fe48f2` | 667 MB, ready in 13 s |
| Two-speaker clip on GPU and CPU with the new model | `3fe48f2` | Ready in 10.6 s and 6.4 s, text identical to `v0.5.0` |
| Cancelling Repair mid-download; leftover temp folder at the next launch | `3fe48f2` | Previous setup kept; folder removed |

The smoke found and fixed: new Parakeet setups failing because the pinned model commit was removed upstream
(`2024660`, then `5ef18e0`), no desktop audio source selected on new profiles (`ad99baf`), non-English text
corrupted or rejected in Chat and History search (`6a4c823`), Repair downloading a matching model again and
failing when another program briefly held a file (`5399120`), and transcript text left in the temp folder after
cancelling or quitting a summary, with failed summaries showing a raw error or nothing (`679e871`).

The app and backend source inside each extracted installer used for the GPU checks matched its commit. The final
installer was not installed by hand: by then only model, summary and temp-file code had changed.

One Repair attempt ran at about 3.5 MB/s because Hugging Face assigned a slow server. The same server was equally
slow outside the app, and a retry ran at full speed.

Known and not fixed: after an upgrade from `v0.4.1` the desktop shortcut keeps its old icon. Repeating the
shell refresh inside the installer did not help (four variants tried). Running a downloaded installer over an
older version can also remove a taskbar pin.

Signed off by the maintainer on 2026-12-17, outside the runs above: microphone plus desktop speech at normal
volume, unplugging a real microphone while recording, the SmartScreen prompt on a downloaded installer, real
150% scaling, and the in-app update from `v0.4.1`. The live update can only run once `v0.5.1` is published.

Not run: a real AMD- or Intel-only computer, Windows 10, long summaries, a Store package, a signed installer.

## Linux x86_64 v0.5.1 smoke (2026-12-17)

Host: CachyOS x86_64 (Linux 7.3.9), Hyprland/Wayland, PipeWire, NVIDIA GeForce RTX 4070 12 GB (driver 620.85.02).
Every run used a throwaway `--user-data-dir` profile against the local `v0.5.1` packaged build (`3fe48f2` app code;
bundled Python `3.14.11`).

- **Automated tests & compliance on `release/0.5.1`:** `WAYLAND_DISPLAY= npm run test:all` passed (JS `2,039` passed,
  `3` skipped; Python `1,098` passed, `5` skipped; syntax checks passed). `node scripts/check-pinned-downloads.js`
  passed (`278` of `278` pinned downloads available and unchanged). Security audits passed with `0` vulnerabilities:
  `npm audit --omit=dev`, `.venv/bin/pip-audit`, and `cargo audit --deny warnings` (`127` + `72` crates).
  `legal/PYTHON-BUNDLED-PACKAGES.md` matches `scripts/generate-python-sbom.js` (`69` pins).
- **Installers built and verified (`npm run build:linux`, `verify:linux:packaged -- --unpacked --appimage --pacman --deb`,
  `verify-speakrs-packaging.js --packaged`):**
  - `AvaNevis-Setup-0.5.1.AppImage` (`257 MB`, SHA-256 `392eea22807ef892b8a893c522790e0233037cf365d4ce3d27f13530a6fbf201`)
  - `AvaNevis-Setup-0.5.1.pkg.tar.zst` (`238 MB`, SHA-256 `961b75f7abca316b6d8868f18a83ba89415fd147b5596ca16a595f1bd95317d3`)
  - `AvaNevis-Setup-0.5.1.deb` (`195 MB`, SHA-256 `b5f1028b5896daafaa6ec6faee2dda30941ec18c85a49a5cfb4ace4637447536`)
  - Bundled `parakeet-onnx-linux-cpu-v1` base runtime (`59` files) and `speakrs-cli` layout verified.

| Check on packaged Linux `v0.5.1` (`AppImage` & `linux-unpacked`) | Result |
|---|---|
| `AppImage --appimage-help` (non-FUSE2) and direct AppImage launch | Pass; boots with RTX 4070 detected and opens first-launch setup |
| First-launch setup (4 steps, sizes shown, no auto-download, Skip, **Run setup again**) | Pass; CPU `int8` default (`638 MB`) + NVIDIA GPU (`3.9 GB`), **Test mic**, Speaker ID (`~31 MB`), Summaries & Chat with 12 GB memory-fit gating |
| Record tab banner, Chat empty state, visual rendering on Hyprland/Wayland | Pass; crisp dark UI, Parakeet banner shown without dismiss, Chat composer disabled with **Set up Summaries & Chat**, centered footer |
| Tray registration (`org.kde.StatusNotifierWatcher`) | Pass (`StatusNotifierItem` registered) |
| Audio-only recording without Parakeet (`mic-and-desktop` PipeWire) | Pass; Parakeet warning offers **Record audio only**, saves `.opus` to History as **Audio only**, queue stays empty (`0` jobs) |
| Parakeet CPU `int8` (`12905fe`) fresh setup & transcription | Pass; setup `12.3 s`, 14 s fixture transcribed in `1.60 s` (clean English) |
| Parakeet GPU `fp32` (`12905fe`, `cp314` CUDA 13) setup, `v0.5.0` `cp313` Repair & transcription | Pass; `v0.5.0` `cp313` detected as `repair-required` (`runtimeOutdated: true`, `legacyCudaMajor` unset so CUDA 12 card stays hidden), Repair `37.4 s` kept matching `12905fe` model files (same inode/mtime), cold CUDA `float32` transcription `4.47 s` (byte-identical text) |
| Speaker Identification (`speakrs 0.8.1` CUDA driver-only) setup & guided transcription | Pass; setup `2.8 s`, guided Parakeet + Speakrs CUDA `4.30 s` (`6` segments, `provider: cuda`, zero errors) |
| Summaries & Chat (`Qwen3.5 4B` on `llama.cpp b13171` CUDA 13.5) setup & live summary | Pass; setup `68.8 s`, live summary on recorded fixture `6.43 s` |
| Summaries & Chat Repair (`b13023` → `b13171`) | Pass; `24.6 s`, `b13023` removed, `b13171` restored, `3.2 GB` GGUF model reused (same inode/mtime) |
| Resident `llama-server` cancel-on-disconnect + recovery | Pass; cancelled mid-stream (`canceled: true`, `AbortError`) in `3.0 s`, subsequent summaries succeeded, no leftover summary temp dirs after relaunch |
| `Qwen3.5 4B` long-summary spot-check on Linux RTX 4070 (`b13171`) | Pass; 240-line untimed (`21.6 s`, 6 topics, zero invented timestamps) and 180-segment timed (`20.1 s`, 6 chapters, bounded timestamps) both complete without truncation |
| Grounded Chat with verified citations (`Qwen3.5 4B` `b13171`) | Pass (`1.47 s`, verified `[E1]` citation matching fixture facts) |
| Native file picker (`selectImportAudio`) & idle close behaviour | App stayed responsive and did not crash; interactive GTK dialog button clicks on Hyprland were not driven end-to-end |

Not run: live AppImage post-publish update (requires published `v0.5.1`), real CUDA 12 install migration (deferred to
`v0.5.3`), Omarchy CPU-only re-run, and interactive clicking of native GTK open/close dialog buttons.

### Electron `46.0.0-beta.5` follow-up smoke (`2026-12-17`, `4e44cb17` / `a0d46084`)

Slim packaged re-check on the same CachyOS x86_64 Hyprland/Wayland host after the pre-release dependency pass
(`Electron 46.0.0-beta.5`, `marked 18.4.2`, `PyYAML 6.0.5`, `tqdm 4.70.2`), using throwaway `--user-data-dir` profiles
and `ELECTRON_RUN_AS_NODE` cleared:

- **Build & verifier:** `npm ci`, `npm run prepare-build`, `electron-builder build --linux AppImage --x64 --publish never`
  (`dist/linux-unpacked/avanevis` + `dist/AvaNevis-Setup-0.5.1.AppImage`), and `node scripts/verify-linux-packaging.js --unpacked --appimage`
  all passed (bundled Python `3.14.11`, `PyYAML 6.0.5`, `tqdm 4.70.2`, `ffmpeg n8.1.2`, `parakeet-onnx-linux-cpu-v1` 59 files, static non-FUSE2 AppImage runtime).
- **Launch & console:** Packaged app opened cleanly on Wayland (`ozonePlatform: wayland`, `gnome_libsecret`, Electron `46.0.0-beta.5`) with 0 renderer console errors/exceptions and no unexpected app or D-Bus stderr.
- **Tray (Electron PR #56310):** Registered `avanevis_status_icon_1` (`Status: Active`) on `org.kde.StatusNotifierWatcher`, exposed `/com/canonical/dbusmenu` (`Ready`, `Show AvaNevis`, `Quit AvaNevis`), handled `StatusNotifierItem.Activate`, and deregistered cleanly on exit.
- **Record & transcribe:** 3.2 s mic-only PipeWire recording saved and verified as Opus (`48,876` bytes); Parakeet v3 CPU `int8` setup (`18.0 s`) and background transcription (`1.6 s`, `transcriptionStatus: completed`, transcript `.md` verified on disk) passed.
- **Clean quit & cleanup:** Triggering `Quit AvaNevis` via DBusMenu exited with code `0`, 0 leftover processes, and throwaway `/tmp/avanevis-smoke-*` directories deleted.

Not re-run in this follow-up: `pacman`/`.deb` targets, GPU `fp32`/Repair matrix, Speakrs, Summaries & Chat, and `npm run test:all`.

## Remaining Open Gates (`v0.5.0`)

- **Windows (remaining non-RTX-desktop host / store / signing gates):**
  - **RTX 4070 Windows 11 x64 `H-9` & `L-3` qualification — COMPLETE (`2026-12-13`, see [Windows x64 Final Qualification — H-9](#windows-x64-final-qualification--h-9-2026-12-13) above).** Direct NSIS + Store MSIX (`S1-A`) builds, `L-3` trims & `verify:msix`, packaged `.pyc` probe (`0` stale), `46.0.0-beta.3` DPAPI `safeStorage`, `H-16` 5m+ idle network audits (Direct & Store), Store-mode runtime checks (bundled `b13023` on system CUDA 13.5, driver-only Speakrs, fail-closed `MISSING_CUDNN_9`, model-only CPU `int8`), Direct Parakeet v3 CPU `int8` & managed CUDA 13 `fp32` (`16/16` managed DLLs, real English/French WER, Decision `T2`, fail-closed `PARAKEET_GPU_UNAVAILABLE`), Speakrs cancel/retry + restart persistence, `H-18` 12 GB block + tuned `b13023` Summaries & Chat (`9.78×` warm reuse), NTFS cache cleanup, ZIP64 export (`48/48` SHA-256), `H-17` live WASAPI mute/silence (`-180.00 dBFS`)/discard, `781e9ac`/`b55a373`/`d28b83a` UI polish & `H-12` Sponsors, composite `v0.4.1 → v0.5.0` upgrade (`b9173` & `b12631` Repair), and Windows 11 RTX 4070 baseline all passed.
  - **Remaining Windows gates (require separate VM, host cuDNN 9, disposable account, Windows 10, signing cert, or Partner Center):**
    1. Repeat clean CPU-only acceptance on the final packages, including cold consent, automatic indexing, playback, export and tracing unexpected writes and network activity.
    2. Repeat the verified Direct shortcut and toast cleanup on the signed release installer.
    3. Verify Store Parakeet GPU with **system CUDA 13 Toolkit + system cuDNN 9**. Complete Partner Center identity/submission (`MS-1`–`MS-3`, `MS-7`–`MS-8`) and WACK on the exact submission package.
    4. Windows Authenticode signing, physical spoken-voice mic quality, and Windows 10 x64 check.
    5. *Done 2026-12-14 ([CI](https://github.com/AmirArshad/ava-nevis/actions/runs/49274254521), [release](https://github.com/AmirArshad/ava-nevis/actions/runs/49276511323)).* At release cut: hosted `ci.yml` (`qualify_installers=true`) + `build-release.yml` on the bumped `0.5.0` SHA (NSIS install/uninstall, Python trim, base-runtime hashes, ONNX ETW/VAD, `latest.yml` SHA-512).
- **Linux:**
  - **CachyOS x86_64 RTX 4070 `H-9` hardware qualification — COMPLETE (`2026-12-13`, `c30c93f`, see [Linux x86_64 Final Qualification — H-9](#linux-x86_64-final-qualification--h-9-2026-12-13) above).** Full installers (`AppImage`/`pacman`/`deb`), `46.0.0-beta.3` `safeStorage` `v11` & `H-16` idle captures, direct AppImage launch & `H-12` Sponsors, `781e9ac` + `b55a373`/`5467cc9` UI/UX polish, `H-17` live PipeWire mute + reload hydration + `DESKTOP_MONITOR_VANISHED` degradation, `H-18` 12 GB memory-fit hard-block & transient cleanup, Parakeet v3 CPU `int8` & CUDA 13 `fp32` (`7d9c695` ORT tuning + `H-15` parallel hash verification + real English/French/German/Spanish speech + Decision `T2` + fail-closed GPU check), driver-only Speakrs `0.8.1`, tuned `b13023` CUDA 13.5 Summaries & Chat, ZIP64 export, and `M-1` legacy CUDA 12 Repair continuity all passed.
  - **Non-blocking / post-cut Linux items:** fail-closed Speakrs hardware check on a pre-Turing GPU (`< sm_75`) or driver `< 525.60.13` (unit-tested only; host is RTX 4070 `sm_89`, driver `620.85.02`); post-publish live AppImage `latest-linux.yml` updater smoke (`H-11`); and Wave 3 AUR (`avanevis-bin`) / Flathub (`com.avanevis.AvaNevis`), which follow the `v0.5.0` tag.
  - **Closed `L-4` finding (`L-4b`, 2026-12-10):** the slow transcript display after CPU E2E runs (`25–33 s` from queue `ready` to transcript visible in `3` of `6` trials) was a benchmark artifact. While the window was hidden, Chromium throttled the harness's `setTimeout` wait loop; the app ran its own history refresh within `13 ms` of `ready`. It was reproduced with a hidden benchmark window (`47.8 s`, plus `0.3–0.9 s`), was absent with the window visible (`8/8` about `100 ms`), and was gone after the event-driven harness fix (`4/4` hidden trials `95–100 ms`). No app change and no release blocker. See [V0_5_PERFORMANCE_BASELINE.md](V0_5_PERFORMANCE_BASELINE.md) §11.4.
- **Cross-platform & macOS:**
  - **Pre-tag CI & notarization dry-run (`314a189`) — PASSED (`2026-12-12`, Slice `M-2`):** push `ci.yml` ([`49032542898`](https://github.com/AmirArshad/ava-nevis/actions/runs/49032542898), `10/10` executed jobs passed on Attempt 2 after a pre-existing `tests/python/test_linux_recorder.py` timing flake fixed locally after `314a189`; `Build & Verify Packaged App (macOS)` skipped by `H-15` path filters), `qualify_installers=true` ([`49033501804`](https://github.com/AmirArshad/ava-nevis/actions/runs/49033501804), `11/11` passed on Attempt 1 incl. `parakeet-mlx 0.8.1` `optional-runtime-audit`, both `macos-26` jobs passed with `1,684` `.pyc` verified by the packaging job, Windows ONNX ETW/VAD & disposable-runner NSIS install/uninstall), and non-publishing `build-release.yml` dry-run ([`49034424953`](https://github.com/AmirArshad/ava-nevis/actions/runs/49034424953), `5/5` passed in `24m 14s`, macOS notarization `23m 54s`) + local Apple Silicon Gatekeeper/stapler/`224` Mach-O + `mlx.metallib`/`1,684` `.pyc` (`0` stale)/quarantined launch/Squirrel.Mac `in-app` check all passed. Re-running green `ci.yml` + `qualify_installers=true` on the final bumped `0.5.0` commit and verifying the Draft `v0.5.0` notarized DMG before publishing remain mandatory release-cut gates.
  - **Remaining macOS & release-cut checks:** targeted post-`b55a373`/`5467cc9` macOS packaged smoke **passed (`2026-12-13`, above)**; remaining: macOS 15 host check (`838b892`/`781e9ac`/`H-16` spellcheck verified in `b771762`; `H-17` live mic/desktop mute + CoreAudio tap zero-filled spools + reload hydration verified `2026-12-12`; `H-18` High-Capability Qwen4 `Qwen4-35B-A3B` `UD-IQ2_XXS` Metal 32k setup/Summary/cited Chat/single-slot switch/remove verified `2026-12-12`); interactive spoken-voice mic-level meter movement & browser-speech/muted-mic transcript acceptance (non-blocking; Chromium `<audio>` desktop capture and `H-17` zero-filled Opus spans verified `2026-12-12`); pre-publish local verification of the Draft `v0.5.0` release assets (`latest.yml`, `latest-mac.yml`, and `latest-linux.yml` filename/SHA-512 checks, Draft release body review incl. appended `RELEASE_FFMPEG_NOTICE.md`, and notarized DMG Gatekeeper + `isMacAppDeveloperIdSigned`), followed by **post-publish** live updater smoke (`v0.4.1 → v0.5.0` `manual-package` `.dmg` detection from ad-hoc `v0.4.1`, plus Squirrel.Mac `in-app` check on notarized `v0.5.0`); MAS App Sandbox prototype (`MAC-3`); `support@avanevis.com` live-mailbox verification (complete before merging `release/0.5.0 → master`); and `avanevis.com` sync on release.
