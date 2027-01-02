# Testing Guide

This document explains how to set up and run the regression test suite on a new machine.

## What Exists Today

About 10,000 automated tests cover logic, process contracts, stored data and the pages. A full run takes minutes on a computer with several processors.

It includes:

- JavaScript tests for main-process helpers, Pattern C service behavioral/deps tests (recorder, transcription, audio import, summary, History search, History Q&A, chat thread store, model library & single-slot process runner, auto-updater), renderer helper suites (tags, speaker labels, chat, subtitle exports, model library UI), IPC/compute-queue source-scan characterization, and facade export snapshots
- JavaScript syntax checks for **all** `.js` files under `src/`, `scripts/` and `build/` (recursive glob via `scripts/check-js-syntax.js`)
- Python unit tests for backend modules (`meeting_manager` / `meetings/`, SQLite FTS5 `history_index`, `history_qa` retrieval & citation verifier, tag-aware summary templates & language checks, sensitive-text redaction, recorder & spool recovery helpers, captions, diarization/Speakrs utilities)
- Recursive Python syntax checks under `backend/`, `scripts/` and `build/` (`npm run test:python-syntax`)
- Manual checklists for hardware-dependent recording and local AI flows

It does not yet include full end-to-end recorder automation with real audio devices.

## Measuring transcription accuracy

Keep audio, reference text and hypotheses outside the checkout. For each
configuration, write a local UTF-8 JSONL file with one aligned pair per line.
Include failures as empty hypotheses so dropped speech still counts.

```json
{"reference":"این یک آزمایش است","hypothesis":"این یک آزمایش"}
```

Run `python scripts/benchmarks/score_transcriptions.py pairs.jsonl`. The
offline scorer adds edit counts across utterances before dividing by the
total reference length. It reports both word error rate (WER) and character
error rate (CER) as fractions, or `null` for a zero denominator. Whitespace
separates words and is ignored for CER. Both sides receive NFC normalization,
case folding, punctuation splitting, Persian yeh/kaf and digit normalization,
and removal of joiners, tatweel and Arabic vocalization marks. These rules
are for comparison only. The app preserves transcript spelling.

Use identical audio and references for paired runs. Report missing output,
names, numbers, negations and unwanted script changes separately. See the
[Qwen3-ASR Persian comparison](qwen3-asr-accuracy.md) for an example.

## Prerequisites

- Node.js 24 or newer; CI uses 24. The JavaScript tests do not all pass on Node 22
- Python 3.14 recommended

Verify versions:

```bash
node --version
```

macOS:

```bash
python3 --version
```

Windows:

```powershell
py -3.14 --version
```

## Install Test Dependencies

### Node.js dependencies

```bash
npm ci
```

The test scripts use the Python of `.venv` when there is one. Without it they use `py -3.14` on Windows, and `python3.14` and then `python3` on macOS and Linux. Install the packages below with that same Python, for example with `.venv` activated and `python -m pip` in place of the command shown.

### Python test dependencies only

#### Windows

```powershell
py -3.14 -m pip install -r requirements-dev.txt
```

#### macOS

```bash
python3 -m pip install -r requirements-dev.txt
```

#### Linux

```bash
python3 -m pip install -r requirements-dev.txt
```

### Python app + test dependencies

Install the platform runtime requirements plus the test requirements if you also want to run the desktop app locally.

#### Windows

```bash
py -3.14 -m pip install -r requirements-windows.txt -r requirements-dev.txt
```

#### macOS

```bash
python3 -m pip install -r requirements-macos.txt -r requirements-dev.txt
```

#### Linux

```bash
python3 -m pip install -r requirements-linux.txt -r requirements-dev.txt
```

## Run Tests

### JavaScript regression tests + syntax checks

```bash
npm test
```

This runs:

- `npm run test:syntax`
- `npm run test:js`

### Python Regression Tests

Use this for routine validation; it selects the Python described under the setup above (`.venv` first).

Cross-platform wrapper:

```bash
npm run test:python
```

Arguments after `--` go to pytest: `npm run test:python -- tests/python/test_x.py`, `npm run test:python -- -k name`. `npm run test:js` takes the arguments of `node --test` in the same way.

A full run uses up to eight processes (pytest-xdist): not more than the processors, and one for each 1.5 GB of memory. Without pytest-xdist the run says how to install it and uses one process. Tests of one file can run at the same time as each other: a test may not use a fixed port, a fixed path outside `tmp_path`, or a file that another test wrote.

