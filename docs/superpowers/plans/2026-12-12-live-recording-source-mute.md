# Live Recording Source Mute (Mic / Desktop Audio) Implementation Plan (`H-17`)

**Goal:** Let users toggle **Microphone** and **Desktop Audio** mute independently while a recording is actively running, stopping capture of the muted source immediately without breaking A/V timeline sync, introducing clicks, or touching native Swift/Rust helpers.

**Approach:** Keep OS capture streams open and synced across all three platforms, and gate each track inside Python (`backend/audio/mute_gate.py`) by replacing muted PCM with zeros (with a short linear edge fade) **before** `TrackSpool.append()` and level calculation. Drive mute changes from main-process IPC (`set-recording-source-mute`) over exact-token stdin commands (`mute_mic`, `unmute_mic`, `mute_desktop`, `unmute_desktop`) with structured stdout acknowledgement (`source_mute_changed`). Mount the live toggles directly inside the `781e9ac` `#audio-visualizer` `88px` track-label column and wire them into the existing `AudioVisualizer.setSourceMuted(sourceId, muted)` hook.

**Constraints:**
- **Privacy (zero-leak guarantee):** While a source is muted, zero real audio samples from that source may be written to `{stem}.capture/` track spools, deferred desktop queues, or the final `.opus` mix, and reported levels must be `0.0`.
- **Timeline sync & spool invariants (`docs/development/contracts/recording.md`):** Never close/reopen OS audio streams mid-recording or drop frames from spools (which would shift post-mute audio out of sync and risk device/permission failures). Preserve separate durable mic/desktop spools, post-stop mixing, `stop`/`cancel` first-command-wins, and interrupted-capture recovery.
- **Zero native/dependency/bundle churn:** Do **not** modify `swift/AudioCaptureHelper/` (preserving the already-notarized macOS helper), `native/speakrs-cli/`, or any Python/npm dependencies or lockfiles.
- **IPC & facade invariants (`docs/development/contracts/ipc.md`):** Update owning main service, `src/preload.js`, every renderer caller, and `tests/js/ipc-contract-snapshot.test.js` together. Keep `src/main-process-helpers.js` export key set unchanged.
- **Design alignment (`781e9ac`):** Reuse `#audio-visualizer` (`--track-label-width: 88px`), existing dark-theme CSS tokens, `AudioVisualizer.setSourceMuted(sourceId, muted)`, and `prefers-reduced-motion` handling. Load `.agents/skills/frontend-design/SKILL.md` before UI edits.

---

## Architecture Overview

```text
Renderer (#mic-mute-btn / #desktop-mute-btn in #audio-visualizer)
  │ window.electronAPI.setRecordingSourceMute({ sessionId, source, muted })
  ▼
Main Process (src/main/recorder-service.js)
  │ validates: trusted sender, state === 'recording', sessionId match,
  │            source in activeCaptureMode, !stopCommandSent && !cancelCommandSent
  │ writes exact-token line to child stdin: mute_mic | unmute_mic | mute_desktop | unmute_desktop
  │ updates publishedCaptureState.mutedSources & notifies recording-presence-service
  ▼
Python Recorder Child (windows_recorder.py / macos_recorder.py / linux_recorder.py)
  │ input_listener(): parses exact token via recorder_stdin.py;
  │                   mute tokens update recorder state and CONTINUE loop (never set stop_event)
  │ capture callback / sink / loop: SourceMuteGate zeroes PCM (+ ~5 ms edge fade) BEFORE
  │                                 TrackSpool.append() and level calculation
  │ emits stdout JSON: {"type":"event","event":"source_mute_changed",
  │                     "source":"mic"|"desktop","muted":bool,
  │                     "micMuted":bool,"desktopMuted":bool,"message":"..."}
  ▼
Main Process → Renderer
  │ recorder-output-helpers.js (getRecorderEventAction) parses source_mute_changed
  │ reconciles publishedCaptureState.mutedSources, updates tray tooltip/status
  │ pushes 'recording-mute-state-changed' → renderer updates buttons, status pill,
  │ top-bar presence pill, and audioVisualizer.setSourceMuted(source, muted)
```

