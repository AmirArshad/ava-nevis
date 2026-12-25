# v0.5.3 Blind Code Audit

Phase 0 of the v0.5.3 release plan. Read-only: it changed no product code.

- **Date:** 2026-12-21. **Code audited:** `release/0.5.3` at `8b7e4ad` (same product code as `master` at `bd7c224`).
- **Method:** six `ponytail-audit` runs, one per area, by one model. The briefs named the area and the skill only, with no outside opinions about the code. A different model then checked every finding against the code, with in-memory probes where it could. The lead read the verdicts and gave each finding a destination.
- **Result:** 100 findings. 76 confirmed, 20 partly confirmed, 3 rejected, 1 not verified. The verifier added 14 cases the audit missed.

This page is the triage record: one row per finding. Evidence columns name the first file involved. The full reports, with line numbers, failing cases and proposed fixes, are kept out of the public repository until the fixes ship.

## Contents

- [Baseline](#baseline)
- [How findings were placed](#how-findings-were-placed)
- [New and changed slices](#new-and-changed-slices)
- [Area 1: recording backend](#area-1-recording-backend)
- [Area 2: library, search and Chat retrieval](#area-2-library-search-and-chat-retrieval)
- [Area 3: summaries, transcription and speaker ID](#area-3-summaries-transcription-and-speaker-id)
- [Area 4: main process and IPC](#area-4-main-process-and-ipc)
- [Area 5: AI add-ons, setup and build](#area-5-ai-add-ons-setup-and-build)
- [Area 6: renderer](#area-6-renderer)
- [Refactor backlog results](#refactor-backlog-results)
- [Second review, by user flow (slice R.12)](#second-review-by-user-flow-slice-r12)
- [Confirmed, not in v0.5.3](#confirmed-not-in-v053)
- [Outside feedback, checked](#outside-feedback-checked)

## Baseline

Slice 0.1. `npm run test:all` on `8b7e4ad`, Windows 11, run from PowerShell: exit 0. JS: 2,096 tests, 2,081 pass, 0 fail, 15 skipped. Python: 1,160 passed, 10 skipped.

The same run from Git Bash fails three archive tests. Git Bash puts GNU `tar` first on the path, and GNU `tar` reads `C:` in a path as a remote host. This is a property of the shell, not of the code. Run the suite from PowerShell on Windows.

The open `v0.5.2` post-publish checks are unchanged and stay listed in [`todo.md`](../../todo.md).

## How findings were placed

| Destination | Rule |
|---|---|
| A v0.5.3 slice | Every confirmed **must-fix**: lost or damaged recordings, lost transcripts, wrong output, a blocked feature, or an integrity gap. Also a **should-fix** that sits in code a v0.5.3 slice already changes. |
| [Confirmed, not in v0.5.3](#confirmed-not-in-v053) | Confirmed bugs with a narrow trigger or a cosmetic effect. They are real and are tracked, but adding all of them would more than double the release. The owner can promote any of them. |
| Refactor backlog | Confirmed duplication, dead code and slow paths with no wrong result. Slice R.8 of the plan works through them. |
| Rejected | The verifier could not make it fail, or showed the code already handles it. |

Severity is the verifier's; for the cases the verifier added, it is the lead's. "Partly" means the defect is real but the audit overstated its reach or proposed a fix that is not enough.

## New and changed slices

Thirteen new slices join Phase 3, one each joins Phases 2, 4 and 5, and four existing slices take extra findings. Findings are written `A<area>#<number>`; `A2+` means a case the verifier added in area 2.

| Slice | What | Findings |
|---|---|---|
| 2.1 (existing) | Extracted runtime integrity also binds the exact pinned executable, and the checksum cache notices a changed file. | A5#1, A5#13, A5+ |
| 2.2 (existing) | Unused token store removal. | A5#8 |
| 2.6 (existing) | Third wrong string: the guidance for old NVIDIA cards names the wrong CUDA version. | A5#15 |
| **2.7** | Setup state: a missing model must not inherit another model's "ready" on a shared legacy runtime; one bad shard must not discard the verified ones. | A5#2, A5#3 |
| **3.6** | Linux one-sided microphone repair uses the loud channel's gain for both channels. | A1#1 |
| **3.7** | Recovery and discard safety: one bad handoff file must not hide all recoverable recordings; a discarded session can never be finalized; discard cleanup takes the session lock. | A1#2, A1#3, A1#10, A1#20 |
| **3.8** | A track whose writer failed is never padded with silence or counted as written. | A1#6, A1#18 |
| **3.9** | Recorders place audio and time preroll with a monotonic clock, so a system clock change during a recording cannot shift or drop audio. | A1#11 |
| **3.10** | Library file robustness: mixed date types, wrong shapes, invalid UTF-8 and rows without IDs are backed up and salvaged instead of breaking History. | A2#2, A2#4, A2+ (2) |
| **3.11** | Orphan cleanup cannot remove a capture that is being created. | A2#1 |
| **3.12** | Publishing a transcript is safe: a lost reply after a successful save cannot delete the published Markdown, and transcript files are written atomically. | A4#1, A4#8, A3#13 |
| **3.13** | The engine chosen for a recording survives a failed save and is used on retry. | A4#4 |
| **3.14** | Writers reachable from the renderer cannot overwrite library files or follow links. Remove the two unused writers. | A4#5, A4+ |
| **3.15** | Chat: Enter in one chat cannot stop an answer in another; a failed "Ask in Chat" shows an error. | A6#3, A6#16 |
| **3.16** | Rendered Markdown keeps underscores in names, and right-to-left summaries and answers lay out correctly. | A6#8, A6#9 |
| **3.17** | A transcript's header lines and the "no speech" notice are not fed to the summary as speech. | A3#1, A3#14 |
| **3.18** | Search and Chat follow a renamed speaker for untimed labels too. | A2#6 |
| **3.38** | Quitting waits for a running export and for cache clean-up. A storage move or restore does the same in slice 4.3, which moved to `v0.6.1`. | A4#2 |
| **3.39**, **3.43** to **3.48** | Added on `2026-12-22` for the last part of Phase 3: the findings with the largest effect from the list "Confirmed, not in v0.5.3". | A1#4, A2#5, A3#8, A6#1, A6#2, A6#13, A6#17 and five added cases |
| **4.9** | Two recordings that get the same fallback ID in one second are both imported. Do this before 4.5. | A2#3 |
| **5.4** | Build script hardening in the file 5.1 changes: no shell for build paths, strict redirect handling, archive entry checks, a fresh extraction folder. | A5#11, A5#12, A5#14, A5+ |

Fixed already by Phase 1: A3#2 (final merge had no size check), A3#19 (overlap byte count), A3+ (first chunks could exceed a smaller context), and the summary half of A4#9 (a progress line split across two reads was dropped).

## Area 1: recording backend

`backend/audio/`. 17 confirmed, 3 partly.

| # | Finding | Verdict | Severity | First file | Destination |
|---|---|---|---|---|---|
| 1 | Linux microphone repair applies the quiet channel's gain | Confirmed | must-fix | `streaming_post_processor.py` | Slice 3.6 |
| 2 | One malformed handoff blocks recovery listing | Confirmed | must-fix | `capture_recovery.py` | Slice 3.7 |
| 3 | Finalizer accepts discarded sessions | Confirmed | must-fix | `streaming_post_processor.py` | Slice 3.7 |
| 4 | Late macOS microphone callback can fail stop | Confirmed | should-fix | `macos_recorder.py` | Slice 3.46 |
| 5 | macOS fallback rewrites parent paths | Confirmed | should-fix | `macos_recorder.py` | Fixed in v0.5.4 (`0415017a`) |
| 6 | Failed writer can commit padding | Confirmed | must-fix | `track_spool.py` | Slice 3.8 |
| 7 | Compressor fallback exceptions | Partly | should-fix | `compressor.py` | Not in v0.5.3 |
| 8 | Malformed stderr ends the Swift status reader | Confirmed | should-fix | `swift_audio_capture.py` | Fixed in v0.5.4 (`604bee1a`) |
| 9 | Linux desktop-only manifest retry reports the wrong mode | Confirmed | should-fix | `linux_recorder.py` | Fixed in v0.5.4 (`9d178910`) |
| 10 | Discard cleanup bypasses the session lock | Confirmed | should-fix | `capture_recovery.py` | Slice 3.7 |
| 11 | Wall-clock changes alter placement and preroll | Confirmed | must-fix | `windows_recorder.py` | Slice 3.9 |
| 12 | Progress does not refresh the stall timer | Confirmed | should-fix | `track_spool.py` | Not in v0.5.3 |
| 13 | Windows SIGINT re-enters stop | Partly | should-fix | `windows_recorder.py` | Fixed in v0.5.4 (`aaf0fe3d`). It was worse than its title: Ctrl+C during a save saved the recording a second time without desktop audio, and during a discard it saved the discarded recording |
| 14 | Four test gaps | Partly | should-fix | `tests/python/` | Tests ride with 3.6 to 3.9 |
| 15 | Legacy in-memory helpers and duplicate thresholds | Confirmed | nice-to-have | `streaming_post_processor.py` | Refactor backlog |
| 16 | Repeated recorder command-line and emitter code | Confirmed | nice-to-have | `windows_recorder.py` | Command line shared in slice R.7; the emitters stay, a test requires them |
| 17 | Manifest, segment size and buffer validation | Confirmed | should-fix | `capture_manifest.py` | Not in v0.5.3 |
| 18 | Failed roll overstates written frames | Confirmed | nice-to-have | `track_spool.py` | Slice 3.8 |
| 19 | Swift warning promises a microphone track that does not exist | Confirmed | should-fix | `swift_audio_capture.py` | Fixed in v0.5.4 (`881df79d`) |
| 20 | Discovery comment contradicts cleanup | Confirmed | nice-to-have | `capture_recovery.py` | Slice 3.7 |

## Area 2: library, search and Chat retrieval

`backend/meeting_manager.py`, `backend/meetings/`, `backend/search/`, `backend/history_qa/`. 8 confirmed, 4 partly.

| # | Finding | Verdict | Severity | First file | Destination |
|---|---|---|---|---|---|
| 1 | Orphan cleanup races capture creation | Confirmed | must-fix | `backend/audio/capture_manifest.py` | Slice 3.11 |
| 2 | Mixed date types break History | Confirmed | must-fix | `backend/meetings/store.py` | Slice 3.10 |
| 3 | Same-second fallback IDs skip recordings | Confirmed | must-fix | `backend/meetings/scan_import.py` | Slice 4.9 |
| 4 | Invalid metadata shapes bypass the backup | Partly | must-fix | `backend/meetings/store.py` | Slice 3.10 |
| 5 | Weak title overlap removes a topic from a question | Partly | must-fix | `backend/history_qa/retrieval.py` | Slice 3.47 |
| 6 | Untimed speaker label variants miss renames | Confirmed | must-fix | `backend/search/history_index.py` | Slice 3.18 |
| 7 | Two transcript reads per scan candidate | Confirmed | should-fix | `backend/meeting_manager.py` | Refactor backlog |
| 8 | Repeated SQLite snippet work | Partly | should-fix | `backend/search/history_index.py` | Refactor backlog |
| 9 | Shared engine validation repeated | Confirmed | nice-to-have | `backend/meetings/normalization.py` | Refactor backlog |
| 10 | Tag alias mismatch | Partly | should-fix | `backend/meetings/normalization.py` | Not in v0.5.3 |
| 11 | Unreferenced helpers and a constant alias | Confirmed | nice-to-have | `backend/meetings/normalization.py` | Refactor backlog |
| 12 | Repeated directory sync and duration formatting | Confirmed | nice-to-have | `backend/meeting_manager.py` | Refactor backlog |
| + | Invalid UTF-8 in the library file bypasses the backup and blocks reads | Added | must-fix | `backend/meetings/store.py` | Slice 3.10 |
| + | Two rows without IDs collapse into one | Added | must-fix | `backend/meetings/store.py` | Slice 3.10 |

## Area 3: summaries, transcription and speaker ID

`backend/summaries/`, `backend/transcription/`, `backend/diarization/`. 16 confirmed, 4 partly.

| # | Finding | Verdict | Severity | First file | Destination |
|---|---|---|---|---|---|
| 1 | Transcript metadata becomes speech | Confirmed | must-fix | `backend/summaries/summary_pipeline.py` | Slice 3.17 |
| 2 | Unbounded final merge | Confirmed | should-fix | `backend/summaries/summary_runner.py` | Fixed in slice 1.3 |
| 3 | Newline-sensitive summary hash | Confirmed | nice-to-have | `backend/summaries/summary_runner.py` | Not in v0.5.3 |
| 4 | Shared rollback backups | Partly | should-fix | `backend/summaries/sidecar_io.py` | Not in v0.5.3 |
| 5 | Fixed diarization temporary file | Confirmed | should-fix | `backend/diarization/diarization_pipeline.py` | Not in v0.5.3 |
| 6 | Guided windows beyond the end of the audio | Confirmed | should-fix | `backend/diarization/guided_transcription.py` | Fixed with slice 3.1 |
| 7 | Guided speaker numbering | Partly | should-fix | `backend/transcription/parakeet_transcriber.py` | Checked during slice 3.1 and left: it needs about 100 speakers in one recording |
| 8 | Qwen3-ASR cancellation and cleanup races | Confirmed | should-fix | `backend/transcription/qwen3_asr_bootstrap.py` | Slice 3.44 |
| 9 | `llama-cli` generation loses diagnostics | Confirmed | should-fix | `backend/summaries/llama_runtime.py` | Looked at in slice 1.1 and left generic on purpose: the existing failure text can quote the transcript. A safe version is not in v0.5.3 |
| 10 | Fixed smoke-test prompt file beside the model | Confirmed | should-fix | `backend/summaries/llama_runtime.py` | Not in v0.5.3 |
| 11 | Native failure hidden by JSON parsing | Confirmed | should-fix | `backend/diarization/speakrs_runner.py` | Not in v0.5.3 |
| 12 | Qwen3-ASR decode cost and silence timeout | Partly | should-fix | `backend/transcription/qwen3_asr_chunking.py` | Not in v0.5.3 |
| 13 | Direct transcript overwrite | Confirmed | must-fix | `backend/transcription/parakeet_transcriber.py` | Slice 3.12 |
| 14 | Missing Markdown round-trip test | Confirmed | should-fix | `tests/python/test_summary_pipeline.py` | Slice 3.17 |
| 15 | Duplicate RIFF extent checks | Confirmed | nice-to-have | `backend/diarization/audio_prep.py` | Refactor backlog |
| 16 | Duplicate CUDA maps inspection | Confirmed | nice-to-have | `backend/summaries/llama_runtime.py` | Refactor backlog |
| 17 | Unused helpers and duplicated formatting | Confirmed | nice-to-have | `backend/transcription/qwen3_asr_chunking.py` | Refactor backlog |
| 18 | Mixed timing units and caption cue bounds | Confirmed | should-fix | `backend/transcription/captions.py` | Not in v0.5.3 |
| 19 | Overlap accounting loses one byte | Confirmed | nice-to-have | `backend/summaries/summary_pipeline.py` | Fixed in slice 1.3 |
| 20 | Downloader removes the destination early | Partly | nice-to-have | `backend/summaries/hf_model_downloader.py` | Not in v0.5.3 |
| + | Default sidecar paths collide for dotted names | Added | should-fix | `backend/summaries/sidecar_io.py` | Not in v0.5.3: the app always passes explicit paths |
| + | First chunks can exceed a smaller configured context | Added | should-fix | `backend/summaries/summary_runner.py` | Fixed in slice 1.3 |
| + | Qwen3-ASR signal handler can deadlock | Added | should-fix | `backend/transcription/qwen3_asr_transcriber.py` | Slice 3.44 |
| + | Late Qwen3-ASR cancel can still report success | Added | should-fix | `backend/transcription/qwen3_asr_transcriber.py` | Slice 3.44 |

## Area 4: main process and IPC

`src/main.js`, `src/preload.js`, `src/main/`. 12 confirmed, 2 partly, 1 rejected, 1 not verified.

| # | Finding | Verdict | Severity | First file | Destination |
|---|---|---|---|---|---|
| 1 | Lost Parakeet commit reply deletes the published Markdown | Confirmed | must-fix | `src/main/transcription-service.js` | Slice 3.12 |
| 2 | Cache deletion can bypass quit draining | Confirmed | should-fix | `src/main/storage-export-service.js` | Slice 3.38 |
| 3 | Inconsistent IPC sender checks | Partly | should-fix | `src/main.js` | Not in v0.5.3. New handlers in 4.7 use the sender check |
| 4 | Finalization consumes capture settings before persistence | Confirmed | must-fix | `src/main/recorder-service.js` | Slice 3.13 |
| 5 | Direct writers truncate files and follow internal links | Confirmed | should-fix | `src/main/file-export-ipc.js` | Slice 3.14 |
| 6 | Repeated close prompts and stale window callbacks | Not verified | | `src/main.js` | Rejected: no failing case could be built |
| 7 | Missing Linux speaker ID status causes a TypeError | Rejected | | `src/main/transcription-service.js` | Rejected: the status object is always present |
| 8 | Missing Parakeet lost-reply regression test | Confirmed | should-fix | `tests/js/` | Slice 3.12 |
| 9 | Progress lines split across two reads disappear | Confirmed | should-fix | `src/main/summary-service.js` | Summary half fixed in slice 1.4. Transcription half not in v0.5.3 |
| 10 | Duplicate hashing, Python and signing helpers | Confirmed | nice-to-have | `src/main/file-export-ipc.js` | Refactor backlog |
| 11 | Unused renderer endpoints and permission helper | Confirmed | nice-to-have | `src/preload.js` | Refactor backlog |
| 12 | Unbounded system-info Python fallback | Confirmed | should-fix | `src/main.js` | Not in v0.5.3 |
| 13 | Sequential search hits rescan recording files | Confirmed | nice-to-have | `src/main/history-search-service.js` | Refactor backlog |
| 14 | Standalone speaker ID drops the speaker count | Confirmed | nice-to-have | `src/main/transcription-service.js` | Not in v0.5.3 |
| 15 | CUDA probe mixes injected and host platforms | Confirmed | nice-to-have | `src/main/gpu-runtime-service.js` | Not in v0.5.3 |
| 16 | Recorder line growth and delayed Chat termination | Partly | should-fix | `src/main/recorder-service.js` | Not in v0.5.3 |
| + | A JSON writer accepts the library file as its target | Added | must-fix | `src/main/file-export-ipc.js` | Slice 3.14 |
| + | Audio-only finalization still resolves an engine | Added | should-fix | `src/main/transcription-service.js` | Not in v0.5.3 |
| + | Standalone speaker ID can leave transcript text in a temporary folder | Added | should-fix | `src/main/transcription-service.js` | Slice 3.45 |

## Area 5: AI add-ons, setup and build

`src/ai-addon/`, `src/ai-addon-*.js`, `src/main-process/`, `build/`. 11 confirmed, 3 partly, 1 rejected.

| # | Finding | Verdict | Severity | First file | Destination |
|---|---|---|---|---|---|
| 1 | Windows and macOS extracted runtime integrity | Confirmed | must-fix | `src/ai-addon/manifest-store.js` | Slice 2.1 |
| 2 | One shard checksum failure discards verified downloads | Confirmed | should-fix | `src/ai-addon/summary-setup.js` | Slice 2.7 |
| 3 | Linux legacy status inherits another model's state | Confirmed | should-fix | `src/ai-addon/manifest-store.js` | Slice 2.7 |
| 4 | Concurrent removal overwrites a speaker ID update | Rejected | | `src/main/ai-addon-ipc.js` | Rejected: both paths run on one serialized queue |
| 5 | Speakrs repair progress contradicts the installed state | Partly | nice-to-have | `src/ai-addon/diarization-setup.js` | Not in v0.5.3 |
| 6 | Manifest rename lacks durability guarantees | Partly | should-fix | `src/ai-addon/manifest-store.js` | Not in v0.5.3 |
| 7 | Worker coverage and selective extraction | Partly | nice-to-have | `tests/js/ai-addon-setup.test.js` | Not in v0.5.3 |
| 8 | Unused token store and Electron pin | Confirmed | nice-to-have | `src/ai-addon-token-store.js` | Slice 2.2 |
| 9 | Obsolete Speakrs archive installer | Confirmed | nice-to-have | `src/ai-addon/speakrs-pack-spec.js` | Refactor backlog |
| 10 | Unused build and CUDA exports | Confirmed | nice-to-have | `build/prepare-resources.js` | Refactor backlog |
| 11 | Shell expansion of build paths | Confirmed | should-fix | `build/prepare-resources.js` | Slice 5.4 |
| 12 | HTTPS redirect resolution and cleanup | Confirmed | should-fix | `build/prepare-resources.js` | Slice 5.4 |
| 13 | Summary checksum cache ignores change time | Confirmed | should-fix | `src/ai-addon/manifest-store.js` | Slice 2.1 |
| 14 | FFmpeg ZIP skips entry validation | Confirmed | nice-to-have | `build/prepare-resources.js` | Slice 5.4 |
| 15 | Old-card guidance names the wrong CUDA version | Confirmed | nice-to-have | `src/main-process/system-cuda-worker.js` | Slice 2.6 |
| + | Linux can run a different executable from the one hashed | Added | must-fix | `src/ai-addon/manifest-store.js` | Slice 2.1 |
| + | Stale Windows FFmpeg files can be packaged | Added | should-fix | `build/prepare-resources.js` | Slice 5.4 |

## Area 6: renderer

`src/renderer/`. 12 confirmed, 4 partly, 1 rejected.

| # | Finding | Verdict | Severity | First file | Destination |
|---|---|---|---|---|---|
| 1 | Qwen3-ASR import before Settings has loaded | Confirmed | should-fix | `src/renderer/app.js` | Slice 3.48 |
| 2 | Deletion leaves checks and interrupts playback | Confirmed | should-fix | `src/renderer/app.js` | Slice 3.43 |
| 3 | Enter stops another chat | Confirmed | must-fix | `src/renderer/app.js` | Slice 3.15 |
| 4 | Player shows total minutes without hours | Confirmed | nice-to-have | `src/renderer/app.js` | Not in v0.5.3 |
| 5 | Overlapping presence polls | Partly | should-fix | `src/renderer/app.js` | Refactor backlog |
| 6 | History rebuild cost | Partly | should-fix | `src/renderer/app.js` | Refactor backlog |
| 7 | Chat scope rebuild cost | Partly | should-fix | `src/renderer/app.js` | Refactor backlog |
| 8 | Markdown loses underscores | Confirmed | must-fix | `src/renderer/app.js` | Slice 3.16 |
| 9 | Right-to-left summary and Chat layout | Confirmed | should-fix | `src/renderer/app.js` | Slice 3.16 |
| 10 | Activity timer resets tag focus | Confirmed | should-fix | `src/renderer/app.js` | Not in v0.5.3 |
| 11 | Missing recording leaves loading text | Rejected | | `src/renderer/app.js` | Rejected: the error path replaces the text |
| 12 | Legacy transcript code | Partly | nice-to-have | `src/renderer/app.js` | Refactor backlog |
| 13 | Three regression tests missing | Confirmed | should-fix | `tests/js/` | Slices 3.43 and 3.48. The test for #4 stays with #4 |
| 14 | Unreachable GPU link fallback | Confirmed | nice-to-have | `src/renderer/app.js` | Refactor backlog |
| 15 | Recovery listener cleanup | Confirmed | nice-to-have | `src/renderer/app.js` | Refactor backlog |
| 16 | "Ask in Chat" creation failure is silent | Confirmed | should-fix | `src/renderer/app.js` | Slice 3.15 |
| 17 | Export retry reads the old recording | Confirmed | nice-to-have | `src/renderer/app.js` | Slice 3.39 |
| + | A missing recording says the saved recording is still available | Added | nice-to-have | `src/renderer/app.js` | Not in v0.5.3 |
| + | A failed delete of the open recording leaves the player without a source | Added | should-fix | `src/renderer/app.js` | Slice 3.43 |
| + | Caption retry can save the previous transcript text | Added | should-fix | `src/renderer/app.js` | Slice 3.39 |

## Refactor backlog results

Slice R.8, `2026-12-22`. "Partly" means the parts that looked alike were not the same, and those stay apart. Times were measured on one Linux machine with a generated library.

| Finding | Result |
|---|---|
| A1#15 In-memory helpers, thresholds | Done. The one-sided stereo thresholds are in `backend/audio/constants.py`. The two planners for enhancing a track differ and stay. |
| A1#16 Recorder command-line code | Done in slice R.7. |
| A2#7 Two transcript reads per scan | Waits. The second read takes 3.3 ms of a 96 ms scan of 300 recordings. |
| A2#8 Repeated snippet work | Waits. Reusing the text saves a few milliseconds, and building snippets only for the returned rows made some two-word searches slower (28 to 81 ms, 100 to 158 ms). |
| A2#9 Repeated engine validation | Done. Old and new agree on 800,000 generated cases. |
| A2#11 Unreferenced helpers | Done. |
| A2#12 Directory sync, duration text | Done for the shared cases. Two other directory syncs handle errors differently and stay. |
| A3#15 RIFF extent checks | Done, in `backend/common/wav_extent.py`. |
| A3#16 CUDA map inspection | Partly. Reading the map is shared in `backend/common/linux_maps.py`. The library lists and version rules differ. |
| A3#17 Unused helpers, formatting | Done, except four small helpers that differ or that tests use. |
| A4#10 Hashing, Python, signing helpers | Partly. The transcript hash, the macOS app path and the signature check are shared. The file hashers and the release signing checks differ. |
| A4#11 Unused endpoints | Done. Ten preload endpoints and their handlers are gone, with the two unused writers of slice 3.14. |
| A4#13 Search rescans files | Waits. With 1,000 recordings the part outside Python takes about 35 of 750 ms. |
| A5#9 Speakrs archive installer | Done. Old and new agree on 4,608 generated cases. |
| A5#10 Unused build and CUDA exports | Done. Four profile names stay, because the IPC contract pins them. |
| A6#5 Overlapping presence polls | Waits. A poll takes 0.2 ms, and two overlap only when the main process hangs for more than a second. |
| A6#6 History rebuild cost | Done. The list takes 19 to 20 ms with 1,000 recordings, from 63 to 65. |
| A6#7 Chat scope rebuild cost | Done. The list takes 6 ms with 1,000 recordings, from 58. |
| A6#12 Legacy transcript code | Done. |
| A6#14 Unreachable GPU link fallback | Done. |
| A6#15 Recovery listener clean-up | Done. |

## Second review, by user flow (slice R.12)

`2026-12-22`, on `99bcefea`. Read-only: it changed no product code or tests. Five blind audits, one per user flow, then one fresh reviewer who tried to disprove each finding, then the lead's own check of the code. The full reports stay out of the repository until the fixes ship, as above.

**Result:** 70 findings. 64 confirmed, 6 partly confirmed, 0 rejected. 13 were already known, from Phase 0 or a planned slice. The other 57 are new; two of them (F1-3 and F4-1) are the same fault in two places. The reviewer added 4 cases. No finding is a way to run an unverified file or to get active content into a page.

Findings are written `F<flow>-<number>`: 1 recording, 2 transcription, 3 AI model set-up, 4 Chat, library and search, 5 screens. `V-` marks a case the reviewer added.

**New, by destination.** Slices 3.29 to 3.37 are new; the others take extra findings.

| Slice | What | Findings |
|---|---|---|
| 3.3 | The ZIP export also leaves out raw captures and files left by a delete, says so when a library file is damaged, and survives a recording being deleted meanwhile. | F4-12, F4-13, V-4, part of F4-2 |
| 3.7 | An empty capture is not offered for recovery at every start. | F1-7 |
| 3.9 | Windows desktop audio keeps its place with late callbacks, long silence and sleep. | F1-4, V-2 |
| 3.12 | The speaker file is written atomically too. | F2-9 |
| 3.15 | Enter does not stop a running answer. "Unloaded" is shown only when it is true. | F5-5, F5-6 |
| 3.22 | The macOS start limit fits the helper's. A failed save during quit is not reported as missing audio. A failed stop or cancel shows the recorder's true state. | F1-9, F1-10, F5-2 |
| 3.23 | A library change while a question waits does not end it. Stop works during an index sync. No server outlives a crashed app. A cut answer says so. | F4-3, F4-14, F4-17, F4-18 |
| 3.24 | Unreachable branches in the model download step go first. | F3-15 |
| 3.27 | Export window, History, Activity, speaker name and update messages. | F5-4, F5-9, F5-11, F5-12, F5-13 |
| **3.29** | Audio recorded after one source is lost is kept, and the loss is noticed. | F1-2, F1-5, F1-6, V-3 |
| **3.30** | The finished recording is on disk before the raw capture is deleted. | F1-3 |
| **3.31** | Library saves and deletes survive a crash or power cut. | F4-1, F4-2 |
| **3.32** | The user is told when a recording fails, loses a source or can be recovered. | F1-8, F5-1, F5-8, V-1 |
| **3.33** | Transcription retry, late cancel, and a time limit that fits long recordings. | F2-2, F2-3, F2-4, F2-11 |
| **3.34** | Speech engine set-up survives locks, hangs and interruptions. | F2-5, F2-6, F2-7, F2-8, F2-10 |
| **3.35** | Search finds text after a failed re-transcription and in languages without spaces, and a large index can finish. | F4-4, F4-10, F4-11 |
| **3.36** | Chat reads dates, ranges and "latest" correctly. | F4-5, F4-6, F4-7, F4-8 |
| **3.37** | AI model set-up keeps a working install and its records when something fails. | F3-1, F3-2, F3-4, F3-6, F3-7, F3-11, F3-12, F3-14 |
| 4.9 | A scanned recording gets its local date, not UTC. | F4-9 |
| Refactor backlog | A model is read three times in one check, a broken runtime download starts from zero, and small copied helpers. | F3-9, F3-13, F3-16 |

**Known already:**

| Finding | Covered by |
|---|---|
| F1-1 Crash recovery drops the desktop audio | Slice 3.21 |
| F1-11 Orphan cleanup races a new capture | Slice 3.11 |
| F1-12 Unused recorder code | Refactor backlog. The unused timeline builder goes with slice 3.9 |
| F2-1 Lost commit reply deletes the transcript | Slice 3.12 |
| F3-3, F3-5, F3-8, F3-10 Record and files after a cancel or failure | Slice 3.24 |
| F4-15 Empty "New chat" | Slice 3.4 |
| F4-16 Damaged library file | Slice 3.10 |
| F5-3, F5-7 Player and checks after a delete | A6#2, slice 3.43 |
| F5-10 Failed "Ask in Chat" is silent | Slice 3.15 |

**Partly confirmed:** F1-12 (two tests use the unused builder as a reference), F2-2 (the limit is fixed, but how long a real recording takes was not measured), F3-6 (the app's own cancel cannot cause it), F3-10 (follows a written rule, so the contract changes with it), F5-1 (after a crash the recovery window does appear; after a failed stop nothing does), F5-4 (one of three cases does no harm).

**The three questions.** Most steps do one job. State objects hide a hand-over in a few places: who owns a cancel flag after its job ended, when a new runtime becomes final, and which recording owns the export window. The tests catch many real faults, but some only repeat today's result, and several build a state a real crash never leaves. Each slice adds the test that would have failed.

**Not checked:** real Windows or macOS audio devices, a real power cut, sleep, or antivirus lock, recordings of several hours, real models, GPU work and downloads, and the running app. Findings about those rest on reading or on scripts with stand-ins on Linux.

## Confirmed, not in v0.5.3

These are real. Each has a narrow trigger or a small effect, and none loses a saved recording. They are the first candidates for `v0.5.4`. The ones with the largest effect moved into v0.5.3 on `2026-12-22` as slices 3.39 and 3.43 to 3.48. They are fixed (`2026-12-22`, see `todo.md`).

| Group | Findings |
|---|---|
| macOS capture edge cases | A1#5, A1#8, A1#19: fixed in `v0.5.4` (`2026-12-24`) |
| Linux and Windows recorder edge cases | A1#9, A1#13: fixed in `v0.5.4` (`2026-12-24`); A1#13 was not run on Windows yet |
| Spool and manifest validation | A1#7, A1#12, A1#17 |
| Qwen3-ASR decode cost | A3#12 |
| Speaker ID robustness | A3#5, A3#11, A4#14 |
| Summary edge cases | A3#3, A3#4, A3#9, A3#10, A3#20 and one added case |
| Captions | A3#18 |
| Chat retrieval quality | A2#10 |
| Main process | A4#3, A4#12, A4#15, A4#16, the transcription half of A4#9 and one added case |
| Setup | A5#5, A5#6, A5#7 |
| Renderer | A6#4 with its test, A6#10 and one added case |

## Outside feedback, checked

An outside model reviewed the code before this release and its claims were measured before any of them was acted on.

| Claim | Check |
|---|---|
| The summary path throws away the server's explanation on an HTTP 400 | True. This was the root of the v0.5.3 critical fix (slice 1.1). |
| `_sync_connection` and `scan_and_sync_recordings` are too long | True by length: 323 and 274 lines. The audit found no defect caused by their length. Slice R.6 splits them by job. |
| The three recorders are copies of each other | Mostly false. About 110 of roughly 1,300 lines per file are near-identical. The audit confirms the repeated command-line and emitter code (A1#16). |
| The JavaScript side is the least disciplined | Half true. It missed the largest fact: `src/renderer/app.js` is 20,311 lines, about five times its size after the July 2026 refactor. |

The audit found what a size review cannot: 18 findings rated must-fix, most of them in recovery, library files and transcript publishing. None of them comes from the length of the functions the outside review named.
