# Backend Development Notes

The backend is a set of Python 3.14 modules spawned by the Electron main process. It records audio, enumerates devices, manages recording metadata (retaining legacy `meeting` module/file/schema names until a dedicated refactor), runs transcription, and executes optional local AI add-ons.

For cross-process invariants (recorder stdout JSON, compute queue, AI add-ons, packaging), use the [contracts](../README.md#canonical-contracts). Electron spawns these modules from Pattern C services under `src/main/` (wired by `src/main.js`).

## Architecture Map

### CLI / orchestration entry points

- `backend/device_manager.py` — enumerate and validate audio devices (CLI/JSON contract unchanged).
- `backend/check_permissions.py` — macOS permission checks.
- `backend/meeting_manager.py` — recording history CLI/orchestration (`python -m meeting_manager`); public methods remain instance-method monkeypatch seams over `backend/meetings/`.
- `backend/audio/windows_recorder.py` — Windows microphone plus WASAPI loopback recording.
- `backend/audio/macos_recorder.py` — macOS microphone plus desktop/system audio recording. `macos_capture_spools.py` holds its capture spools and `macos_capture_state.py` its running state, live mute and levels; both are base classes of the recorder.
- `backend/audio/linux_recorder.py` — Linux microphone plus Pulse/PipeWire monitor recording.
- `backend/transcription/parakeet_transcriber.py` — Parakeet v3 using ONNX CPU or CUDA on Windows and Linux and MLX/Metal on Apple Silicon.
- `backend/transcription/qwen3_asr_bootstrap.py` — optional Qwen3-ASR transcription and runtime validation through the CrispASR command line.
- `backend/transcription/tinyasr_transcriber.py` — optional TinyASR transcription and model check through the bundled `tinyasr-cli`.
- `backend/transcription/language_check.py` — asks `tinyasr-cli` which language a saved recording is spoken in. Main decides whether to show a doubt.
- `backend/transcription/readable_audio.py` — measures how much of a recording can still be read, before a new transcript replaces an older one.
- `backend/diarization/guided_transcription.py` — diarization-first speaker-guided transcription.
- `backend/diarization/diarization_pipeline.py` — Speakrs orchestration and speaker merge.
- `backend/diarization/speakrs_runner.py` — token-free Speakrs CLI wrapper (Windows CUDA, macOS CoreML, Linux CUDA).
- `backend/summaries/summary_runner.py` — local summary generation and sidecar output (Summaries & Chat add-on).
- `backend/search/history_index.py` & `backend/search/cli.py` — disposable SQLite FTS5 search index over local recordings, transcripts, speaker names, tags, and summaries.
- `backend/history_qa/qa_runner.py` — local Chat Q&A runner (`llama-server` SSE streaming with `llama-cli` fallback) with retrieval (`retrieval.py`) and fail-closed citation verification (`citation_verifier.py`).
- `backend/summary_process_tree.py` — POSIX process-group / Windows Job Object exit verification for the single-slot model runner. The Qwen3-ASR job uses its Job Object too.

### Shared / extracted helpers (post-refactor)

| Area | Modules |
|------|---------|
| Devices | `backend/device_helpers.py` — blocklist, record shaping, dedupe, sort, macOS virtual loopback |
| Common | `backend/common/sensitive_text.py`, `backend/common/process_priority.py`, `backend/common/wav_extent.py`, `backend/common/linux_maps.py` |
| Meetings | `backend/meetings/cli.py` (command line of `meeting_manager.py`), `normalization.py`, `speaker_names.py`, `scan_import.py`, `scan_sync.py` (the steps of a folder scan), `paths.py`, `store.py`, `owned_files.py` (what belongs to a recording), `recently_deleted.py`, `recently_deleted_io.py`, `recently_deleted_clock.py`, `leftovers.py`, `attention.py` |
| Recorder stdout | `backend/audio/recorder_stdout.py` — structured `send_*` emitters; platform recorders keep thin wrappers |
| Recorder command line | `backend/audio/recorder_cli.py` — shared arguments and the stdin command loop; `recorder_stdin.py` parses the exact tokens and `mute_gate.py` applies live mute; `linux_devices.py`, `macos_pcm.py` hold platform helpers |
| Recorder temps | `backend/audio/recorder_temp_paths.py` — non-scanned `.pcm.tmp` paths |
| Durable capture | `backend/audio/capture_mode.py`, `capture_manifest.py`, `track_spool.py`, `capture_spool_runtime.py`, `capture_alignment.py`, `capture_tracks.py`, `streaming_post_processor.py`, `capture_recovery.py`, `windows_callback_health.py` — capture modes, on-disk spools, shared start-alignment pads, bounded finalize, interrupted-session recovery |
| Audio processing | `backend/audio/processor.py`, `compressor.py`, `wav_io.py`, `constants.py` |
| Track placement | `backend/audio/track_placement.py` (shared), `linux_track_timing.py`, `windows_silent_output.py` — where a block belongs in its track after a gap, and the silent output that keeps Windows loopback delivering |
| macOS capture | `backend/audio/swift_audio_capture.py`, `macos_stereo_repair.py`, `macos_desktop_diagnostics.py`, `swift_pcm_alignment.py`, `swift_helper_status.py` |
| Transcription | `backend/transcription/base_transcriber.py`, `formatting.py`, `captions.py`, `cuda_probe.py`, `parakeet_bootstrap.py`, `parakeet_mlx.py`, `parakeet_onnx.py`, `parakeet_start_copy.py` (the optimized copy of the int8 model for a faster start), `parakeet_segments.py`, `windows_cuda.py`, `qwen3_asr_transcriber.py`, `qwen3_asr_chunking.py`, `evened_sound.py` and `evened_engines.py` (quiet speech raised for the engine, never in the recording) — shared timestamp/caption sidecar/Markdown helpers, CUDA probes, and the Parakeet and Qwen3-ASR runtimes |
| Diarization | `backend/diarization/audio_prep.py`, `speaker_segments.py` — ffmpeg 16 kHz mono prep and speaker-segment normalization |
| Summaries | `backend/summaries/sidecar_io.py`, `summary_pipeline.py`, `summary_grounding.py`, `summary_language.py`, `language_labels.py`, `language_label_data.py` (labels and weekday names), `templates.py`, `llama_runtime.py`, `hf_model_downloader.py` |
| Search & Chat | `backend/search/history_index.py` (schema, connection, public functions) over `index_common.py`, `passages.py`, `index_sync.py`, `index_query.py`, `win_files.py`; `backend/search/cli.py`, `backend/history_qa/query_parsing.py`, `backend/history_qa/retrieval.py`, `backend/history_qa/citation_verifier.py`, `backend/history_qa/answer_language.py` (language of an answer), `quote_translations.py`, `search_words.py` (search words in other languages); `backend/common/text_language.py` (language of a text from its words, no model) |

## Setup

Use the repo-root setup instructions in [CONTRIBUTING.md](../../CONTRIBUTING.md) and install platform requirements into a repo-local `.venv`.

Windows:

```bash
py -3.14 -m pip install -r requirements-windows.txt -r requirements-dev.txt
```

macOS:

```bash
python3.14 -m pip install -r requirements-macos.txt -r requirements-dev.txt
```

Linux:

```bash
python3.14 -m pip install -r requirements-linux.txt -r requirements-dev.txt
```

## Useful Commands

Device enumeration:

```bash
python backend/device_manager.py
```

Python tests:

```bash
npm run test:python
```

Syntax checks of `backend/`, `scripts/` and `build/`:

```bash
npm run test:python-syntax
# or: python scripts/check_python_syntax.py
```

## Important Contracts

- Recorder control-flow messages are structured JSON on stdout (`levels`, `event`, `warning`, `error`).
- Recorder stderr is debug-only.
- Windows recorder final JSON uses `audioPath`; macOS and Linux use `outputPath`. Electron accepts both (intentional; not a pending unification).
- Stop/finalize failures must emit structured `success: false` JSON (with recoverable paths when a final or temp file exists), not only a stderr traceback.
- Platform recorders always spill mic/desktop capture to durable `{stem}.capture/` track spools during recording. Stop finalizes via bounded `finalize_capture` (no whole-session RAM mix). Interrupted sessions recover through `audio.capture_recovery`. Processing profiles are `windows-v1`, `macos-v1`, and `linux-v1`.
- Capture spool segments (`.pcm.part`) and session dirs must never be scan-imported as meetings.
- Meeting metadata writes must preserve file locks, atomic temp-file writes, corrupt backups, and transactional add/delete behavior.
- Optional AI add-ons must never write Hugging Face tokens to logs, metadata, transcripts, summaries, or progress events.

For complete cross-process invariants, read the [contracts](../README.md#canonical-contracts).

### Python backend

Spawned per-invocation by `src/main/` services — not a long-running server. Platform split is explicit and intentional: `windows_recorder.py` vs `macos_recorder.py` vs `linux_recorder.py`. Parakeet selects its platform adapter inside the shared transcription entry point. Shared stdout emitters live in `backend/audio/recorder_stdout.py`; platform recorders keep thin `_send_*` wrappers so the Electron contract stays stable.

**Windows gotcha:** manifest-less `*.capture` cleanup must probe `session.lock` with `timeout=0`, re-check `manifest.json` and that the folder holds no audio (`may_hold_audio` in `backend/meetings/capture_folders.py`), **release the lock, then** delete the folder. Releasing before the delete is mandatory on Windows — an open lock file cannot be removed.

## Maintenance hotspots

- `src/main.js` — composition root; easy to regress via service wiring and start or quit order.
- `src/renderer/app.js` and the feature files that load before it — one shared script scope; load order and shared state are easy to break.
- `src/main/recorder/` and `src/main/transcription/` (wired by `recorder-service.js` and `transcription-service.js`) — most IPC and subprocess orchestration.
- `backend/audio/windows_recorder.py` — timing-, sample-rate-, and callback-sensitive.
- `backend/audio/macos_recorder.py` — threading + native helper + permission edge cases.
- `backend/audio/linux_recorder.py` — Pulse/PipeWire SoundCard capture; vanished-monitor poll; linux-v1 finalization.
- `build/prepare-resources.js` — packaging-critical and platform-specific.