### Key Architectural Decisions

1. **Zero-fill in Python spools (not stream pause/close):**
   - Closing OS streams mid-session breaks mic/desktop sample alignment, risks Windows WASAPI/Bluetooth exclusive-mode reopen failures, triggers macOS helper restart latency/permission friction, and risks Linux PipeWire `DESKTOP_AUDIO_RESOURCE_EXHAUSTED`.
   - Zero-filling before `TrackSpool.append()` guarantees 100% timeline sync, keeps callback-health monitors and Linux Pulse vanished-monitor watchdogs working normally, preserves crash recovery seamlessly, and writes zero real speech/system audio to disk while muted.
2. **Short edge fade (~5 ms, 240 frames @ 48 kHz) in shared `SourceMuteGate`:**
   - Avoids audible pops/clicks at mute and unmute transitions while still completing the mute ramp inside a single capture buffer (<= 5 ms).
   - Handles both Windows `int16` byte buffers and macOS/Linux contiguous `float32` numpy arrays cleanly with zero extra allocations on the steady-state unmuted fast path and a cached zero buffer on the steady-state muted path.
3. **Exact-token stdin protocol (no JSON on stdin, no substring match):**
   - Extend `backend/audio/recorder_stdin.py` with four exact tokens (`mute_mic`, `unmute_mic`, `mute_desktop`, `unmute_desktop`) strictly separated from terminal commands (`stop`, `cancel`).
   - Mute commands are **idempotent** and **non-terminal**: `input_listener()` must never set `stop_event` or overwrite `stdin_command["cmd"]` when handling a mute token.
4. **Keep `levels` JSON byte-stable; acknowledge via `event`:**
   - Keep `{"type":"levels","mic":...,"desktop":...}` unchanged so existing contract tests and level parsing stay untouched. Use `{"type":"event","event":"source_mute_changed",...}` for child confirmation and keep `getRecorderEventAction` as the parser seam (zero new exports in `src/main-process-helpers.js`).
5. **Muting both sources or the sole active source is allowed (with unmistakable UI state):**
   - Users can mute Mic, Desktop, or both simultaneously (acting as a timeline-preserving privacy mute).
   - Muting in `mic-only` or `desktop-only` likewise writes silence frames.
   - To prevent accidental silent recordings, both the Record card status pill (`#status-text`), the top-bar presence pill (`#recording-presence`, visible on History/Chat/Settings tabs), and the tray tooltip reflect active mute state (with a distinct muted/warning tone when all active sources are muted).
   - Silent (all-zero) tracks are already safe in `backend/audio/streaming_post_processor.py` (`peak == 0` keeps `scale = 1.0`).
   - On Windows `desktop-only`, if desktop is muted while no desktop audio is playing, WASAPI loopback still emits no callbacks and Stop continues to fail cleanly with `DESKTOP_ONLY_NO_AUDIO_MESSAGE` per `recording.md`; if desktop audio is playing while muted, zero-filled frames are committed as silence.
6. **macOS desktop audio sink & level-poll gotcha:**
   - Both `SwiftAudioCapture` (CoreAudio tap + Swift SCK) and `ScreenCaptureKitHelper` (PyObjC SCK) route desktop PCM through `macos_recorder._desktop_audio_sink(chunk)`, while `_record_desktop()` reads `desktop_capture.latest_audio_chunk` for levels.
   - Muting inside `_desktop_audio_sink` AND forcing `self.desktop_level = 0.0` in `_record_desktop()` / `get_audio_levels()` when desktop is muted covers all three macOS desktop backends with **zero changes to `swift/AudioCaptureHelper/`**.
7. **Windows deferred desktop queue & startup listener race:**
   - In `windows_recorder.py`, apply the desktop mute gate in `_desktop_callback` **before** `_enqueue_deferred_desktop_locked()` and `_append_desktop_spool_chunk()` so real desktop PCM captured while muted is never queued or flushed later.
   - Because `windows_recorder.py` starts `input_thread` right before constructing `AudioRecorder`, guard mute dispatch in `input_listener()` when `recorder is None` (or hold state in a shared thread-safe mute state object passed to `AudioRecorder`).

