# Recording Smoke Checklist

Use this checklist before and after high-risk recorder changes.

## Recording presence — Before Coding Gates (Release 1)

Evidence recorded 2026-07-13 on Windows (`feature/recording-awareness-r1`). Diff tray/close takeover against Gate A before deleting the inline `createTray()` / close dialog.

### Gate A — Tray/close snapshot (`src/main.js` ~1037–1163)

**Tray today**
- Tooltip: `AvaNevis`
- Menu: `Show/Hide Window` → toggle `hide()` / `show()`+`focus()`; separator; `Quit` → `app.quit()`
- Tray click: same show/hide toggle as the menu item
- Icons: macOS `iconTemplate.png` (template); Windows `icon.ico`

**Idle close dialog today**
- Title: `Minimize to Tray`
- Message: `Would you like to close the app or minimize it to the system tray?`
- Detail: `Minimizing to tray keeps the app running in the background.`
- Buttons: `Minimize to Tray` / `Close App` / `Cancel` (`defaultId: 0`, `cancelId: 2`)
- Default action: `mainWindow.hide()` (not minimize)
- Close App: `app.quit()`

### Gate B — Windows recording close (locked)

While capture state is `starting` | `recording` | `stopping`, Windows close default is **Minimize** (`mainWindow.minimize()`), not `hide()`, so the taskbar button and overlay remain. Idle/generic close may still hide to tray. Dialog buttons: `Keep Recording Minimized`, `Stop and Quit`, `Cancel`. While a recording is saved or discarded: `Keep Open Minimized`, `Quit When Finished`, `Cancel`.

### Gate C — Windows packaged / overlay spike (2026-07-13)

Spike script: `scripts/gate-c-overlay-spike.js` (`npx electron scripts/gate-c-overlay-spike.js`).

| Condition | Spike result | Implication |
|---|---|---|
| Window shown | `isVisible: true`, `isMinimized: false` | Taskbar button present; overlay can attach |
| After `minimize()` | `isMinimized: true` (taskbar button remains) | Overlay remains applicable — Gate B required |
| After `hide()` | Fully hidden (no taskbar button) | Overlay cannot remain — do not hide while recording on Windows |
| `app.setAppUserModelId('com.avanevis.app')` | Set successfully in spike | Must match NSIS shortcut AppUserModelID |
| `app.setToastActivatorCLSID(...)` | Spike returned stable `{A7E2C4F1-9B83-4D2E-8F61-1C0A9E5B7D33}` | Current `installer.nsh` does **not** bake CLSID; Task 3 must set a checked-in stable CLSID before readiness. Full Action Center click-to-open still needs an **installed** NSIS build after Task 3 |
| Tray overflow | Not measured on installed build this session | Packaged QA: note whether tray sits in overflow flyout by default |

`dist/win-unpacked` exists from a prior build (2026-07-09) but is pre-presence; treat Gate C overlay/toast proof as: Electron minimize-vs-hide API evidence above + post-Task-3 installed checklist (below).

### Gate D — Single-instance collision (baseline)

**Before Task 3:** `src/main.js` does **not** call `requestSingleInstanceLock()`. Dev (`npm start`) and an installed packaged build can both run and create separate trays.

**After Task 3 (expected):** Primary that holds the lock wins; secondary calls `app.exit(0)` without creating a window/tray/services and the primary `second-instance` handler reveals/focuses the existing window. Dev and packaged share the same `userData` identity (`AvaNevis` / `com.avanevis.app`), so they contend for one lock — document which process was started first when validating.

### Gate E — macOS recording-status icon (locked design; visual QA on Mac)

Ship static `build/iconRecording.png` (18×18) and `build/iconRecording@2x.png` (36×36) only — saturated `#ef4444` recording dot with a subtle light edge so it stays obvious on light and dark menu-bar/wallpaper backgrounds. Call `setTemplateImage(false)` **before** `tray.setImage(activeImage)`. Title `REC` with `fontType: 'monospacedDigit'`. No animation/glow frames.

**This Windows session:** assets created in Task 3 (`build/iconRecording.png`, `@2x`, `recording-overlay.png`); code calls `setTemplateImage(false)` before `tray.setImage(activeImage)`. Menu-bar salience on light/dark wallpaper must still be validated on a Mac (packaged checklist below). Gate E is icon salience, not merely “no pulse.”

## Recording presence — Release 1 manual checks

- [ ] Recording pill visible on Record, History, and Settings tabs while recording; hidden when idle/transcribing
- [ ] Windows: minimized window keeps taskbar overlay; fully hidden window loses overlay (documents why recording close minimizes)
- [ ] macOS: hidden window keeps static red menu-bar icon + `REC` (no pulse/animation)
- [ ] Reminder with a test-overridden one-minute interval, then confirm production uses 60 minutes
- [ ] Notification click restores a minimized/hidden window (via retained `Notification` `click` while the object lives; Electron has no Action Center cold-activation API — treat tray/overlay/`REC` as the reliable reopen path)
- [ ] Notifications disabled / Focus enabled: permission-independent indicators remain; on macOS menu-bar `REC` is required even if Dock badge is unavailable
- [ ] Stop, failure, and quit clear tray/`REC`/overlay/Dock badge/in-app pill
- [ ] Relaunch reveals the existing instance with no second tray icon; document `npm start` vs installed-build single-instance behavior (Gate D)
- [ ] macOS light/dark menu bar and Dock badge when notification permission allows
- [ ] Windows taskbar overlay at 100%, 150%, and 200% scaling while minimized
- [ ] Installed Spotlight/Start search for `AvaNevis`, `audio`, `recorder`, and `transcriber` — Start Menu shortcut / macOS display name is `AvaNevis Audio Recorder & Transcriber` (`productName`/`appId` stay `AvaNevis`); record actual OS behavior
- [ ] Gate C toast CLSID / Action Center delivery on an installed Windows NSIS build (delivery only; cold click-to-open remains an Electron API gap)
- [ ] Hydrated Stop & Transcribe after renderer reload uses stop IPC + localStorage settings only (no dead-renderer transient state)