On macOS a named slow file gets several processes too, within the same limits: every file that imports `recorder_process`, `test_saved_length.py`, and a folder that holds one of them. `tests/python/test_recorder_source_loss.py` takes 35 seconds with eight processes and 221 with one. Other files, and a test named as `file::test`, run in one process. On Windows and Linux every named path runs in one process, until five clean runs in a row were seen there. Give a slow file several there yourself, for example `npm run test:python -- tests/python/test_recorder_source_loss.py -n 8`.

Your own choice always wins, also in `PYTEST_ADDOPTS`: `-n 0` runs everything in one process. Your own `-n` is not limited: use no more than the processors, and one for each 1.5 GB of memory. A run with `--pdb`, `--trace`, `-s` or `--stepwise` stays in one process.

**Read the skipped tests.** A test that lacks a tool skips itself and the run stays green. Without `ffmpeg` on the `PATH`, the tests that save a real recording skip. `npm run test:python -- -rs` lists the reasons, and `npm run test:js` prints the number at the end. A number that grew means that an area is no longer tested on that system.

Recursive Python syntax check of `backend/`, `scripts/` and `build/`:

```bash
npm run test:python-syntax
```

Direct commands are still useful when debugging interpreter-specific issues.

macOS:

```bash
python3 -m pytest tests/python
```

Windows:

```powershell
py -3.14 -m pytest tests/python
```

### Run everything

The audio- and video-import regressions pin the readers and audio decoders for
WAV, MP3, Opus, M4A, MP4, MOV, M4V, MKV, WebM, and AVI, and generate real
fixtures with FFmpeg. Use an FFmpeg build with MP3, Opus, and FLAC encoders and
an Ogg muxer on `PATH`, or set `AVANEVIS_TEST_FFMPEG` to the prepared binary
(`build/resources/ffmpeg/ffmpeg` or `ffmpeg.exe`). The packaging jobs use the
manifest-pinned binary from `build/resources/ffmpeg`.

```bash
npm run test:all
```

### Platform differences in the suites

- The Swift helper tests that read real pipes skip on Windows, where `select()` works on sockets only. The helper ships only on macOS. They run on macOS and Linux.
- Renderer layout tests run with motion reduced and with motion allowed on every host. CI's Windows and macOS runners report reduced motion and most desktops do not.
- Source-scan tests read files through `readUtf8` in `tests/js/source-scan-helpers.js`, which accepts Windows line endings.

### Which tests to write

The clean-up of December 2026 read every test. Do not bring these kinds back:

- A test that cannot fail: it compares a constant with a copy of itself, or checks what it put into its own fake.
- A test of Node, pytest, the DOM or a trivial test helper instead of our code.
- A check that a removed function, button or text is still gone. Packaging checks that retired packages do not ship, and the clean-up of files of older versions, are live rules and stay.
- A regular expression over source text, when a test can run the code. It breaks with every rewrite and misses the mistakes.
- A second test of the same path. Look for the existing test and add the case there.

Do not sit through a real retry pause or time limit: use the mocked timers of Node, or `skip_waits` of `tests/python/no_waits.py`. Start Python from a JavaScript test through `pythonCommand` of `tests/js/python-command.js`, never as a bare `python3`.

### Time limits

- Python: `pytest.ini` stops the run when one test takes longer than 120 seconds and prints every thread's stack. With several processes only that process ends by itself, and `tests/python/conftest.py` then ends the run and names the test.
- JavaScript: `npm run test:js` fails a test that waits longer than three minutes, and the run goes on. When no test starts or ends for five minutes, for example because a test file left a timer or a child process open, it ends the run with everything that the run started. It then names the files and tests that are still open and those that failed before. Another `--test-timeout=<ms>` moves both limits, and `--test-timeout=0`, `--watch` and `--inspect` turn them off. A bare `node --test` has neither limit.

A page test waits for the state it needs, with a limit of 30 seconds, and never for a fixed time. Hosted Macs are so slow under load that something else can come first: a window that opens by itself after 1.5 seconds, or a key whose effect is read too early. Put what must stand in the way in place before the page starts to look.

### Memory limits

`npm run test:js` runs at most four test files at once (fewer with fewer processors) and gives every Node process 2 GB of heap, also those that a test starts. A leak then ends as one failed file instead of a frozen computer. `--test-concurrency` and `NODE_OPTIONS=--max-old-space-size=<MB>` override it. A bare `node --test` has neither limit, and memory outside the heap, such as buffers, is not limited.