---

## Tasks

### Task 1: Python Mute Gate, Exact-Token Stdin Commands & Platform Recorders

**Files:**
- Create `backend/audio/mute_gate.py`
- Modify `backend/audio/recorder_stdin.py`
- Modify `backend/audio/windows_recorder.py`
- Modify `backend/audio/macos_recorder.py`
- Modify `backend/audio/linux_recorder.py`
- Create `tests/python/test_recorder_mute_gate.py`
- Modify `tests/python/test_recorder_stdin.py` (or add stdin command coverage if separate), `tests/python/test_linux_recorder.py`, and existing Windows/macOS recorder unit tests

**Implementation:**
1. **`backend/audio/mute_gate.py`:**
   - Implement a thread-safe `SourceMuteGate(sample_rate=48000, fade_ms=5.0)` with `set_muted(muted: bool) -> bool` (returns whether state changed), `is_muted() -> bool`, `process_float32(frames: np.ndarray) -> np.ndarray`, and `process_int16_bytes(pcm_bytes: bytes, channels: int) -> bytes`.
   - Fast paths: unmuted & idle returns input untouched; muted & idle returns zero buffer of identical shape/length without reading input values.
   - Transitions: apply a linear fade-out on mute-enter and fade-in on mute-exit across `fade_frames = max(1, int(sample_rate * fade_ms / 1000))` frames (bounded by chunk length; if a chunk finishes the fade-out, remaining samples in that chunk are zeroed).
   - Provide a small `RecorderMuteController` holding `mic` and `desktop` gates (aware of `include_mic` / `include_desktop`) so all three recorders share identical semantics and snapshot helpers (`get_state() -> {"micMuted": bool, "desktopMuted": bool}`).
2. **`backend/audio/recorder_stdin.py`:**
   - Add constants `RECORDER_STDIN_MUTE_MIC = "mute_mic"`, `RECORDER_STDIN_UNMUTE_MIC = "unmute_mic"`, `RECORDER_STDIN_MUTE_DESKTOP = "mute_desktop"`, `RECORDER_STDIN_UNMUTE_DESKTOP = "unmute_desktop"`.
   - Keep `parse_recorder_stdin_command(line)` returning exact terminal commands (`stop` / `cancel`) unchanged for backwards compatibility, and add `parse_recorder_stdin_control(line)` (or return structured control tuple/dict) so `input_listener()` distinguishes terminal commands (`stop`/`cancel` → set `stop_event` and break) from mute commands (`(source, muted)` → call `recorder.set_source_muted(source, muted)` and continue loop).
   - Unknown/malformed lines continue to return `None` and are ignored safely.
3. **Wire all three platform recorders (`windows_recorder.py`, `macos_recorder.py`, `linux_recorder.py`):**
   - Add `set_source_muted(self, source: str, muted: bool)` on each recorder: ignores unrequested sources (`not self.include_mic` / `not self.include_desktop`), updates the corresponding `SourceMuteGate`, resets `self.mic_level = 0.0` or `self.desktop_level = 0.0` immediately on mute, and emits `source_mute_changed` via `_send_event_message(...)` with `source`, `muted`, `micMuted`, `desktopMuted`.
   - **Windows:** Gate `in_data` in `_mic_callback` and `_desktop_callback` before level calculation, `TrackSpool.append()`, and `_enqueue_deferred_desktop_locked()`. Keep `mic_total_bytes` / `mic_first_capture_time` / `frame_position` advancing normally. Guard `input_listener()` if `recorder is None`.
   - **macOS:** Gate `indata` in `_record_microphone`'s `audio_callback` before `self._mic_spool.append(pcm)` and level computation. Gate `chunk` in `_desktop_audio_sink` before `self._desktop_spool.append(pcm)`. In `_record_desktop()` level polling and `get_audio_levels()`, return `0.0` for any muted source. Do not touch `swift/AudioCaptureHelper/`.
   - **Linux:** Gate `frames` in `_record_microphone` and `_record_desktop` after `_normalize_capture_frames` and before `spool.append(frames.tobytes())` and level calculation. Keep `_monitor_still_listed()` watchdog active while muted.
   - Ensure `levels` stdout payload stays `{"type": "levels", "mic": ..., "desktop": ...}`.