## macOS

- [ ] Record microphone + desktop audio while system audio is actively playing.
- [ ] Verify the first 10 seconds of desktop audio are present in the saved recording.
- [ ] On macOS, play browser/YouTube speech and verify that speech appears in the transcript, not only in the audio meter.
- [ ] Deny Screen Recording permission and verify the failure is explicit.
- [ ] On macOS 14.2+: deny System Audio Recording, record, confirm `helperCaptureBackend` falls back to ScreenCaptureKit and the UI/warning mentions System Audio Recording (not only Screen Recording).
- [ ] Gap-collapse check (tap path): play 30s → full system silence 60s → play 30s; second burst should land near t≈90s in the saved stereo file (not t≈30s).
- [ ] Same gap-collapse check under heavy memory/CPU load (stress the stdout writer / Python reader) and confirm the second burst still lands at t≈90s — guards FIFO ordering under writer starvation.
- [ ] Same gap-collapse check with ScreenCaptureKit forced (`audiocapture-helper --screencapturekit`).
- [ ] Kill the Python recorder with SIGKILL mid-recording; helper CPU should drop and the purple capture indicator should clear (stdin EOF stop).
- [ ] First packaged launch on a clean machine: record-press to ready should succeed within the 15s desktop ready budget.
- [ ] Record with no desktop audio playing and verify the app behaves predictably.
- [ ] Record while using Bluetooth/USB/headphone output and note whether desktop audio still captures correctly on the current macOS version.
- [ ] Mid-recording output-device switch (e.g. AirPods at 44.1 kHz) on the tap path — note pitch shift/desync if any.
- [ ] Quit during an active recording and verify the app does not silently lose data.
- [ ] Stop a long recording and verify post-processing completes without clipping the tail.
- [ ] **Stop stages (Release 2 Task 6):** while stopping, confirm UI progress advances through visible stages (Finishing / Normalizing / Mixing / Encoding) via `recording-progress`, and that live capture (`REC` pill / menu-bar) is distinguishable from finalization (`Finishing recording…` tray/pill stopping state). Stages must come from stdout JSON events, not stderr alone.

## Windows

- [ ] Record microphone + WASAPI loopback audio together.
- [ ] Verify mixed output still sounds balanced and stereo channels are intact.
- [ ] Verify stopping a long recording completes without timeout or truncated output.
- [ ] **Stop stages (Release 2 Task 6):** same as macOS — visible stage changes during stop; capture (`REC`) vs finalization (`Finishing recording…`) distinguishable.
- [ ] **Disk reserve (Release 2 Task 6, changed in `v0.5.5`):** with less than 60 minutes of recording time left (or a test double), confirm a single `recording-warning` / native safety toast "Storage is running low. About 50 minutes left." when crossing warning, and escalation below 10 minutes left to "Storage is almost full. About 4 minutes left. …", which the Record card also shows as an alert; recording must **not** auto-stop. The levels count the space that Stop needs.

## Historical Linux (Phases 3–4 closed — 60-minute soak cancelled; Phase 5 Core Beta packaging closed 2026-08-28)

Product capture (`backend/audio/linux_recorder.py`) is wired. Do not treat dummy-Pulse or `scripts/linux-audio-spike.py` as Omarchy exit evidence. The 2026-08-28 Core Beta UI evidence below is historical; current CUDA-only add-on coverage belongs in `tests/manual/local-ai-addons-checklist.md`. Phase 5 packaged AppImage/pacman evidence and a packaged CPU transcription session closed 2026-08-28. Omarchy Core Beta and Gate B are complete; Ubuntu 24.04 desktop smoke remains open.

Evidence 2026-08-27 on `test host` (Omarchy 4.0.1) used the product recorder CLI unless noted. Artifacts: `/tmp/avanevis-linux-smoke/` (morning CLI) and `<home>/avanevis-linux-smoke/` (afternoon headphone + Electron).

