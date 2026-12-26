# Recording contract

Recorder control flow is structured line-delimited JSON on stdout (`levels`, `event`, `warning`, `error`); stderr is diagnostics only. Update platform recorders, `recorder-service`, output helpers/facade, and recorder-contract tests together. Stdin accepts only exact terminal tokens (`stop`, `cancel`), the non-terminal `begin_capture` (see "Held start") and exact non-terminal live source-mute tokens (`mute_mic`, `unmute_mic`, `mute_desktop`, `unmute_desktop`); stop failures emit structured `success:false` with a recoverable path when one exists.

Capture is separate durable mic/desktop spools, mixed only after stop at 48 kHz stereo/mono-compatible Opus. Never restore whole-session RAM mixing. Discard never persists/enqueues, tombstones before cleanup (or, when the mark cannot be written, deletes the audio first and the manifest last), and cannot resurrect a discarded session. Stop/cancel are first-command-wins; preserve session IDs, quit result sharing, power-save blocking, state transitions, bounded cancellation, and never auto-stop for disk space/reminders.

Platform policy is deliberate: Windows emits `audioPath`; macOS/Linux emit `outputPath`; parsing accepts both. A desktop source lost while recording keeps its committed desktop frames on macOS and Linux (see "Lost sources"). The Linux long-lived locked Pulse watch client must never be closed during `source_list`, exact device resolution is required, and post-stop capture-thread exceptions are teardown noise. Desktop-only with no committed desktop frames fails stop with `DESKTOP_ONLY_NO_AUDIO_MESSAGE` and must not save an empty meeting; backends that still deliver silence frames (macOS CoreAudio tap at volume 0) save a quiet file. Preserve recorder temp recovery and never scan `.pcm.tmp` as a meeting.

## Recorder stdout control

Recorder **control flow** rides structured **stdout** JSON — `levels`, `event`, `warning`, `error` — parsed line-by-line by `parseRecorderStdoutChunk`. **stderr is diagnostics-only and must never drive startup stages, warnings, errors, or recording-start state.**

Change startup/progress in `backend/audio/windows_recorder.py`, `macos_recorder.py`, or `linux_recorder.py` and you must update, together: `src/main/recorder/start-recording.js` (start), `start-output.js` (output) and `stop-cancel.js` (stop and cancel), `src/main-process/recorder-output-helpers.js` (and the `src/main-process-helpers.js` re-export), `tests/js/main-process-helpers.test.js`, `tests/js/recorder-event-contract.test.js`. The migration in `docs/completed/json-based-events.md` is complete; do not partially revert it.