**Validation:**
- `npm run test:python-syntax`
- Focused Python tests: `.venv/bin/pytest tests/python/test_recorder_mute_gate.py tests/python/test_linux_recorder.py` (plus Windows/macOS recorder test modules) verifying:
  - Exact-token parsing rejects substrings (`mute_mic_now`, `stop_mute_mic`) and mute tokens never trigger `stop`/`cancel`.
  - Muted chunks write strictly zero bytes to `TrackSpool` (real PCM never appears on disk), preserve exact frame counts/duration, and ramp cleanly across edges.
  - All-muted mic/desktop spools finalize cleanly through `streaming_post_processor.py` without division-by-zero or distortion.

---

### Task 2: Main-Process IPC, Authoritative State, Preload & Presence

**Files:**
- Modify `src/main-process/recorder-output-helpers.js`
- Modify `src/main/recorder-service.js`
- Modify `src/main/recording-presence-service.js`
- Modify `src/preload.js`
- Modify `tests/js/ipc-contract-snapshot.test.js`
- Modify `tests/js/recorder-event-contract.test.js`
- Modify `tests/js/main-process-helpers.test.js`
- Modify `tests/js/recording-presence-service.test.js` (or matching tray/presence test)
- Modify/add tests in `tests/js/recorder-service*.test.js`

**Implementation:**
1. **`src/main-process/recorder-output-helpers.js`:**
   - Add `case 'source_mute_changed':` in `getRecorderEventAction(eventPayload)` returning normalized `muteState: { source, muted, micMuted, desktopMuted }` (with `progressMessage: null` so mute toggles do not spam the progress log). Do **not** alter `src/main-process-helpers.js` export keys.
2. **`src/main/recorder-service.js`:**
   - Extend `publishedCaptureState` with `mutedSources: { mic: false, desktop: false }` and `desktopDegraded: false` (or keep `desktopDegraded` alongside `captureMode` so hydrated renderers also know if desktop capture failed mid-session). Reset both to defaults on every new start, stop completion, cancel completion, and idle transition.
   - Register `ipcMain.handle('set-recording-source-mute', async (event, options = {}) => ...)`:
     - Enforce `assertTrustedRendererSender(event)`.
     - Validate `publishedCaptureState.state === 'recording'`, `!stopCommandSent && !cancelCommandSent`, and active `pythonProcess?.stdin && !pythonProcess.stdin.destroyed` (else return `{ success: false, code: 'RECORDING_NOT_ACTIVE', ... }`).
     - Validate `Number.isInteger(options.sessionId) && options.sessionId === activeRecordingSessionId` (else return `{ success: false, code: 'RECORDING_SESSION_MISMATCH', ... }`).
     - Validate `options.source === 'mic' || options.source === 'desktop'` and `typeof options.muted === 'boolean'` (else return `{ success: false, code: 'INVALID_MUTE_REQUEST', ... }`).
     - Reject muting an unrequested or degraded source (e.g., `desktop` in `mic-only` or after `desktopDegraded`, `mic` in `desktop-only`) with `{ success: false, code: 'RECORDING_SOURCE_UNAVAILABLE', ... }`.
     - Write `${muted ? 'mute' : 'unmute'}_${source}\n` to `pythonProcess.stdin` inside `try/catch`; update `publishedCaptureState.mutedSources`, publish to `onCaptureStateChanged`, and return `{ success: true, sessionId, mutedSources: { ...publishedCaptureState.mutedSources } }`.
   - When `source_mute_changed` arrives on child stdout, reconcile `publishedCaptureState.mutedSources`, notify `onCaptureStateChanged`, and emit `sendToRenderer('recording-mute-state-changed', { sessionId, mutedSources, source, muted })`.
   - When a late desktop failure warning (`DESKTOP_RECORDING_FAILED`, `DESKTOP_MONITOR_VANISHED`, `DESKTOP_SPOOL_FAILED`, `DESKTOP_AUDIO_FAILED`) arrives during recording, mark `desktopDegraded = true` and push updated state so the renderer disables the desktop mute control cleanly.