- [x] **Omarchy hardware:** Record microphone + Pulse/PipeWire monitor (desktop) audio together on Omarchy 4 (Hyprland/Wayland). No ScreenCast portal / screen-sharing UI. (9.82 s mix; dbus-monitor: no ScreenCast markers.)
- [x] **Omarchy hardware:** Browser/YouTube speech reaches the transcript after mono downmix, not only the meter or saved stereo channel. (Chromium autoplay of OSR Harvard sentences; `tiny.en` CPU transcript contained *birch canoe* / *dark blue background*.)
- [x] **Omarchy hardware:** Desktop *startup* failure warns and continues mic-only. Mic-thread failure remains covered by the automated suite, not re-run as a destructive live kill on this pass.
- [x] **Omarchy hardware:** Late desktop loss — vanished Pulse monitor mid-capture (null-sink unload). `DESKTOP_MONITOR_VANISHED` says earlier desktop audio is kept; 240640 committed frames mixed; desktop level dropped to 0.
- [x] **Omarchy hardware:** Unplug/replug headphones mid-capture (physical analog jack; same `alsa_output.pci-0000_00_1b.0.analog-stereo` sink, `Active Port` headphones ↔ speakers). No vanish warning. 440 Hz tone played **before** unplug is in the 45.36 s mix (Goertzel peak t≈1.5 s); 880 Hz during unplug and 1320 Hz after replug also present.
- [x] **Omarchy hardware:** Restart PipeWire mid-capture. Pulse names returned immediately; watchdog did **not** false-vanish. SoundCard streams went `FAILED` — desktop warned and kept ~3.35 s, mic is a structured `RECORDING_THREAD_FAILED` (fatal, no opus). Recording does not continue across a full PipeWire restart; leftover `{stem}.capture` stayed `finalizing` with both tracks committed.
- [x] **Omarchy hardware:** Discard/cancel tombstones the capture as `discarded` and never creates a History meeting. CLI `{ cancelled: true }`; capture dir removed. **Electron UI:** History had 2 meetings; Discard of meeting 3 left `historyCount` 2 (same ids), no third opus/md, main log `Recording cancelled; capture discarded.`
- [x] **Omarchy hardware:** Stop stages (`post_processing_started` → encoding → complete) come from stdout JSON.
- [x] **Omarchy hardware:** Live 15-minute capture passed; recording while CPU transcription runs has no obvious glitches; capture arrays do not grow with duration over 15 minutes (RSS 49.6→52.3 MB vs 688 MB spool; 14 desktop beeps at ~60 s). CLI capture during `tiny.en` CPU load passed (62 s). Electron queue overlap passed (`npm start`; Stop meeting 1 2:06 → Start meeting 2 while `small` CPU Whisper at 123% pcpu). **60-minute soak cancelled** by operator 2026-08-27 — not run, not passed.
- [x] **Phase 4:** Tray uses native SNI + context menu only; missing SNI host does not crash. Evidence 2026-08-27 on `test host`: SNI host was quickshell (`org.kde.StatusNotifierWatcher`; Waybar not running). After `whenReady()`, `RegisteredStatusNotifierItems` included `:1.198/StatusNotifierItem`; main log had no `Failed to create system tray`. Linux has no tray `click` handler (`setContextMenu` only). With a tray, recording close is Keep Recording in Tray / `hide`; when tray construction fails, it is Keep Recording Minimized / `minimize` so the taskbar recording indicator and Stop/Discard remain reachable. **CachyOS 2026-09-01:** Electron 44 `new Tray()` does not throw without a watcher; `createTray()` now probes `org.kde.StatusNotifierWatcher` and skips construction (`Failed to create system tray: StatusNotifierWatcher is not available` on `dbus-run-session`).
- [x] **Phase 5 packaging (Omarchy, 2026-08-28):** AppImage is a static-pie ELF (`toolsets.appimage` `1.0.2`); host has no `fuse2` / `libfuse.so.2`. Default AppImage launch (not `--appimage-extract-and-run`) used bundled Python/ffmpeg/backend under the AppImage mount, CPU `transcription.faster_whisper_transcriber`, and `safeStorage` backend `gnome_libsecret` (`roundTrip: true`, not `basic_text`). pacman `.PKGINFO` depends matched the explicit list (no libappindicator, no ffmpeg). Clean `pacman -U` / same-version upgrade / `pacman -R` (not `-s`) on Omarchy. Verifier passed on unpacked + AppImage + pacman. No `speakrs-cli` / llama.cpp / CUDA ORT in the package.
- [x] **Phase 5 packaged UI + recording (Omarchy AppImage, 2026-08-28):** Settings Speaker Identification and Meeting Summaries cards greyed (`.is-unsupported`, **Unsupported**); Set Up / Install Model / Generate Summary disabled and cannot start (`generate-summary` IPC fail-closed with the Linux future-version string). **Open third-party notices** opened `/tmp/.mount_AvaNev…/resources/legal/THIRD_PARTY_NOTICES.md` (not the repo file). Packaged recording meeting `20260828_005135` (4:55, not a 60-minute soak) transcribed with bundled `python3 -m transcription.faster_whisper_transcriber --model small --device cpu`; metadata `transcriptionDevice: cpu`, `transcriptionComputeType: int8`; transcript contains Harvard-list desktop speech (*birch canoe*). `AVANEVIS_PACKAGED=1`, `PYTHONPATH` bundled backend, `PYTHONNOUSERSITE=1`.
- [ ] **Still open:** Ubuntu 24.04 **desktop** AppImage recording/safeStorage smoke (2026-08-28 evidence is Docker with `fuse3` + `/dev/fuse`, no fuse2 — not a Ubuntu desktop). Friend distro/desktop rows live in `tests/manual/linux-experimental-beta-checklist.md`. Linux artifacts (AppImage, pacman, experimental `.deb`) are enabled in the release workflow after Gate B closed.
- [x] **Still open (pre-merge review 2026-08-28): tray icon is visibly rendered.** The Phase 4 row above proved the SNI item *registered*, not that an icon was *drawn* — and it was not: Linux resolved the idle image to Windows `build/icon.ico`, which `nativeImage.createFromPath` decodes to an **empty** image outside Windows, while `new Tray(emptyImage)` still succeeds. Fixed by dedicated PNGs (`build/iconTrayLinux.png`, `build/iconTrayLinuxRecording.png`). **CachyOS Hyprland 2026-09-01:** noctalia `StatusNotifierItem` `IconPixmap` 64×64; idle 3246 opaque / 95 reddish pixels; recording badge 2212 opaque / 351 reddish. Context menu still SNI-only. **Omarchy panel visual** (app mark idle, app mark + REC while recording) remains unconfirmed on `test host`.
- [x] **Still open (pre-merge review 2026-08-28): unplugged-endpoint filtering.** `is_pulse_port_unavailable` never matched a real `pulsectl.EnumValue` until this review, so the "omit `available=no` sinks/monitors" rule was dead code. **CachyOS 2026-09-01:** forced `alsa_card.pci-0000_0d_00.1` (all HDMI ports `not available`) to `output:hdmi-stereo`; Pulse created `alsa_output.pci-0000_0d_00.1.hdmi-stereo` + `.monitor`; `device_manager.py` omitted both from dropdowns; profile restored to `off`. Plugged GPU HDMI 0/2 stayed listed.