- Stop-stage events, both platforms: `post_processing_started`, `audio_normalizing`, `audio_mixing`, `audio_encoding`, `post_processing_complete` — forwarded as `recording-progress`.
- Stdin control is **exact-token only** (`line.strip().lower()`): terminal commands (`stop`, `cancel`) terminate capture; live mute commands (`mute_mic`, `unmute_mic`, `mute_desktop`, `unmute_desktop`) are idempotent, non-terminal (never set `stop_event` or overwrite `stdin_command`), and emit `{"type":"event","event":"source_mute_changed","source":"mic"|"desktop","muted":bool,"micMuted":bool,"desktopMuted":bool,"message":"..."}` on stdout without spamming `recording-progress`.
- Live source mute keeps OS audio streams open and timeline-synced across all three platforms. Each recorder gates muted PCM via `backend/audio/mute_gate.py` (`SourceMuteGate`, ~5 ms linear edge fade to avoid pops/clicks) **before** `TrackSpool.append()`, Windows `TrackPlacement.add()`, and level computation so zero real audio samples from a muted source reach disk after the ~5 ms edge fade-out and reported levels are `0.0`. `levels` JSON is `{"type":"levels","mic":...,"desktop":...}` and may carry `micOverdueMs` (see "Levels and arriving audio"); nothing else is added to it.
- Final JSON: Windows emits `audioPath`, macOS and Linux emit `outputPath`. Stop parsing accepts both.
- Stop/finalize **failures must still emit a structured `success:false` payload** carrying a recoverable path when a final or temp file exists. Never exit with only a stderr traceback.
- Windows: set `_final_output_path` immediately after compress succeeds, guard temp unlink with `OSError`, and emit the success JSON **before** `cleanup()` (`pa.terminate()`).
- macOS: a late desktop-capture failure (after a successful start) warns, and the microphone goes on. Only mic-thread failure is a hard stop failure. The desktop audio before the failure is kept: see "Lost sources".
- Linux: late desktop loss is a vanished Pulse monitor (`source_list()` no longer lists the selected `pulse-monitor:`). SoundCard may keep returning silence with no exception — poll `source_list()` over **one long-lived** watch client (never a new `pulsectl.Pulse` per poll) and warn. A late desktop loss **keeps the desktop frames already committed** and mixes them truncated at the last real frame: switching audio output mid-meeting is routine on Linux, so `_close_desktop_spool` (`source_loss.py`, shared with macOS) excludes the desktop track only on a *spool* failure, never on a capture-side loss. The warning copy must say the earlier desktop audio is kept. Mic-thread failure is fatal. Desktop startup failure is warning + mic-only.
- Linux capture threads block inside `recorder.record()`, so stop can close and commit a spool underneath them. Re-check `_get_running()` after every `record()` return **and** after an `append()` that returns `False` — otherwise a closed-at-stop spool is misreported as a writer stall, `stop_recording` sees an async failure, and finalization is skipped on an otherwise complete meeting. For the same reason a capture-thread exception raised **after** stop/cancel already cleared the running flag is teardown noise (usually the SoundCard recorder's `__exit__`): log it to stderr and return. Setting `_error_event` there makes `stop_recording` take the async-failure branch *after* the spools are closed, skipping `finalize_capture` and reporting `RECORDING_THREAD_FAILED` with `duration: 0` on a complete meeting. The desktop equivalent must not emit a phantom `DESKTOP_RECORDING_FAILED` — on Discard it would contradict the `cancelled: true` result.
- The Linux vanished-monitor watch client is shared mutable native state. `_close_watch_pulse()` must hold `_watch_pulse_lock` **across** `close()`, and `_watch_source_names()` must hold it across `source_list()` — stop and cancel only join capture threads with a bounded timeout, so a stalled thread can still be inside libpulse when the main thread tears the client down, and freeing a mainloop under an in-flight call is a native use-after-free, not a catchable error. `_close_watch_pulse(final=True)` latches the client closed so a late loop iteration cannot reconnect; the desktop loop must re-check `_get_running()` / `_desktop_give_up` **before** the vanish probe so stop never emits `DESKTOP_MONITOR_VANISHED` on the way out.
- Linux device resolution is exact-match only: SoundCard's `get_microphone()` matches by substring, so a fallback that resolves to a different `id`/`name` than the requested Pulse source must raise rather than silently record the wrong device.
- Pulse port availability comes back as `pulsectl.EnumValue`, which has **no** `.name`, is not an `int` subclass, and reprs as `<EnumValue available=no>`. `is_pulse_port_unavailable` reads `_value` (or compares via `EnumValue.__eq__` against native strings) — a `.name`/`str()` probe silently returns `False` for every real port and disables unplugged-endpoint filtering. Test it against `PulsePortAvailableEnum`, not only hand-written fakes.
- Live stdout may stash a `result` payload for unexpected-exit recovery. There is no legacy `temp.opus` stop fallback.

### Recording data-loss guards

- A quiet microphone (on macOS its mix with desktop audio) is made louder when it is saved, but never when the peak is `NORMALIZATION_SILENCE_PEAK` (`0.0001`) or lower. A muted microphone still delivers one bit of rounding noise in a 16-bit capture, and the boost turned it into a loud hiss over the whole recording.
- `cancel-recording` (Discard) **never** calls `addMeetingToHistory` and never enqueues transcription. Stop and cancel are mutually exclusive — first command wins.
- `cancel` skips Stage A / `finalize_capture`, tombstones the capture manifest as `discarded` before best-effort spool cleanup, and emits `{ success: true, cancelled: true }`. A crash before the discarded marker stays recoverable as a normal interrupted capture.
- **When the mark cannot be written,** as on a full disk, `capture_discard.py` deletes the audio, the primary track first, tries the mark again after each deleted file, and deletes the manifest last. It deletes only a folder whose name and manifest match the session, never through a link, and nothing without the session lock. The cancel fails only when audio is left, and its message names the folder. It asks the user to delete the folder only when the folder was shown to be this capture; otherwise it says that the folder was left as it is. A manifest that another program holds for a moment is read again before the folder counts as another capture. A crash before the first deleted file stays recoverable as a normal interrupted capture. After that a recovery fails and saves nothing. Known limit: when every file of the primary track is locked, the other track is gone and no mark can be written, a recovery would save the primary track alone.
- **The question.** The page asks before a discard with `showQuestionDialog` (`src/renderer/question-dialog.js`) and starts on "Keep recording". The page keeps running meanwhile, so after the answer it reads the state from main again: a recording that has ended is kept, and without an answer from main nothing is discarded. The question closes when the recording can no longer be discarded, at quit, and when a desktop-only recording loses its source. Before the recorder keeps audio (the countdown), Discard asks nothing.
- Capture sessions in `state: discarded` are cleanup-only for discovery/scan-import — **never resurrected as meetings**.
- Renderer cancel carries the known `sessionId`; main rejects a mismatch with `RECORDING_SESSION_MISMATCH` so a stale Start continuation cannot cancel a newer session. Pre-spawn cancel may omit the ID and stays generation-guarded.
- Quit-cancel recovery and a pending Stop IPC share one stop result: stop awaits the quit workflow before returning, so `alreadyPersistedForQuit` closes the dialog-open race. A quit cancel issued after `stop` was sent must await and persist that result — never claim "recording continues".
- Low storage **never stops a recording and never refuses a start.** It is told by time left, see "Storage". Hourly recording reminders are best-effort and likewise never auto-stop.
- **Start limit.** A recorder has 15 s to become ready the first time and 10 s after that. On macOS a recording with desktop audio gets 20 s more, because the recorder waits up to 20 s for its helper and only its own error names the cause. The countdown is added on top. When the time is over, main sends `cancel`, waits 5 s and only then ends the process, and the start answers `STARTUP_FAILED` with the reason. A recorder that is stopping, saving or cancelling is never ended by this limit.
- A quit sends `stop`. When the recorder does not end in time and the user keeps the app open, a recorder that has not recorded anything is ended by force, because the start limit leaves a stopping recorder alone. If even that fails, the start is answered as cancelled and main goes idle. One that has recorded may still be saving and is never ended there.
- A stop that arrives while a recording that ended by itself is being added to History waits for that save and gets its result.
- **Every start call gets exactly one answer.** A stop or quit before the recording has begun answers it with `RECORDING_STOPPED` and `cancelled: true` when the recorder closes. After the wait for the maintenance gate a start checks the quit flag again, so nothing is spawned after a confirmed quit.
- Output of a recorder that is not the current process and session is ignored, in every branch. A process error of a recorder that was spawned does not end the recording: only its close does.
- After a failed stop or cancel the renderer asks main for its state. It goes idle only when main is idle.
- Cancel gets the stop wall-clock budget plus bounded post-kill settlement: **a child that never closes must not leave the cancel promise permanently latched**, while capture presence stays `cancelling` until process truth changes. The recorder service (`recorder-service.js` and `src/main/recorder/`) publishes the authoritative `starting`/`recording`/`stopping`/`cancelling`/`idle` transitions and owns the recording heartbeat and the power-save blocker — dropping the blocker lets the machine sleep mid-recording.

### Held start

The app counts down for three seconds while the recorder opens its devices. Nothing from that time is kept, and nothing after it is lost.

- Main starts the recorder with `--hold-capture` and measures `countdownMs` (at most 10 s) from the moment the start call arrives. It writes `begin_capture` once the recorder is ready (`recording_started`) and the countdown is over. The recorder then sends `capture_started` once, and only that event answers the start call and sets `startedAt`. Until then main is `starting`.
- While held, the recorder sends levels but appends no audio and sets no first-frame time. A chunk that arrives after the opening is kept whole, except on the macOS desktop track and on Windows, where the part of the first block from before the opening is cut. `recording_start_time` is set again at the opening, so every placement counts from there.
- The macOS helper sends the silence of a pause only when sound comes back. A pause that began before the opening therefore arrives after it. The recorder counts from the last desktop chunk it dropped, removes everything up to the opening, and the desktop track then starts at the opening.
- If `begin_capture` does not arrive within 15 s of the ready event, the recorder opens by itself. Main owns the countdown, so a window that hangs cannot keep a recorder waiting.
- `stop`, `cancel` or the end of stdin before the opening is a discard and answers `{"success":true,"cancelled":true}`. On Linux and macOS this also holds while the devices are still opening, with exit code 0, no capture and no helper process left. Windows reads commands from the start too, but acts on them when start-up is over.

### What the user is told

- Main decides which warnings the user must see and marks them `alert: true`. The renderer shows only those as a message, and again when the window gets the focus. The same events raise a system notification only while the window is not in front.
- These are a lost microphone (`MIC_NO_DATA`, `MIC_CALLBACK_STALLED`), the five late desktop failures, a lost heartbeat, a failed start, a failed recording and a failed stop. `DESKTOP_CALLBACK_STALLED` only goes to the log, because without the silent output Windows sends no desktop audio while nothing plays.
- An error passed to `setTranscriptMessage` is shown as a message. The Developer Console alone is not enough: it is closed by default.
- A stop that saved nothing starts the search for interrupted captures, but only after the recorder has closed and freed `session.lock`.
- `DESKTOP_ONLY_SOURCE_LOST` publishes `stopping`. The result with `endReason` is saved to History and reported as ended early, never as a crash.
- The heartbeat skips a check that is itself late, so waking from sleep raises no warning. The "may be paused" warning ends with the next levels or any change of state.
- **After Stop and Discard** the Record card holds one line until it is dismissed or the next recording starts. It says "saved" only after the library has answered with the recording, so never for a file that is only on disk. A recording that ended by itself gets a message as well only when the line is out of sight or does not name the reason. Every discard that was not confirmed is an error message. A `setTranscriptMessage` that is no error fills this line.
- **A look for a recording that is not in History yet** (after a late discard, a save that History refused, or a stop this window did not see through) says so in that line when the scan fails, and points to Refresh in History. It says that the audio is kept only where the page knows that, says nothing when main has reported the recording as saved meanwhile, and for an older recording gives only a message, because the line belongs to the newest start.
- **A Stop or a quit just after the recorder ended by itself** keeps the recorder's own reason and tells it once; the missing file is not given as the reason. A recording that main saves late does not take the page out of a newer recording that runs.
- **Before a start** a hint says what the next Stop leads to. It uses the same readiness check as Start, is empty while the engine status is not known, and names only actions that Settings offers.
- **The reminder** that other people may have to agree is the last question before a start leaves idle, for the button, the menu and the shortcut. Only "Start recording" goes on and stores `recordingReminderSeen` in the page settings; the value is not part of the portable settings, and a value that is missing or cannot be read counts as not seen. After the answer the page checks again whether a start is still allowed.

### Levels and arriving audio

The Record card never draws or names audio that did not arrive.

- **A level covers 600 ms** of its source in the page (`LEVEL_COVER_MS`: the 200 ms it stands for and 400 ms of jitter). After that the trace of that source stands still; it is not filled in later. A level after a gap clears that trace and starts it again at the right edge, so old and new bars are never joined. The reduced-motion meter is empty when no level covers the present. The page has no level timeout of its own.
- **`micOverdueMs`** in a `levels` message means: microphone audio has been overdue for at least this long. The loop that sends the levels (`backend/audio/audio_arrival.py`) looks at the time stamp of the last microphone block about every 200 ms. A look without a new stamp adds the time since the look before, at most 200 ms, so a process that stood still or a computer that slept adds one look. A new stamp sets the count to 0. One block length is taken off, never below 0. Nothing is added on a capture path.
- **A missing field means "not said", never 0.** It is missing while the capture is held, when no microphone is recorded, and from a recorder that does not know it. A muted microphone keeps it. `normalizeRecorderLevels` hands on only a finite number of 0 or more and drops every other value.
- **The page alone holds the limit** (`MIC_LOST_MS`, 5,000). Above 0 the message carries no microphone level for the trace. From 5,000 on the microphone is shown as lost from that one message: the sentence under the controls, still grey bars, a status text and a label that do not name it as live. Below 5,000 all of it goes at once. A muted source shows none of it, and unmuting a source that is still lost shows it at once. Silence from the recorder proves nothing, because a hidden window gets no levels: the first message after the return decides.
- **Desktop audio has no such field** on any platform. That nothing arrives is normal on Windows and macOS while nothing plays, and cannot be told from a fault on Linux. Its level is sent as 0.0 once it is 600 ms overdue by the same count. The page names desktop audio as not recorded only for a failure the recorder reported for this recording (a warning before the start, or one of the late desktop failures), never because the person recorded without it. A page that was reloaded did not see the warning and shows nothing.
- `MIC_NO_DATA`, `MIC_CALLBACK_STALLED`, the late desktop warnings and the heartbeat warning are unchanged and independent of this.
- Not yet shown on real devices on any platform: an unplugged microphone, and 15 quiet minutes without a false line. The tests replay the recorders' own loops on a made-up clock.

### Storage

- **Time left** is what a recording can still run **and still be saved** (`src/main-process/recording-space-helpers.js`, `src/main/recorder/recording-space.js`). Stop needs space of its own while the raw capture is still there: every source once more as 48 kHz stereo float, the mix as 48 kHz stereo PCM, and the Opus file. For a running recording the space that Stop needs for what is already recorded is taken off first, and its length comes from the size of the capture files, not from the clock, which also counts sleep.
- **Formats.** Before a start: what the recorder of the platform would write for the capture mode and the devices of the call (not those of the last start), and the largest format of the listed devices where none is chosen yet, so the estimate errs short. While recording: `recording_started` may carry `bytesPerSecond: { mic, desktop }` with what the recorder really writes (`backend/audio/track_rates.py`); without it the figures from before the start stay.
- **Levels are time:** `warning` below 60 minutes left, `critical` below 10. The check runs every 30 seconds while recording, reports only a level that got worse, and lowers the reported level only when the time left is clearly above the limit again: above 15 minutes for `critical`, above 75 for `warning`. So space that wavers around a limit is told once, and a check without a time never lowers it. The fixed 10 GB and 2 GB limits only stand in while recording when the capture folder cannot be read although the free space can.
- **Not known is not a level.** Free space that cannot be read (`availableBytes: -1`), a failed check or a format that is not known give `secondsLeft: null` and `level: null`, never 0 seconds and never critical. Such a check says nothing and does not erase what was reported. Nobody waits longer than 2 seconds for the free space; after that it is not known, a start goes on, and the capture folder is not read for that check.
- **A save that failed for space.** When a Stop saved nothing, or the recorder ended by itself, main reads the capture that was left (`storage-shortage.js`) and calculates the shortage from the free space, the manifest and the half-finished files that the next try overwrites; the error text is never read. Only a calculated shortage adds `storageFull: true`, `audioSafe` and `bytesToFree` to the failed `stop-recording` reply and to `recording-failed`. `audioSafe` is true only when the files of every track hold all the audio the manifest names. A manifest that cannot be read, a capture that is discarded or complete, a reply with an audio path, and a volume that does not answer within 2 seconds add nothing, and the failure then says what it said before.
- **On the page** only the boolean `true` counts for both flags. "The audio is safe … then recover it" is shown only for `audioSafe: true`, with the amount rounded up. While that notice stands the recovery question does not open by itself and counts as asked for this launch; the banner with Recover stays the way back, and the question opens as before when the banner is missing.
- Not yet shown: the estimate against a measured 10-minute recording on each platform, and a volume that really fills while recording and during Stop.

### Lost sources

- **Microphone without data.** On every platform the recording goes on, also when the microphone never delivers anything, and desktop audio does not wait for it. Linux and macOS send the warning `MIC_NO_DATA` when an open microphone has delivered nothing for 10 seconds. Windows sends `MIC_CALLBACK_STALLED`, at most once in a recording, and counts from the opening too. Linux and macOS warn once per loss and again only after data came back. They never warn during start-up, while the capture is held or while the microphone is muted, and they count from the opening of a held capture. The check runs in the main loop, because a Linux capture thread is blocked inside `record()` while nothing arrives. The recording goes on.
- **Which late desktop failures keep the earlier audio.** Every lost source does: a vanished Linux monitor, a macOS helper that was killed, reported an error, could not be read or did not stop properly. The track ends at its last real frame and is mixed at its place. The exception is a failed desktop *writer* beside a microphone: the track is left out of the file, `keepDesktopTrack` keeps the capture, and the message says that the file has microphone audio only.
- **Killed macOS helper.** The end of the helper's output is a failure (`DESKTOP_AUDIO_FAILED`) only after it was ready and before it was asked to stop. `SwiftAudioCapture` marks the stop before it sends the command, so a normal stop, a cancel or a clean-up never counts as a crash, and an error the helper reports after that mark is only logged. Once desktop audio is reported as lost, later desktop chunks are dropped, because the app no longer offers a mute for them.
- **Desktop-only.** When the only source is lost, the recorder sends the error `DESKTOP_ONLY_SOURCE_LOST`, stops itself, saves what was committed, and ends with its normal `success:true` result plus `"endReason":"DESKTOP_ONLY_SOURCE_LOST"` and exit code 0. Without usable audio it ends with the usual `success:false` result. A failed writer is such a loss too, and what it had committed is saved. Silence and mute are not a loss. On Windows, without the silent output, no callbacks arrive while nothing plays, so `DESKTOP_CALLBACK_STALLED` never ends a recording; only a stream that is no longer active or a failed writer does. Beside a microphone, a stream that is no longer active sends the warning `DESKTOP_AUDIO_FAILED` once, and the track is kept. On Linux the monitor must be missing from `source_list()`, or its stream must fail; a second thread asks when `record()` has been blocked for 2 seconds.

### Clocks

Linux and macOS place audio, time preroll and align the tracks by `time.monotonic()` (`capture_clock`). Its values mean nothing in another process, so they never go into the manifest: it holds frame counts. The macOS helper measures delivery gaps in system uptime: the tap by arrival, ScreenCaptureKit by the time stamps of the buffers (see `macos-audio.md`). Windows places its tracks by a clock that also stops while the computer sleeps (`awake_seconds` in `track_placement.py`).

**Gaps.** On Windows and Linux, and for desktop audio on macOS, a source that delivers nothing for a while and then comes back goes on at its place, with silence in the gap. The macOS microphone is the exception (see its known limit below). To know how long a gap was, the Windows and Linux recorders hold the first late block in memory until the blocks after it show whether audio is missing or a callback was only late. A stop and a quit write what is held, at most 2 seconds; a discard drops it; a kill or a power cut in that moment loses it. Silence is never added for a gap that has not ended, and a track whose writer failed gets none. The rules differ by platform, because the systems deliver audio differently.

**Placement on Windows** (`TrackPlacement`). Both tracks start at the opening and go through the same rules:

- A block ends when its callback runs, or earlier when the callback was late. Blocks that follow each other are appended directly. A late callback never cuts audio, and one alone does not shift it. When the first two blocks after a pause are both late, the audio after that pause is late by the smaller delay, until the next pause.
- Loopback sends nothing while no stream plays on the device, and PortAudio hands over full blocks of 16,384 frames (0.34 seconds at 48 kHz). A silent output stream (`windows_silent_output.py`) plays zeros on the recorded device, so blocks arrive all the time and the end of a sound comes at once. It is a helper: a failure goes to stderr only, and the recording goes on without it. It opens after `recording_started` and closes in `cleanup()`, after the result was sent and before `pa.terminate()`.
- While it plays, silent blocks before the first sound are not written, so a recording in which nothing played has no desktop track, and a desktop-only one ends with `DESKTOP_ONLY_NO_AUDIO_MESSAGE` as before. This also holds when an app delivers nothing but digital silence, where v0.5.3 saved a silent file. Silence is a block with no sample above 2 of 32,768 (`SILENCE_PEAK`, -84 dB): Windows mixes in float and the recorder asks for 16 bits, and silence then arrives with noise. On the eight outputs of the PC tested for v0.5.4 it was at most 1, on one of them 2, so the limit has no margin there. Which step adds the noise is not known. In a pause, silent blocks are left out until the gap is one that the placement sees (more than 0.1 seconds, by the arrival times and by the place in the track), and the clock measures the pause. This takes up the drift of the sample clock. A long pause is measured again whenever the track and the clock are more than 0.05 seconds apart, so the sound after it is at its place within about that much. If sound comes back earlier, the silent blocks are written. The length of a block does not decide this: at 176.4 kHz and above it is shorter than 0.1 seconds. A sound that still waits for the next block gets it, also when it is silent. A muted sound counts as sound. After the first sound the desktop track runs to the stop, not to the last sound.
- A block that comes more than 0.1 seconds later than the one before it allows starts after a pause. It waits in memory for the next block, for a few seconds at most, because a callback that was only held up is followed at once by the blocks behind it. Then silence fills the pause.
- Without a pause, a track that falls behind the clock gets silence only once it is 0.5 seconds behind. This is the drift of two sample clocks, or audio that the system dropped. A track that runs ahead is never cut; the next pause takes it up.
- Silence is never longer than the time that passed, so a gap has no other limit. Writing it counts as progress of the writer, not as a stall. Meanwhile the queue of the track may grow to eight times its normal limit, and a stop, but not a discard, waits as long as the disk takes audio. The desktop track ends at its last real frame, and the mixer fills the rest.

Known limits on Windows: the last block, up to 0.34 seconds before a stop, is lost on both tracks when it is not full. Without the silent output, the end of a sound that does not fill its block arrives with the next sound, just before it, or not at all when the recording stops first. On a device whose silence is louder than `SILENCE_PEAK`, or when the silent output did not start, silence that is delivered counts as sound: a recording in which nothing played is then saved as a silent file, and pauses in it are not measured. A driver that hangs while the silent output opens keeps the recorder from acting on Stop and Discard until the app ends it; the capture stays recoverable. Ctrl+C in a terminal only asks for a stop, and the first command wins.

Known limit for the macOS microphone: a microphone that delivers nothing for a while and then comes back, or that the system moves to another device, is appended directly after its last frame, so from then on it is early by the length of the gap (57 to 87 ms after a removed virtual device, 2.97 seconds after a recorder held for 3 seconds, measured on `efd8abf8`). No audio is lost. A placement that fills these gaps was built and measured for v0.5.4 and taken out again: when every callback was more than 30 ms late for over 2 seconds and the delay then faded slowly, it added silence although no audio was missing. A rule for this must not be able to do that. A second limit of the same track: it starts at the arrival of its first block, not at the block's beginning, so a first callback that comes late makes the whole microphone track late by that much against desktop audio (10 to 80 ms in measured recordings; a busy computer can make it more). Tests that place a sound in a saved file read the start the recorder reports and do not assume a fast one.

**Placement on Linux** (`LinuxTrackTiming` in `linux_track_timing.py`, in front of `TrackPlacement`), for the microphone and the monitor alike. Each track starts with its first block, which is kept whole, and the alignment in the manifest places the tracks as before. Blocks are 21 ms long and the sound server keeps up to 4 MB, so a late block is often no gap. A late block and those behind it are held until the delay stays level over 0.5 seconds of audio that `record()` had to wait for; then silence fills the gap. At 2 seconds held, the audio is written directly after what came before, and the silence comes once it is certain. The main loop writes held audio after a second without data, also directly after what came before. A stop writes all of it, at its place if at least 0.2 seconds show the gap; a discard writes none. Gaps under 0.1 seconds are filled once the track is 0.5 seconds behind. Neither spool has a limit for a gap. A source that is lost for good gets no silence: its track ends at its last real frame.

Known limits on Linux: up to 21 ms from before a gap can be heard at its end. Less than 0.2 seconds of audio between a gap and the stop or another gap, and audio the main loop had to write, stay early by that gap; later audio is at its place once the source has played steadily for 0.5 seconds. If the recorder process is held up several times within seconds, a few blocks can be late by up to about 2 seconds. Not measured on real hardware before Phase 6 of v0.5.4.

The macOS helper fills gaps in desktop audio itself, up to 180 seconds, of which about 11 are sure to survive (see `macos-audio.md`).

### Spool commits

`TrackSpool` writes on its own thread. It wakes for new audio, commits the first
chunk at once and then at most once per second, and sleeps when everything written is
already committed. The macOS recorder groups related manifest updates with
`CaptureManifestCoordinator.batch()`: one atomic write for the whole block, or a full
rollback if any part fails. A failed commit is final for that track: the writer stops, later
appends return `False`, and the recorder reports the failure. It must never retry in a
loop or report frames that were not committed. A track whose writer failed is never
padded with silence, and only frames that reached the disk count as written.

While recording, `includeDesktop` and `alignment` are written with the normal track
commits and never cause a commit of their own. An explicit `includeDesktop: false`
leaves the desktop track out on purpose. A missing key means not known.
`keepDesktopTrack: true` means that the capture holds desktop audio that is not in the
saved file: the capture stays after the save, is not offered again and does not block
the import of the file. Known limit: nothing removes such a capture later.

### Post-processing mix architecture

Mic and desktop audio are recorded **separately and mixed after stop** — deliberately. Do not reintroduce real-time mixing without an intentional redesign.

Platform recorders always spill raw capture to durable `{stem}.capture/` track spools during recording; stop finalizes via bounded `finalize_capture` (`windows-v1`, `macos-v1`, `linux-v1`). Interrupted sessions recover through `audio.capture_recovery`. Whole-session RAM mix (and its `MemoryError` path) is obsolete.

Preserve: 48 kHz, stereo, mono-compatible stereo for transcription downmixes, Opus via ffmpeg, gentle mic enhancement, faithful desktop audio, and mic-only degradation rather than discarding the microphone recording.

**Length of the finished file**, the same on `windows-v1`, `macos-v1` and `linux-v1`, and the same after a stop, a quit and a crash: it ends with the microphone, unless the desktop audio at its place in the file runs more than 5 seconds past that. Then the microphone is filled with silence to the end of the desktop audio. A microphone that never delivered counts as ending at zero. The limit has to exceed what a normal recording shows: the last blocks of two devices (under a second), and two sample clocks that drift apart by 100 ppm over a working day (about 3 seconds). `finished_length` in `capture_alignment.py` is the only place with this rule; the finalizer and `expected_output_duration_seconds` both use it. The silence is made chunk by chunk, so memory stays bounded. No platform pads the desktop track to the microphone at close: with a leading pad that silence would count as desktop audio past the microphone's end. A complete capture of v0.5.2 or earlier, whose file was cut at the microphone, is finalized again while its segments are all there; otherwise that file is accepted.

**Temp-file gotchas:** post-processing temps use a deliberately non-scanned `.pcm.tmp` extension (`backend/audio/recorder_temp_paths.py`). Scan-import recovers orphan temps into `{stem}.wav`, or deletes them when a final Opus/WAV already exists. Temps at or below WAV-header size are **dropped, not promoted**. macOS recovery must promote a leftover `.pcm.tmp` to a stable `{stem}.wav` before emitting `outputPath` — never hand Electron the volatile temp path.

### Saving and recovering a capture

- **Order.** The finished file, and its folder where the system allows it, is forced to disk (`disk_sync.py`). Then the handoff is written and forced to disk, the manifest is marked complete, and the capture is deleted. If a step fails, the capture stays.
- **A WAV gets its final name only when it is whole.** When the Opus encode fails, the finalizer keeps the audio as a WAV. That copy is written under the staging name `<name>.recovering.wav`, which the scan never imports, its size is compared with the source, it is flushed and only then renamed (`backend/audio/whole_copy.py`). A copy that fails or is not whole is removed, and only that staging file; a file that already has the final name stays and the copy refuses. No path is handed on for a file that is not whole, so a save that ran out of space ends as a failure with the capture kept. Not yet shown on macOS and Linux.
- **Full flush on macOS.** There `fsync` can stop in the cache of the drive, so the finished file, its folder and the handoff also get `F_FULLFSYNC` after the plain flush (`flush_drive_cache`). A disk without it keeps the plain flush; any other error counts as a failed write, except for a folder that refuses access. The flush once a second and the manifest stay plain. Not yet shown on a Mac: the tests replace the system call.
- **Desktop audio after a crash.** With `includeDesktop` missing, committed desktop audio is mixed in. This covers captures of v0.5.2 and earlier. A macOS or Linux capture without `alignment` is placed by the times of its segment files, or without an offset when those are implausible or more than 20 s apart. A Windows capture is never moved. If the desktop audio cannot be read, the microphone is saved and the capture is kept.
- **Only the app dies.** The recorder drops its output, stops, saves and writes a recovery handoff before it deletes the capture. Without that handoff the capture stays. On Windows the system ends the recorder together with the app, so the capture stays and is offered for recovery.
- **Discarded and empty captures.** A discarded session is never finalized, also not by a direct call. Discarded captures, and captures in which no track holds audio, committed or on disk, are removed only under their session lock. So is a capture whose manifest names audio while its folder holds no file but the manifest and the lock: a discard that could neither delete nor mark the manifest leaves that. Any doubt keeps them.
- **Capture creation.** `capture_create.lock` in the recordings folder is held while a capture's folder, lock and manifest are made. The orphan clean-up removes nothing without it.

### Audio-only captures

"Record audio only" is fixed at start and belongs to the capture, not the renderer.
Recorders receive `--audio-only` and write `audioOnly: true` to the capture
manifest; a manifest without the field is a normal capture, and a non-boolean value
is invalid. Stop, quit, cancelled quit, unexpected recorder exit and crash recovery
all save such a recording as `failed` with `AUDIO_ONLY_NOT_TRANSCRIBED` and no
`transcriptionRequest`, so nothing queues it. The audio and its Discard/Stop rules
are the same as for any other recording.

Recovery results and handoffs for these captures carry `audioOnly: true`. The
handoff may keep the selection for the language and model labels, but it is never
returned for staging: the History scan alone consumes it, then removes it once the
recording is in metadata. A live audio-only stop writes the same handoff before it
deletes the manifest, so a crash before History is saved keeps the choice. Add
removes it again.

A stop command that cannot be written to the recorder fails that call only. Stop
can be retried, and the recorder's own exit is still recovered.

### Recovery transcription handoff

Recovery writes a per-capture `<outputStem>.recovery-request.json` atomically and
flushes it before deleting the capture manifest. It contains the promoted audio
path and the exact capture-time transcription selection. Startup discovery
returns unacknowledged handoffs even after the `.capture` directory is gone.
Recovery scan stages those requests before auto-resume, then acknowledges each
handoff only after the backend verifies the matching request in meeting metadata.
Any other scan that adds the recording stores the request of its handoff in the same
metadata commit, as `pending`, and then removes that handoff. A handoff it could not
use stays. A later scan removes a stored handoff that is still there. Main forgets a
handoff whose file is gone, so it never resets a later Retry. So a recorder that outlived the app keeps the engine the user chose.
The scanner deadline ends once its subprocess has closed and its result is parsed.
Maintenance admission stays held until handoff staging settles. Success notifications
and auto-resume require both the scan and the handoff to succeed.
An invalid handoff is skipped and left in place, and the others are still offered.
A lost response or failed staging/ack remains replayable; a matching completed
attempt is acknowledged without resetting it to pending. Audio and prior outputs
remain intact on failed recovery or transcription.

**Failed History save.** Main keeps the transcription request of a stopped recording in
memory until the app closes. While History has no request for a recording whose save
failed, resume and Retry use the kept one and store it before the job is queued. An
explicit choice in Retry wins. Naming the engine of the kept request keeps that request.
Another Qwen3-ASR model replaces only the model; the language, vocabulary and device stay.
A refused explicit choice keeps its code, and its message names the engine and model of
the kept request. The page cannot see a kept request, so with only Qwen3-ASR installed it
can show such a recording as not transcribed until the resume queues it. The scan imports such a recording as `pending`, or as audio
only, from the note beside it (see `meeting-persistence.md`). Resume also queues one that a scan
imported as completed with engine `unknown`, if a request was kept for it. It skips a recording
without a stored request while that is being saved, once it was saved, or when it is
audio only. A stop result whose History save fails during a quit is kept and saved again;
if that also fails, main sends `recording-failed` with `RECORDING_HISTORY_SAVE_FAILED`
and the renderer scans.

When scan/import creates a meeting without a transcript for a recovered capture, preserve
the positive finite duration from its matching durable recovery handoff. Check
the handoff and audio identities across the unlocked scan and metadata commit;
malformed, unmatched, or symlink handoffs must not supply a duration. When no
matching handoff exists (such as a legacy capture manifest without
`transcriptionSelection` or a promoted `.pcm.tmp` WAV), fall back to probing the
local `.opus` or `.wav` audio file duration directly outside `meetings.json.lock`.
