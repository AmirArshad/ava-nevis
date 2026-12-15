# AvaNevis Agent Guide

Local recording, import and transcription. Electron, plain JS, Python 3.14, Swift and Rust. Pins in package.json and native manifests.

## Quick commands

Use repo root, npm lockfile and Python 3.14 .venv.

| Task | Command / expected signal |
|---|---|
| Node install | `npm ci` — locked deps |
| Run / dev | `npm start` / `npm run dev` — Electron (needs desktop session); then `npm run clean:windows-dev` |
| JS syntax / tests | `npm run test:syntax` / `npm test` — exit 0 |
| Python tests / syntax | `npm run test:python` / `npm run test:python-syntax` — exit 0 |
| Full pre-PR gate | `npm run test:all` — exit 0; hardware acceptance is manual |
| Installers | `npm run build` / `npm run build:mac` / `npm run build:linux` on matching host — `dist/` |
| Agent setup checks | `python3 scripts/agents/validate_setup.py` — exit 0 (Windows: `py -3.14`) |

Native checks in docs/development/TESTING.md.

## Repo map

- `src/main.js`: lifecycle, tray, quit drain, wiring; keep it a composition root.
- Follow `src/renderer/app.js` → `window.electronAPI` in `src/preload.js` → `src/main/` → `src/main/python-runtime.js` → Python. Read both sides for contract changes.
- Capture/persist/search/updates (`src/main/`): `recorder-service.js` (`backend/audio/`), `audio-import-service.js`, `backend/meeting_manager.py` (`backend/meetings/`), `history-search-service.js` (`backend/search/`), `updater-service.js`.
- Local AI (`src/main/`, `src/ai-addon/`): `transcription-service.js` (`backend/transcription/`), `backend/diarization/`, `summary-service.js` (`backend/summaries/`), `history-qa-service.js` (`backend/history_qa/`), `summary-process-slot.js`.
- Packaging: `build/prepare-resources.js`, `build/download-manifest.js`, package.json, `.github/workflows/`. Native: `swift/AudioCaptureHelper/`, `native/speakrs-cli/`.
- Pure renderer logic: `src/renderer/*-helpers.js` + `tests/js/*-helpers.test.js`. Plain JS, explicit platforms, Python spawns per call.

## Invariants / do-not

- No cloud processing, telemetry, background uploads, embedded/proxied secrets or hidden downloads. Model/add-on setup is explicit; summaries are user-triggered. Tokens stay in safeStorage and validated stdin; jail legacy cleanup.
- Store recordings, metadata, FTS5 search, Chat threads and AI sidecars in Electron userData, never the repo. Preserve locks, atomic writes, recovery, non-destructive speaker names/tags and stop/discard semantics.
- Run one model process at a time; release before switching, setup tests or removal. Keep citations verified against retrieved transcripts.
- Preserve Windows 10/11 x64, macOS arm64 and Linux x86_64 (packaging owns macOS minimum). New transcription is Parakeet v3 only: bundled CPU int8 (Windows/Linux), CUDA 13 after explicit setup (Windows DLLs within MAX_PATH), MLX (Apple Silicon); no CPU fallback for GPU requests.
- Linux device IDs are opaque strings; never parseInt. Keep feature GPU gates, Repair and legacy Uninstall. Linux speaker ID is driver-only Speakrs; Summaries & Chat need their own CUDA gate; never add CPU/cloud fallbacks.
- Keep supported Omarchy/CachyOS Hyprland/Wayland/PipeWire distinct from experimental tiers. Base acceptance claims on compatibility evidence, never CI alone.
- Update IPC owner, preload, all renderer callers and characterization tests together. Keep facade export keys and AI_ADDON_PROGRESS_CHANNEL / AI_ADDON_CANCEL_CODE values.
- UI/docs use `recording`/`audio`/`Summaries & Chat`; internal modules, IPC, DOM IDs and `meetings.json`/`meeting_*` names stay.
- Never edit generated resources, dist, native targets, Swift .build, caches or local data. Update locks deliberately; never commit secrets/local settings. Follow `.agents/README.md` privacy checks before commits/publication.
- Read the applicable canonical contract before editing:

| Surface | Read first |
|---|---|
| Recorder, capture, discard, spools, recovery | `docs/development/contracts/recording.md` |
| AI add-ons, tokens, downloads, queues, quit, GPU/cache policy | `docs/development/contracts/local-ai.md` |
| Prepared resources, installers, signing, tray | `docs/development/contracts/packaging.md` |
| Swift helper or macOS desktop audio | `docs/development/contracts/macos-audio.md` |
| Recording/meeting metadata, tags, speakers, scan/import, search | `docs/development/contracts/meeting-persistence.md` |
| Main/preload/renderer, exports, cross-cutting change checklists | `docs/development/contracts/ipc.md` |

## Working agreements

- Default inline; delegate independent high-context work or when asked. File-level plans only; skip for trivial fixes. No forced chains.
- Code quality: map blast radius first (callers, tests, fixtures, config, exports, data-loss/security risks); for bug fixes, grep callers and fix root cause once. Smallest complete change: existing helper → stdlib/platform → installed dep → minimal code; delete before adding; no unrequested abstractions/wrappers/options. Never cut trust-boundary validation, data-loss handling, security, hardware calibration or requested scope.
- Leave a focused test for new non-trivial logic (branches, loops, parsers, security, bug fixes); skip for trivial edits. Mark deliberate limits with `shortcut: <limit>, <when to upgrade>`. End replies with a brief skip/risk note when relevant.
- Iterate with focused tests; run `npm run test:all` before PRs and cross-cutting, recorder, persistence, packaging or security changes. Docs/setup edits use their own checks. Use real types/bytes where fakes hide behavior.
- Reuse passing evidence while code/deps/env are unchanged (including commit/push); inspect final diff and rerun only for changed inputs or open risks. One lead owns full-suite/installer gates.
- Search paths/symbols first; load contracts once; read plans/lockfiles selectively; skip generated/ignored trees.
- Log verbose output to ignored files, keep exit code, read summaries/failures; wait for completion (no short polls). One build per output tree; clear `ELECTRON_RUN_AS_NODE` before launching packaged Electron.
- Stage/commit/push/publish only with user authorization; never credit AI tools in commits/PRs (`Co-Authored-By` / "Generated with").
- Edit AGENTS.md, adapters or skill wiring only for explicit instruction/setup work. Keep runtime facts in contracts and status in todo.md; trust scripts/tests/evidence over stale prose.

## Skills index

Load `.agents/skills/<name>/SKILL.md` once per match; prefer repo adaptations. Explicit-only skills never auto-run; discovery grants no publish/discard permission.

| Skill | Trigger |
|---|---|
| writing-plans | Requested plan or multi-file design |
| executing-plans | Implement a supplied/resumed plan |
| finishing-a-development-branch | Explicit integration/cleanup decision |
| verification-before-completion | Before claiming completion or passing checks |
| systematic-debugging | Investigate a bug, failed test or anomaly |
| requesting-code-review | Requested review or high-risk change |
| gh-fix-ci | Diagnose failing GitHub Actions PR checks |
| gh-address-comments | Address GitHub PR review or issue comments |
| security-best-practices | Explicitly requested security review |
| security-threat-model | Explicitly requested threat model |
| grill-me | Explicitly requested design interview |
| grill-with-docs | Explicit design interview + ADR/glossary |
| handoff | Explicitly requested conversation handoff |
| to-spec | Explicit spec synthesis and issue creation |
| skill-creator | Author or update a project skill |
| release-runbook | Sequenced build/review prompts with routing |
| windows-sandbox | Clean Windows guest testing (Direct/Store/CPU) |
| update-release-website | Preparing or publishing a public release |
| frontend-design | Visual/layout/HTML/CSS work in src/renderer |
| ponytail-audit | Whole-repo bug, race and bloat audit |
| ponytail-debt | List shortcut comments and missing triggers |

## Deeper docs

Windows: docs/development/V0_5_QUALIFICATION.md. Hardware acceptance: tests/manual/recording-smoke-checklist.md, tests/manual/local-ai-addons-checklist.md. Status: todo.md.