## Interrupted capture recovery (Release 2 Task 10)

- [ ] Startup with unfinished `.capture` session(s): main window appears promptly; discovery is silent until results exist (no banner flash during `discovering`).
- [ ] Prompt copy shows candidate count + approximate disk usage; singular/plural matches count; no filesystem paths in UI.
- [ ] `Later` → status stays `available`, prompt does not reappear this launch, banner remains on every tab with count/size; new recording still starts.
- [ ] Reload renderer during `available` or `recovering`: banner restores; prompt does **not** show a second time (`promptEligible` already claimed).
- [ ] Accepted recovery: banner shows `Recovering interrupted recording… (n of m)` (distinct from stopping pill `Finishing recording…`); app does not look frozen.
- [ ] Forced failure (corrupt fixture): error banner with `Retry`; all capture files kept; next launch re-prompts.
- [ ] Partial failure: copy distinguishes finished vs remaining; `Retry` excludes already-successful candidates; `Dismiss` returns to `available` with unresolved set still banner-visible.
- [ ] Quit during active recovery: unfinished candidates recoverable next launch; no quit-triggered capture deletion.
- [ ] `Recover Now` refused while recording; recovery banner hidden while capture state ≠ `idle`; concurrent Recover activations join one action.
- [ ] `start-recording` during startup scan waits briefly for gate release instead of hard busy error; scan and accepted recovery never overlap file mutation.

## v0.5.3 recorder check (slices 3.2 to 3.32)

Run this once on Linux, macOS and Windows before `v0.5.3` ships. Use a test profile, not your real library. "Mode" means microphone and desktop audio unless a line says otherwise. For each line note the platform, the build and the result.

If something fails on Windows, repeat that line on `7ba60526`, the last commit before these changes. If it fails there too, it is an older fault.

**Starting, stopping and quitting (all platforms)**

- [ ] Say "one, two, three, four, five, six" from the moment you press Start. The saved file holds nothing from the countdown, and no word after its end is missing.
- [ ] Press Discard while devices are starting, during the countdown, and right after it. Each time the app returns to Ready, no recording appears, and no recorder process is left in the task manager.
- [ ] Quit the app at the same three moments. No recorder process is left, and the next launch offers nothing to recover.
- [ ] Record two minutes with someone clapping near a speaker that plays the same sound. Microphone and desktop audio stay together at the start and at the end.
- [ ] Stop, then quit at once. The recording is in History after the next launch, once.

**Losing a source (all platforms)**

- [ ] Unplug the microphone after 20 seconds while desktop audio plays on for 30 seconds, then stop. The app says the microphone was lost. The file holds all of the desktop audio, with silence for the microphone.
- [ ] Record desktop audio only and let nothing play for five minutes. The recording goes on and no source is reported as lost.
- [ ] Record desktop audio only and remove the output device. The app says so, and what was recorded is saved or offered for recovery.
- [ ] Repeat the first line with the window minimised, and with it closed to the tray where that is available. A system notification appears.

**Crash recovery (all platforms)**

- [ ] Play a known sound, record one minute, then end only the app from the task manager. On the next launch the recording is in History or offered for recovery, and the desktop audio is in the file.
- [ ] Repeat, but end the app and the recorder together. Recover the recording. The desktop audio is in the file and in step with the microphone.
- [ ] Choose Qwen3-ASR, make the save to History fail (on a test profile, make `meetings.json` read-only or lock it), then select **Retry transcription**. The recording is transcribed with Qwen3-ASR.
- [ ] Discard a recording and relaunch. It is not offered.

**Linux**

- [x] Remove or switch off the output device that is being recorded, once with the microphone and once with desktop audio only. Passed `2026-12-23` with a virtual output.
- [x] Record with a microphone that delivers one side only. Both sides are heard at the same loudness, without distortion. Passed `2026-12-23` with a virtual microphone.
- [ ] Set the system clock one hour forward and one hour back while recording. The length and the timing are right. Passed `2026-12-23` with a simulated clock, seen only by the app and the recorder; the real clock was not changed.
- [ ] Put the computer to sleep for a minute while recording, then stop. The audio before and after the sleep is saved.

**Results on Linux (`2026-12-23`)**

CachyOS, Hyprland on Wayland, PipeWire, the packaged app from `a8387897`, virtual devices, test profiles. Known sounds were played at known times and found again in the saved file, so nothing here was judged by ear. "In step" means that the distance between microphone and desktop audio stays the same.