A fake page element that links to its parent and its children goes through `hideLinks` in `tests/js/fake-element-links.js`, as the shared page of `renderer-page-helpers.js` does. When an assertion fails, Node prints both values nearly without a depth limit, and with visible links that took gigabytes for one failed `assert.equal`. Prefer the shared page to a new fake.

### Temp files and local machine hygiene

`npm run test:js` and `npm run test:python` run through
`scripts/run-with-test-tmp.js`, which points `TEMP`/`TMP`/`TMPDIR` at a per-run
`avanevis-test-run-*` sandbox and deletes it when the run exits (pass or fail).
Sandboxes from killed runs are swept by the next run. Set
`AVANEVIS_KEEP_TEST_TMP=1` to keep one for debugging. Tests may keep using
`os.tmpdir()` / `tempfile` freely, but invoke suites through the npm scripts
rather than bare `node --test` or `pytest` so cleanup still happens.

Windows adds one taskbar tray entry per distinct executable path, so launching
the app from many folders piles up stale "AvaNevis"/"electron" entries:

- Run packaged smoke tests from `dist\win-unpacked\AvaNevis.exe` with an
  isolated `--user-data-dir`. When a separate release candidate must be
  extracted, reuse one fixed folder (`%TEMP%\avanevis-candidate`) instead of a
  new uniquely named folder per run.
- After qualification or heavy testing, run `npm run clean:windows-dev` (dry
  run) and then `npm run clean:windows-dev -- -Apply`. It removes stale
  AvaNevis/dev Electron tray entries and `avanevis-*` folders in `%TEMP%` older
  than an hour. Installed apps, shortcuts and `%APPDATA%` data are never touched.

## Windows Example Setup

From a clean Windows machine:

```powershell
npm ci
py -3.14 -m pip install -r requirements-windows.txt -r requirements-dev.txt
npm run test:all
```

If you only want the regression suite and not the full runtime stack:

```powershell
npm ci
py -3.14 -m pip install -r requirements-dev.txt
npm test
npm run test:python
```

## Manual Recorder Validation

The automated suite does not replace hardware validation.

Before and after recorder changes, run the manual smoke checklist:

- `tests/manual/recording-smoke-checklist.md`
- `tests/manual/recording-transcription-regression-checklist.md`

This is especially important for:

- macOS desktop audio capture
- macOS desktop-audio-to-transcript validation, especially browser/YouTube speech through the CoreAudio tap path
- macOS System Audio Recording and Screen Recording fallback permission flows
- long recording stop/drain behavior
- quit during active recording
- Windows loopback recording

## Code-size guard rails

- **Size.** No source file under `src/`, `backend/`, `scripts/`, `build/`, `swift/` or `native/` may pass 1,500 lines, and no function under `src/` or `backend/` may pass 250 lines of its own (nested functions not counted). The exceptions are in `tests/js/budgets/`, one file per area. A recorded number must equal the current size: after you shrink one, run `node scripts/update-source-budgets.js`. It never raises a number, and `tests/js/source-size-budget.test.js` holds the files that may have one and their highest sizes.
- **Lost names.** `node scripts/check-free-identifiers.js` checks that every name under `src/` resolves and that no function is written twice in one place. It runs in the suite.
- **Start-up smoke.** `tests/js/renderer-startup-smoke.test.js` opens the real page with stubbed IPC, visits every tab and the setup wizard, and fails on any renderer error or missing script tag. A new IPC channel that the page calls needs an answer in `tests/fixtures/electron/renderer-smoke-ipc.js`.
- **Main process start-up.** `tests/js/main-startup.test.js` runs the real `src/main.js` in plain Node with a stub in place of Electron. It checks the registered channels, the window's paths, the names each service gets, and that quit waits for AI work. If it reports a name `main.js` does not pass, pass it, or add it to `tests/fixtures/main-startup/names-main-does-not-pass.json` when the service has its own default.
- **Shared state objects.** `tests/js/shared-state-objects.test.js` fails when one of the state objects listed at its top (`appState`, `recorderState`, `chatTurn` and others) is copied, renamed or unpacked. Add a new one to that list.
- **Moving code.** `scripts/apply-move.js` moves line ranges named in a manifest under `scripts/move-manifests/`. A finished manifest is deleted, so the folder does not exist between moves; the header of `check-move-only.js` shows the form. `scripts/check-move-only.js` proves that a commit changed nothing else and prints the lines that connect the files. `scripts/rewrite-state-object.js` and `scripts/check-state-object-roundtrip.js` do the same for turning a service's shared `let` variables into one object. The header of each script describes its use.