3. **`src/main/recording-presence-service.js`:**
   - Update `buildTrayView(captureState, now)` so while `state === 'recording'` and any active source is muted, the tray tooltip and status label show the mute state (e.g., `AvaNevis - Recording (Mic muted, 02:14)` or `AvaNevis - Recording (Muted, 02:14)`). Keep idle/starting/stopping/cancelling views unchanged.
4. **`src/preload.js`:**
   - Expose `setRecordingSourceMute: (options = {}) => ipcRenderer.invoke('set-recording-source-mute', options)` and `onRecordingMuteStateChanged: (callback) => addListener('recording-mute-state-changed', callback)`.
5. **Snapshot & contract tests:**
   - Update `tests/js/ipc-contract-snapshot.test.js`, `tests/js/recorder-event-contract.test.js`, and `tests/js/main-process-helpers.test.js` in the same change.

**Validation:**
- Focused JS tests: `node scripts/run-js-tests.js tests/js/ipc-contract-snapshot.test.js tests/js/recorder-event-contract.test.js tests/js/main-process-helpers.test.js` plus recorder-service & presence tests.

---

### Task 3: Renderer UI (Aligned with `781e9ac`), Pure Helpers & Accessibility

**Skill to load first:** `.agents/skills/frontend-design/SKILL.md`

**Files:**
- Modify `src/renderer/index.html`
- Modify `src/renderer/styles.css`
- Modify `src/renderer/recording-state-helpers.js`
- Modify `src/renderer/app.js`
- Modify `tests/js/recording-state-helpers.test.js`
- Modify `tests/js/renderer-helper-characterization.test.js`
- Modify `tests/js/audio-visualizer.behavioral.test.js`
- Add/update behavioral renderer tests covering live mute toggle, hydration, degraded desktop disable, and status/presence copy

**Implementation:**
1. **Pure helpers (`src/renderer/recording-state-helpers.js`):**
   - Add `normalizeMutedSources(mutedSources)` returning `{ mic: Boolean(...), desktop: Boolean(...) }`.
   - Extend `getRecordingSourceStatusText(captureMode, mutedSources)` (defaulting `mutedSources` to `{ mic: false, desktop: false }` so existing single-argument callers stay 100% compatible):
     - Dual-source unmuted: `'Recording mic + desktop audio…'`
     - Dual-source mic muted: `'Recording desktop audio (mic muted)…'`
     - Dual-source desktop muted: `'Recording mic (desktop muted)…'`
     - All active sources muted (both in `mic-and-desktop`, or sole active source in `mic-only`/`desktop-only`): `'Recording muted (silence)…'`
   - Extend `getRecordingPresenceView(recordingState, elapsedText, mutedSources, captureMode)` (optional params with safe defaults) so the top-bar `#recording-presence` pill surfaces a concise mute suffix (e.g., `'Recording · Mic muted'`, `'Recording · Desktop muted'`, `'Recording · Muted'`) and a `'recording-muted'` modifier when all active sources are muted.
   - Add `getSourceMuteButtonView({ source, muted, available, disabled })` returning `{ disabled, pressed, ariaLabel, title, canvasAriaLabel, tone }`.