| Check | Result |
|---|---|
| All three capture modes: only the chosen sources are in the file, nothing from the countdown, nothing after it missing | Passed |
| Discard while devices start, in the countdown (twice) and right after: Ready again, no file and no recorder left | Passed |
| Quit at the same moments. Right after the countdown, a very short recording is saved to History | Passed |
| Two minutes with both sources | Passed, in step |
| Stop, then quit at once: in History once | Passed |
| Microphone removed. The system moved to another microphone | Desktop audio complete. The app did not name the change |
| Microphone removed with no other microphone in the system | Desktop audio complete. After 10 s the app says that no microphone audio arrives |
| Output removed beside a microphone | Passed. The app says so and goes on with the microphone, in step |
| Output removed with desktop audio only, window minimised | Passed. Saved up to that point, with a system notification |
| Five silent minutes of desktop audio only: nothing reported lost, later sound in place | Passed |
| Only the app ended: the recorder saves by itself, in History after the next launch | Passed, in step |
| App and recorder ended together, then recovered from the dialog | Passed, in step |
| Failed save with Qwen3-ASR, setting changed to Parakeet afterwards: transcribed with Qwen3-ASR by itself | Passed |
| A discarded recording is not offered after a relaunch | Passed |
| Microphone that delivers one bit of noise, as a muted headset does | Passed, no hiss: pauses at -87 dB with desktop audio, -90 dB without |
| Microphone with one side only | Passed, both sides at -19.9 dB, peak -3.1 dB |
| Clock one hour forward and one hour back, simulated | Passed, length and timing right |

Not run: a real microphone and a real output unplugged, a window closed to the tray, sleep, a change of the real system clock, a real muted headset.

**macOS**

- [x] Build the audio helper first. Its source changed in this phase. Built `2026-12-22`.
- [x] Repeat the clock and sleep lines from Linux. Marked done by the owner on `2026-12-23`; no measurements were recorded.
- [x] End the audio helper from Activity Monitor while recording. The app says that desktop audio was lost, and the audio before that is saved. Passed `2026-12-22`.
- [x] On a first start, leave the permission dialog open for ten seconds, then allow it. Repeat, but press Discard while the dialog is open: no recorder and no helper are left. Marked done by the owner on `2026-12-23`; no measurements were recorded.
- [x] End `v0.5.2` during a recording, then open the new version and recover it. The desktop audio is in the file. Passed `2026-12-22`.

**Results on macOS (`2026-12-22`)**

Apple Silicon, built-in microphone and speakers, a test profile. "Source" ran from the branch between `f42f0715` and `56a9e6b4`. "Packaged" is the signed, not notarized app built from `56a9e6b4`. Known sounds were played at known times and found again in the saved file, so nothing here was judged by ear. In a normal recording desktop audio lies 0.04 seconds and the microphone 0.13 seconds behind the sound. "In step" means that these two numbers stay the same.

| Check | Source | Packaged |
|---|---|---|
| Nothing from the countdown in the file, nothing after it missing, in all three capture modes | Passed | Passed |
| Discard while devices start, in the countdown and right after | Passed | Passed |
| Quit at the same three moments. Right after the countdown, a very short recording is saved to History | Passed | Passed |
| Two minutes in step at the start, middle and end | Passed, within 0.001 s | Not run, 25 s in step |
| Stop, then quit at once: in History once | Passed | Passed |
| Desktop audio held up across the end of the countdown and again later, with and without a microphone: the gap is filled | Passed | Passed |
| Five silent minutes of desktop audio only: nothing reported lost, later sound in place | Passed | Not run |
| Only the app ended: the recorder saves by itself, in History after the next launch, in step | Passed | Passed |
| App and recorder ended together, then recovered: desktop audio in the file and in step | Passed | Passed |
| A `v0.5.2` capture recovered: desktop audio in the file, constant offset | Passed | Not run |
| Audio helper ended | Passed | Passed |
| Notification with the window behind, minimised and closed (audio helper ended) | Passed | Not run |
| Failed save with Qwen3-ASR, setting changed to Parakeet afterwards: transcribed with Qwen3-ASR by itself, **Retry transcription** was not needed | Passed | Passed |
| Only the app ended with Qwen3-ASR chosen: transcribed with Qwen3-ASR | Failed at `f42f0715`, passed after `0c97afc4` | Passed |
| A discarded recording is not offered after a relaunch | Passed | Passed |
| A virtual microphone removed while recording. Not a real unplug: the system moved to another microphone, which was 0.12 s early from then on | Desktop audio complete | Not run |
| A virtual output removed while recording. Not a real unplug: the system moved to the speakers | Passed, in step | Not run |
| ScreenCaptureKit forced instead of the CoreAudio tap | In step. Late after a held-up helper, as before 3A | Not run |

Not part of these runs, because they need a person at the Mac: a real microphone and a real output unplugged, the first permission dialog, sleep, and a changed system clock. Marked done by the owner on `2026-12-23`; no measurements were recorded.

Repeated on `2026-12-23` in the signed apps built from `c65408ae` and `0911e1eb`: the three capture modes, only the app ended, and app and recorder ended together all passed, with a constant distance between the tracks. A quiet microphone is raised without loud noise. A microphone that delivers one bit of noise, as a muted headset does, gave loud hiss in the first app and silence in the second.

**Windows**

- [x] Check in the first two lines above that desktop audio is not early or late against the microphone after the countdown. Passed `2026-12-22`.
- [x] Save a long recording with the virus scanner on. The save finishes and nothing is offered for recovery. Passed `2026-12-22` with 20 minutes.
- [x] Repeat the clock and sleep lines from Linux. The Windows part of slice 3.9 is built, so both lines count here too. Marked done by the owner on `2026-12-23`; no measurements were recorded.

**Results on Windows (`2026-12-22`)**

Windows 11 x64 with an NVIDIA RTX 4070, real loopback of the speakers, a virtual cable as the microphone, a test profile. "Source" ran from the branch between `c31aaf6b` and `abdba082`. "Packaged" is the unsigned app built from `9b12aff4`. The start, discard and recovery lines, speaker identification and a summary were repeated after two small changes to the look of one banner (`6a588830`). Known sounds were played at known times and found again in the saved file, so nothing here was judged by ear. In a normal recording desktop audio lies 0.045 seconds and the microphone 0.065 to 0.085 seconds behind the sound. "In step" means that the distance between the two stays the same.