## Regression themes

When changing IPC, recording, or local AI behavior, run `npm run test:all` and consult the relevant contract in `docs/development/contracts/`. High-value automated areas:

| Area | Examples |
|------|----------|
| Recorder stdout | `parseRecordingStopResult`, `parseRecorderStdoutChunk`, `success: false` fixtures, `tests/js/recorder-event-contract.test.js` |
| Main services | `tests/js/*-service.behavioral.test.js`, `recorder-service.deps.test.js`, IPC contract snapshots |
| Meeting paths | Recordings-dir guards, symlink rejection, `collectPythonProcessOutput` JSON limits |
| Compute queue | `runWallClockComputeAction`, `compute-queue-membership.test.js`, transcription/diarization/summary timeouts |
| First-launch setup and Record prompts | `onboarding-wizard-helpers.test.js`, `record-banner-helpers.test.js`, `downloads-indicator-helpers.test.js`, `cuda-migration-helpers.test.js`, `test_audio_only_capture.py` |
| Performance behavior | `perf-cold-start.test.js`, `perf-gpu-renderer.test.js`, `test_capture_efficiency.py` |
| Updates | Download only of the update that the last check found, `https:` replay validation |
| Privacy | `backend/common/sensitive_text.py`, redacted progress and AI error fields |
| Idle network | `tests/js/network-privacy.test.js` (spellcheck dictionary downloads off for every session, main window `webPreferences`, renderer CSP); packaged idle capture method in `V0_5_QUALIFICATION.md` (`H-16`) |

Full remediation checklist (archived): [`docs/completed/todo-archives/TODO_ARCHIVE_2026-05-20_CODE_REVIEW_REMEDIATION.md`](../completed/todo-archives/TODO_ARCHIVE_2026-05-20_CODE_REVIEW_REMEDIATION.md).

## CI Coverage

CI currently runs (`.github/workflows/ci.yml`). Every job has a timeout, which `tests/js/ci-workflow.test.js` enforces:

- Change detection (`changes`): pure documentation pushes/PRs touching only `docs/**/*.md`, `README.md`, `todo.md`, or `.github/markdown-link-config.json` run `validate-docs` and skip heavy OS build/test/audit jobs; per-OS packaging and native Rust/Swift build steps (`package-macos`, Windows `build:dir`/Speakrs in `package-windows`, and Linux `AppImage`/`pacman`/`deb`/Speakrs in `package-linux`) run on `workflow_dispatch` or when shared packaging/dependency/`native/` tool/legal/workflow files or that OS's build/verifier/requirements files change, while routine `src/` / `backend/` / `tests/` pushes run the full Python + JS test suites on all 3 OSes using cached `ffmpeg`; initial/force pushes, missing base SHAs, `workflow_dispatch`, and `schedule` always fail open
- Python unit tests in four processes (eight on the owner's Mac), native host build-requirements closure checks, and recursive syntax checks on Windows and macOS (`test-backend-windows`, `test-backend-macos`). Windows runs the test files in two halves (`scripts/python_test_share.py`), and the other checks in the first one. The macOS job runs the JavaScript tests first, and the Python tests also when those fail
- Linux tests in two jobs on every code push: syntax checks and JavaScript tests under `xvfb` (`test-frontend-linux`, split over two machines), Python tests and syntax checks (`test-backend-linux`). Both have Node and the Python packages, because some JavaScript tests start the real backend and some Python tests start Node, and tests skip themselves without them
- Each system runs the slow tests with a recorder process for its own recorder only (`AVANEVIS_OWN_RECORDER_ONLY`, read by `tests/python/conftest.py`). The three systems together run all of them. A local run without that variable has every recorder
- Windows JavaScript regression tests (`tests/js`) in two halves, which Node splits by file (`--test-shard`), and parallel syntax checks in the first one (`test-frontend`)
- Path-gated Speakrs and TinyASR CLI tests + CPU smoke + packaged Windows dir smoke (`package-windows`). It also runs the two JavaScript tests that need the prepared Windows Python. They skip themselves everywhere else, so `scripts/required-tests-reporter.js` fails this job when one of them skips or no longer exists
- Path-gated Swift helper build, Speakrs and TinyASR CLI tests + CPU smoke, and packaged macOS app/DMG verification including unchecked-hash Python bytecode verification (`package-macos`)
- The new app in `native/app` on Linux, Windows and macOS, when it or `ci.yml` changed (`test-app`): format, lints and tests, without a release build. The packaging jobs make its package with `build/package-app.js` and run the tests of the helper and of a whole recording with it; a change in `native/app` starts them only when it is in `files.rs` or `main.rs`, which find the parts of the package. They also check the format and the lints of `speakrs-cli`, `speakrs-cpu-smoke` and `tinyasr-cli`
- The Linux jobs install only the Ubuntu packages that GitHub's image lacks, and fail when a tool that they expect there is missing
- Path-gated Linux packages (`package-linux`): TinyASR CLI tests, Speakrs CLI tests/smoke with `tests/python/test_speakrs_cli_contract.py` on the built program (it fails there when the program is missing; elsewhere it skips), resource preparation, AppImage + pacman + experimental deb (compressed on all processors here, `XZ_DEFAULTS`, but not in a release), and `scripts/verify-linux-packaging.js` (bundled Python/ffmpeg/backend/`speakrs-cli`, static AppImage runtime, pacman `.PKGINFO`, Debian control)
- Security & dependency audits (`security-audit`, `optional-runtime-audit`, `cargo-audit`): `npm audit`, cross-platform build-requirements closure + strict `pip_audit_inventory.py` checks for Windows/macOS/Linux build pins on `ubuntu-latest`, `pip-audit` across all five Parakeet locks (`parakeet-linux-cpu`, `parakeet-linux-cuda`, `parakeet-macos-metal`, `parakeet-windows-cpu`, `parakeet-windows-cuda`) plus bootstrap `pip` with drift detection and canary, and `cargo audit --deny warnings`
- Pinned download check (`check-pinned-downloads`, Mondays and manual runs): every model, runtime and wheel address is still available and unchanged
- Documentation checks (`validate-docs`): markdownlint and link checks
- On-demand qualification (`workflow_dispatch` with `qualify_installers=true`, moved off routine per-push CI in `H-15`): Windows NSIS install/uninstall (`scripts/verify-windows-installer.ps1`), read-only macOS DMG verification (`scripts/verify-macos-installer.sh`), Windows ONNX Runtime 1.32.0 vs 1.31.1 ETW telemetry + Silero VAD parity (`scripts/qualify-windows-onnx.ps1`), and Linux `strace` CPU ONNX VAD network/parity qualification (`scripts/qualify-onnx-vad.py`). Run locally or via manual workflow dispatch whenever bumping `onnxruntime`.

The macOS jobs run on a Mac of GitHub, or on the owner's Mac when it is offered for exactly that commit. The offer is the repository variable `MAC_RUNNER_OFFER`: the commit and a random part, which is also the only label of the runner. Each job gets a new runner, which GitHub removes afterwards. The owner's Mac keeps npm's cache and the pinned build downloads itself, builds Swift and Rust new, and shares only the Speakrs smoke files with GitHub's caches. It has the processors to run the JavaScript and the Python tests at once, as two steps with a result each. Forks, reruns and every other commit always use GitHub's Macs. "Set up job" names the runner, and the two kinds of Mac can have different versions of macOS and Xcode. Keep names, paths and other private details of the Mac out of what a job prints: the logs are public.

A macOS job without steps that ended after about 15 minutes had no runner. One that failed with a step that never ended lost its runner: the owner's Mac dropped out, which GitHub notices after 10 minutes. Neither is a test failure. `rerun-without-runner.yml` starts such jobs again, at most twice, when nothing else failed; GitHub runs that workflow only from the default branch. By hand: `gh run rerun <run-id> --failed` runs it again when no other job failed. Otherwise pick it with `gh run view <run-id> --json jobs` and `gh run rerun --job <databaseId>`.

Linux Core Beta hardware smoke (Omarchy/CachyOS Pulse/PipeWire recording, packaged AppImage Settings/legal-notices/CPU transcription) is manual — see `tests/manual/recording-smoke-checklist.md` and `docs/initiatives/LINUX_SUPPORT.md`. Friend distro/desktop coverage is `tests/manual/linux-experimental-beta-checklist.md`. The Phase 3 60-minute soak was cancelled 2026-08-27 (not run). Ubuntu 24.04 desktop recording/`safeStorage` smoke is still open.

## Packaged transcription and distribution checks

Use the [recording](../../tests/manual/recording-smoke-checklist.md) and [local AI](../../tests/manual/local-ai-addons-checklist.md) checklists on the exact installer under qualification. Start from a fresh profile to check that startup leaves model downloads idle and that explicit Parakeet setup enables CPU `int8` on Windows and Linux or Metal on Apple Silicon. Verify automatic language detection with Parakeet v3, and that TinyASR and Qwen3-ASR write in the language chosen on Record.

Check Parakeet CUDA 13, driver-only Speakrs and Summaries & Chat separately. Windows Direct downloads isolated runtimes. MSIX uses its bundled runtimes and the relevant NVIDIA system components. Check that an explicit GPU failure remains a failed GPU attempt. Compare Direct and Store updater behavior and **Support AvaNevis** visibility and capture at least five idle minutes for the spellcheck regression. Record evidence per artifact in [H-9 qualification](V0_5_QUALIFICATION.md).

## Troubleshooting

### `python3: No module named pytest`

Install the test requirements:

```bash
python3 -m pip install -r requirements-dev.txt
```

### `numpy` or `soxr` import failures

`soxr` is bundled on **Windows, macOS, and Linux** packaged builds (`requirements-*-build.txt`) because shared spool finalization imports `processor.StatefulResampler`. Local dev/CI still needs it for `tests/python/test_processor.py` via `requirements-dev.txt` (not `requirements-macos.txt`).

Reinstall the Python test requirements:

```bash
python3 -m pip install -r requirements-dev.txt
```

### Windows uses `py` instead of `python3`

Use:

```powershell
py -3.14 -m pytest tests/python
```

### Recorder behavior passes tests but fails on real hardware

That can still happen. Run the manual smoke checklist in `tests/manual/recording-smoke-checklist.md`.
If the change touches recorder failure handling or process messaging, also compare the output with the messages pinned in `tests/js/main-process-helpers.test.js` and `tests/js/recorder-event-contract.test.js`.

## Validation

Check commands per toolchain — full setup lives in [CONTRIBUTING.md](../../CONTRIBUTING.md):

- JS: `npm test` (regression suite and the syntax check of `src/`, `scripts/` and `build/`)
- Python: `npm run test:python`, `npm run test:python-syntax`
- Everything: `npm run test:all`
- Device smoke: `python backend/device_manager.py`
- macOS helper: `swift build -c release --arch arm64` inside `swift/AudioCaptureHelper`

**Which one to run.** Start with the smallest relevant command. Escalate to `npm run test:all` when the change is cross-cutting, or touches recorder, persistence, packaging, or security — and always before opening a PR. These two rules do not conflict: small-first is for iterating, `test:all` is the pre-PR gate.

Hardware-dependent paths are covered by manual checklists, not CI: `tests/manual/recording-smoke-checklist.md` and `tests/manual/local-ai-addons-checklist.md`.

**Fakes must model the real dependency.** A green suite is not evidence when the test double is shaped more conveniently than the library. The 2026-08-28 Linux pre-merge review found three defects hidden this way — `is_pulse_port_unavailable` matched every `FakePort` and no real `pulsectl.EnumValue`, and no tray test ever decoded an actual image file. When a helper interprets a third-party object or a shipped asset, assert against the real type (`pytest.importorskip`) or the real bytes, not only a hand-written stand-in.

CI runs JS + Python tests, Python and JS syntax checks, manifest tests, and packaged-build smoke — **not** full end-to-end with real audio devices. Characterization gates worth knowing about: IPC/compute-queue source scans and facade export snapshots in `tests/js/`, plus recorder stdout contracts in `tests/js/recorder-event-contract.test.js` and `tests/python/test_recorder_event_contract.py`.

Non-obvious validation targets: transcript JSON shape still matches renderer expectations; complete-cache detection stays aligned across JS and Python; add-on status still covers `notConfigured`, `downloading`, `validating`, `ready`, `error`, `unsupported`; Speakrs uses driver-only CUDA (Turing+ NVIDIA GPU on Windows/Linux, CoreML on macOS) with no Hugging Face token; summary setup cancellation removes partial files **without** deleting a previously valid install.