2. **Markup (`src/renderer/index.html`) — preserving `781e9ac` geometry:**
   - Replace `<span class="track-label">` inside `#mic-visualizer-track` and `#desktop-visualizer-track` with interactive `<button type="button" id="mic-mute-btn" class="track-label track-mute-btn" aria-pressed="false" aria-label="Mute microphone" title="Mute microphone">` and `#desktop-mute-btn` containing paired unmuted/muted SVGs (toggled via `hidden`) + `<span>Mic</span>` / `<span>Desktop</span>`.
   - Keep `--track-label-width: 88px` (or widen minimally to `92px` only if needed for crisp pill padding so both rows stay flush without squeezing `#audio-visualizer` at `880px` breakpoint).
3. **Styling (`src/renderer/styles.css`):**
   - Style `.track-mute-btn` as a subtle dark-theme interactive control matching `781e9ac`'s aesthetic: min hit-target height `28px`–`30px`, crisp hover/focus-visible ring, clear `.is-muted` state (slashed icon + distinct amber/crimson or subdued muted chip treatment so muted tracks stand out immediately from active trace colors), and `.is-muted` styling on `.visualizer-track` (dimmed border/surface cue around the quiet centerline).
   - Add subtle warning tint on `#recording-presence.is-all-muted` and `#status-indicator.muted` when all active sources are muted.
4. **Controller wiring (`src/renderer/app.js`):**
   - Track `activeRecordingMutedSources = { mic: false, desktop: false }` and `activeDesktopDegraded = false`; reset on start/stop/cancel/error.
   - On `#mic-mute-btn` / `#desktop-mute-btn` click: guard against in-flight double-click per source, call `window.electronAPI.setRecordingSourceMute({ sessionId: activeRecordingSessionId, source, muted: !current })`, apply returned `mutedSources` to buttons, `audioVisualizer.setSourceMuted(source, muted)`, `#status-text`, and `#recording-presence`. On rejection, revert UI to authoritative state and show a non-intrusive status/warning message.
   - Subscribe to `window.electronAPI.onRecordingMuteStateChanged` (registered via `registerCleanup`) to stay synchronized with child confirmation / external updates.
   - On `getRecordingState()` hydration (page reload during recording), restore `mutedSources` and `desktopDegraded` into buttons, visualizer (`setSourceMuted`), status pill, and presence pill.
   - Disable both mute buttons immediately when entering `stopping` or `cancelling` (and disable `#desktop-mute-btn` if a late desktop-failure warning occurs).

**Validation:**
- `npm run test:syntax`
- Focused JS tests: `node scripts/run-js-tests.js tests/js/recording-state-helpers.test.js tests/js/renderer-helper-characterization.test.js tests/js/audio-visualizer.behavioral.test.js`

---

### Task 4: Contracts, Full Regression & Cross-Platform `H-9` Hardware Qualification

**Files:**
- Modify `docs/development/contracts/recording.md` (document exact-token stdin mute commands, zero-fill spool rule, and `source_mute_changed` event)
- Modify `docs/development/contracts/ipc.md` (add `set-recording-source-mute` and `recording-mute-state-changed` to `recorder-service.js` channel ownership)
- Modify `tests/manual/recording-smoke-checklist.md` (add live mic/desktop mute verification row)

**Validation:**
- `npm run test:all` (exit `0`) and `python3 scripts/agents/validate_setup.py` (exit `0`).
- **macOS (Apple Silicon — run right after implementation):** `npm run build:mac:dir` + `npm run verify:mac:packaged`; live disposable-profile dual-source recording toggling Mic mute and Desktop mute mid-recording, verifying (1) live waveform flattens to quiet centerline on the muted track only, (2) saved `.opus` audio contains silence during muted intervals and crisp speech/browser audio before & after with intact A/V sync, (3) transcript omits speech spoken while Mic was muted and includes speech spoken after unmuting, and (4) `helperCaptureBackend=coreaudio_tap` is unchanged.
- **Linux (CachyOS — folded into remaining Linux `H-9`):** same live PipeWire mic + desktop mute smoke in the packaged `AppImage`.
- **Windows (RTX 4070 — folded into Windows `H-9`):** same live WASAPI mic + loopback mute smoke in the packaged NSIS/MSIX build (including toggling desktop mute before and during active system playback to verify `_deferred_desktop_chunks` and sparse callback handling).