| Check | Source | Packaged |
|---|---|---|
| Nothing from the countdown in the file, nothing after it missing, in all three capture modes | Passed | Passed |
| Discard while devices start, in the countdown and right after | Passed | Passed |
| Quit at the same three moments. Right after the countdown, a very short recording is saved to History | Passed | Passed |
| Mute and unmute each source while recording | Passed | Passed |
| A device that is missing at the start: told once, the next recording works | Passed | Passed |
| Two minutes with a pause of 20 s in the desktop sound | In step within 0.001 s | In step within 0.001 s |
| A pause in the desktop sound across the end of the countdown and within it | Passed | Passed |
| Stop, then quit at once: in History once | Passed | Passed |
| Five silent minutes of desktop audio only: nothing reported lost, later sound in place | Passed, within 0.002 s | Not run |
| Only the app ended (Parakeet, Qwen3-ASR and audio only). Windows ends the recorder with it, so the recording is offered for recovery, unlike on a Mac | Passed, in step, chosen engine kept | Passed, in step, chosen engine kept |
| App and recorder ended together, then recovered: desktop audio in the file and in step | Passed | Passed |
| A `v0.5.2` capture recovered: desktop audio in the file | Passed, in step within 0.02 s | Not run |
| Failed save with Qwen3-ASR (library locked by another program, and read-only), setting changed to Parakeet afterwards: transcribed with Qwen3-ASR by itself, **Retry transcription** was not needed | Passed | Passed |
| A discarded recording is not offered after a relaunch | Passed | Passed |
| Virtual microphone or output switched off while recording, with and without the other source. Not a real unplug | Audio kept and in step. Two missing messages found and fixed | Not run |
| Message in the window in front, notification with it minimised and closed | Passed after `9b3de2c9` and `ea3b78a0` | Not run |
| Twenty minutes with the virus scanner on: saved, in step, nothing offered for recovery | Not run | Passed: the distance between the tracks did not change at all, and the save took 13 s |
| Files of the library locked by another program while a transcript is published, a recovery request is written or a recording is deleted; a lost reply after a save | Passed. One older limit, see `todo.md` | Not run |
| Save to a network path of the same PC, also over an existing file. The library folder is refused through every form of its path | Passed | Not run |

**Repeated on Windows (`2026-12-23`):** packaged app from `0911e1eb`, 15 to 35 seconds each. A recording with both sources and its transcript, discard while recording, app and recorder ended together and recovered from the dialog, and stop with a quit at once passed. New check: a recording with a silent microphone has no hiss. The build before `0911e1eb` had one, and `v0.5.2` has the same code.

Not part of these runs, because they need a person at the PC: a real microphone and a real output unplugged, a notification with the window behind another one, sleep, and a changed system clock. Marked done by the owner on `2026-12-23`; no measurements were recorded.

## Cross-platform

- [ ] On an isolated profile, confirm first launch opens setup and no transcription model download begins until you start one. After explicit setup, run a short English and a supported non-English fixture. Verify the language picker labels saved requests and Parakeet detects the actual spoken language. Check transcript and subtitle export. Record results against [H-9](../../docs/development/V0_5_QUALIFICATION.md).

- [ ] **Mandatory CPU-only release gate (Windows 11 x64 / Linux x86_64, no GPU):** On a clean CPU-only machine or VM with zero settings changes: clean install & first launch → select **Set up Parakeet** in first-launch setup (repeat on another clean profile with **Skip setup**, then **Settings → Transcription → Download model** and confirm) → record or import audio → confirm Parakeet v3 CPU `int8` transcription completes with calm CPU pacing UX (no alarming GPU warnings; elapsed/remaining guidance shown in Recent recordings while continuing to use the app or starting another recording remains available) → open completed transcript in History and export.
- [ ] Verify explicit Parakeet model download progress and readiness in Settings and the Downloads indicator.
- [x] Verify meeting history save/delete/scan still behaves correctly.
- [x] Verify the app can be launched, record, stop, transcribe, and save a meeting end to end.
- [x] **Background transcription queue (PR2):** Stop Meeting 1 → Start unlocks as soon as the file is saved (status pill `Ready · 1 transcribing`); start Meeting 2 while Meeting 1 is still transcribing. Recent recordings shows Meeting 1 Transcribing / Meeting 2 Queued with correct titles. Include a **CPU transcription** run (no CUDA / force CPU) and confirm Meeting 2 capture is not obviously glitched.
- [x] **Cancel recording / Discard (PR3):** While recording (and during countdown), **Discard** is visible and spaced away from Stop. After confirm: capture stops, no recording in History or Recent recordings, status returns to Ready. Discard is hidden once Stop is pressed. Discard mid-recording on Windows and macOS; relaunch after discard shows no recovered meeting for that session.
- [ ] **Discard question:** While recording, select **Discard**. The page asks “Discard this recording?” with “The audio will be deleted. It cannot be recovered.” and the buttons **Keep recording** (has the focus) and **Discard recording**. The timer runs on. Escape and **Keep recording** keep the recording. Press the stop shortcut while the question is open: it closes and the recording is saved. During the countdown **Discard** ends the start at once, without a question.
- [ ] **Live source mute (H-17):** During a dual-source recording, toggle `#mic-mute-btn` and `#desktop-mute-btn` independently (and both together) inside `#audio-visualizer`. Confirm: (1) only the muted track flattens to a quiet centerline while the other track stays live, (2) Record status pill, top-bar `#recording-presence` pill (visible across History/Chat/Settings tabs), and tray tooltip reflect the active mute state (with amber warning state when all active sources are muted), (3) saved `.opus` has zeroed audio during muted spans with intact A/V sync before and after, (4) transcript omits speech spoken while Mic was muted and includes speech spoken after unmuting, and (5) reloading the window mid-recording restores the muted button/visualizer/pill state.
- [ ] **Adversarial recorder races:** hold Start A's response, discard A, start B, then release A; B must remain recording. Suppress `recording_started` and confirm startup fails after 10s/15s. Make cancel ignore stdin/termination and confirm the timeout does not permanently latch cancel or block forced quit.
- [ ] **Windows orphan sweep:** create an unlocked manifest-less `*.capture` directory and confirm scan/discovery removes it; hold `session.lock` from another process and confirm it is preserved until unlocked.
- [ ] **Queue ordering:** delay the initial queue-state request until after a newer push and confirm the stale snapshot neither replaces Recent recordings nor triggers a History reload.
- [x] Resume banner: quit mid-transcription → relaunch shows “Resume N pending transcriptions” (no auto-resume); Resume enqueues; Cancel in Recent recordings marks failed “Cancelled by user” and drops from resume count.
- [x] GPU install / model download while a job is queued: fail-fast with “N recordings are queued…” (no multi-minute wait).
- [ ] With speaker identification ready, verify a new recording uses speaker-guided transcription and does not leave hidden `.*.guided.*.tmp.md` files after success, failure, or relaunch.
- [ ] Start summary generation, immediately hover/click the active Generate Summary button, and verify cancellation leaves the transcript unchanged and no summary sidecars are orphaned without metadata.
- [ ] Fill 15/60-minute RSS/disk baselines in `docs/initiatives/LONG_RECORDING_SAFETY.md` before claiming Task 10 2h/4h evidence.

## Capture modes (v2.9) — hardware acceptance matrix

Automated tests establish the contract; this matrix is the hardware gate. Run
the whole block per platform and record the date + build.

**Lane close (2026-09-05):** remaining unchecked rows are **won't do**. Independent
mixed-mic speech stays PARTIAL; 60 s recordings, packaged rebuilds, screen
reader, quit-drain, and leftover Linux edge rows are not required for merge.

The primary `Start Recording` button is always `mic-and-desktop`. The two
single-source modes come from the split-button disclosure menu.

macOS 14+ arm64 development evidence for this matrix was recorded 2026-09-05
on `feature/v2.9-capture-modes` (`35b7583`); Windows x64 development evidence
was recorded 2026-09-05 (`e82e179`). Details live in
[`V2_9_DEPENDENCY_COMPATIBILITY.md`](../../docs/development/V2_9_DEPENDENCY_COMPATIBILITY.md).
Durations were ~12–18 s rather than 60 s. Linux CachyOS recorder evidence is in
the same document (2026-09-04); Linux renderer smoke was recorded 2026-09-05
(`439d5db`). Mixed-mic independent speech on Linux remains partial.

### Per platform — `mic-and-desktop` (default regression)

- [ ] Windows / [ ] macOS / [ ] Linux — Record 60s with mic speech **and** browser audio playing; stop; both sources are audible in the saved Opus and both appear in the transcript.
- [x] Windows / [x] macOS / [x] Linux — Status pill reads `Recording mic + system audio…`; **both** visualizer tracks are visible and moving.
- [x] Windows / [x] macOS / [x] Linux — Discard mid-recording: no meeting persisted, no transcription enqueued, status returns to Ready.
- [ ] Windows / [ ] macOS / [ ] Linux — Kill the app mid-recording; relaunch recovers the capture and the recovered file contains both sources.

### Per platform — `mic-only`

- [ ] Windows / [ ] macOS / [ ] Linux — Record 60s with browser audio playing loudly; the saved file contains **no** system audio at all.
- [x] macOS — **No** Screen Recording or System Audio Recording prompt appears, and no screen-recording indicator lights up.
- [x] Windows / [x] macOS / [x] Linux — Status pill reads `Recording mic only…`; the System visualizer track is **absent** (not a flat line).
- [x] Windows / [x] macOS / [x] Linux — No `NO_DESKTOP_AUDIO_CAPTURED` warning and no “check permissions” warning appears in the log.
- [x] macOS — With the bundled `audiocapture-helper` renamed away (or on macOS 12), `mic-only` still **starts and saves**; only desktop-requesting modes are blocked.
- [x] Windows / [x] macOS / [ ] Linux — Stop, Discard, and interrupted-capture recovery all work; transcription enqueues normally.

### Per platform — `desktop-only`

- [ ] Windows / [ ] macOS / [ ] Linux — Record 60s of browser audio while **speaking into the mic**; the saved file contains **no** microphone audio.
- [ ] macOS — **No** microphone prompt appears and the orange microphone indicator never lights up (check Control Center).
- [x] Windows / [x] Linux — OS mic-in-use indicator (Windows privacy icon / Pulse client list) never shows AvaNevis using the microphone.
- [x] Windows / [x] macOS / [x] Linux — Status pill reads `Recording system audio only…`; the Mic visualizer track is **absent**.
- [x] Windows / [x] macOS / [x] Linux — No warning claims “saved recording contains microphone audio only”.
- [x] macOS — Confirm `helperCaptureBackend=coreaudio_tap` on 14.2+, and that **browser speech reaches the transcript** (not only the level meter). This is the one-sided-stereo/mono-downmix path.
- [x] Windows / [x] macOS / [ ] Linux — Stop, Discard, and interrupted-capture recovery all work; the recovered file is desktop audio.
- [ ] Linux — Switch the audio output device mid-recording (vanished monitor): the recording stays desktop-primary, earlier desktop frames are kept, and the warning does **not** offer a microphone fallback.
- [ ] macOS — Force a late helper failure mid-recording: the failure is terminal (no silent microphone-only save) and the capture stays recoverable.
- [x] Windows — Silent WASAPI loopback with **no desktop frames**: stop fails with `DESKTOP_ONLY_NO_AUDIO_MESSAGE`; no meeting saved. **Accepted 2026-09-05** (keep the structured empty-spool failure).
- [x] macOS — Muted CoreAudio tap still **delivers silence frames**: stop succeeds with a quiet Opus (empty transcript). **Accepted 2026-09-05** as frame delivery, not an empty spool.
- [ ] Linux — Empty desktop-only spool (no frames): stop fails with the same structured message rather than saving an empty meeting or hanging.
- [x] Linux — Select `None (microphone only)` as the desktop source, then choose `Record Desktop Only`: blocked at preflight with “Select a desktop audio source for a desktop-only recording.”, **not** an internal capture-manifest error.
- [ ] Windows / [ ] macOS — On a machine with **no** input devices at all, `desktop-only` still starts and saves (argv must not carry an empty `--mic`).

### Keyboard / focus (per platform)

- [x] Tab to the disclosure button; `Enter` and `Space` both open the menu and focus the first item.
- [x] `ArrowDown`/`ArrowUp` wrap through both items; `Home`/`End` jump to first/last.
- [x] `Escape` closes the menu and returns focus to the disclosure button — both with focus inside the menu and with focus back on the toggle.
- [x] `Tab` from inside the open menu closes it and returns focus to the toggle (no orphaned open menu).
- [x] Clicking elsewhere in the window closes the menu; switching apps (window blur) closes it.
- [x] While `starting`/`countdown`/`recording`/`stopping`/`cancelling`, the disclosure button is disabled and the menu cannot be opened; a menu left open when the state changes is force-closed and cannot start a recording.
- [ ] Screen reader (Narrator / VoiceOver / Orca) announces the disclosure as a collapsed menu button and reads both items.

### Cross-process / lifecycle (per platform, any single-source mode)

- [x] Reload the renderer mid-recording: the hydrated window restores the **correct** status copy and visualizer tracks for the active mode (not the two-source default).
- [ ] Quit mid-recording and accept the drain: the meeting is persisted once and transcription enqueues.
- [x] Discard during startup (before `recording_started`): no meeting, no orphan capture directory.
- [x] Fixture transcription of each mode's output produces a sensible transcript.

## v0.5.1 Audio-only Recordings And Record Banner

Start each row without a transcription model installed unless it says otherwise. Run on packaged Windows, macOS and Linux builds. First-launch setup and the Downloads indicator are in the [add-ons checklist](local-ai-addons-checklist.md#v051-onboarding-downloads-chat-and-cuda-13-upgrade).

- [ ] **Start without a transcription model:** Every start shows “No transcription model is set up” with **Cancel**, **Record audio only** and **Set up transcription**. Cancel starts nothing. **Set up transcription** opens **Settings → Transcription** without choosing an engine and does not record. With one engine chosen but not set up and another ready, the prompt names the chosen engine and offers **Open Transcription settings**.
- [ ] **Record audio only:** Record and stop. The recording is saved and plays, Recent recordings shows **Audio only**, and nothing is queued. Repeat for mic-only and desktop-only capture.
- [ ] **Transcribe later:** In History, the recording offers **Set up transcription**, then **View progress** during setup, then **Transcribe** when Parakeet is ready. The transcript is correct, and Copy, Export and Summary become available.
- [ ] **No automatic queueing:** Finish Parakeet setup and relaunch. Audio-only recordings stay untranscribed until you select **Transcribe**, and they are not counted in the resume banner.
- [ ] **Start during setup:** While Parakeet downloads, Start says it is still being set up and offers **View progress** and **Record audio only**. The download continues while you record.
- [ ] **Damaged Parakeet:** With model files missing, the prompt and banner offer **Repair Parakeet**. After a failed setup, or when the chosen device is unavailable, the prompt offers **Open Transcription settings**.
- [ ] **Quit and crash:** Quit during an audio-only recording. On a second run, force-kill the app and recover at the next launch. Both recordings are saved as **Audio only** with no transcription queued.
- [ ] **Discard:** Select **Discard** during an audio-only recording and confirm. Nothing appears in History.
- [ ] **Banner order:** The Record tab shows one banner at a time: Parakeet (no dismiss button), then **Label speakers automatically** once Parakeet is ready, then **Set up Summaries & Chat**. Dismissed banners stay dismissed after a relaunch. If an installed summary model is damaged, **Repair Summaries & Chat** replaces the setup banner and has no dismiss button. Add-ons the hardware cannot run are skipped.
- [ ] **Parakeet ready:** Start records at once with no prompt, and the recording is transcribed as usual.

## Related guardrails

- Compare recorder failure-mode output with the `NO_DESKTOP_AUDIO_CAPTURED` messages in `tests/js/main-process-helpers.test.js` when desktop capture degrades to mic-only.
- Compare recorder failure-mode output with the Screen Recording messages in `tests/js/main-process-helpers.test.js` when Screen Recording permission is missing.
- Use `tests/manual/recording-transcription-regression-checklist.md` for the minimum pre/post-change validation pass.
