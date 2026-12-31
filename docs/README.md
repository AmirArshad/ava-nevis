# Documentation Index

This directory separates current guides, maintainer references, completed implementation notes, and future initiatives.

## Current release

- [v0.5.6 release notes](releases/v0.5.6.md) — latest release ([status](completed/todo-archives/TODO_ARCHIVE_2026-12-31_V0_5_0_TO_V0_5_6.md#v056--languages-and-what-was-left-from-v055), [qualification](development/V0_5_QUALIFICATION.md#v056-checks-on-four-computers-2026-12-30))
- [v0.5.5 release notes](releases/v0.5.5.md) ([status](completed/todo-archives/TODO_ARCHIVE_2026-12-31_V0_5_0_TO_V0_5_6.md#v055--parity-with-the-iphone-and-ipad-app), [qualification](development/V0_5_QUALIFICATION.md#v055-phase-6-windows-2026-12-29))
- [v0.5.4 release notes](releases/v0.5.4.md) ([status](completed/todo-archives/TODO_ARCHIVE_2026-12-31_V0_5_0_TO_V0_5_6.md#v054--runtime-upgrades-and-recorder-timing), [qualification](development/V0_5_QUALIFICATION.md#v054-phase-5-check-of-the-signed-build-on-macos-2026-12-25))
- [v0.5.3 release notes](releases/v0.5.3.md) ([status](completed/todo-archives/TODO_ARCHIVE_2026-12-31_V0_5_0_TO_V0_5_6.md#released-v053--summary-fixes-code-health--bug-fixes), [qualification](development/V0_5_QUALIFICATION.md#v053-phase-6-qualification), [code audit](development/V0_5_3_AUDIT.md), [code map](development/V0_5_3_CODE_HEALTH.md))
- [v0.5.2 release notes](releases/v0.5.2.md) ([status](completed/todo-archives/TODO_ARCHIVE_2026-12-31_V0_5_0_TO_V0_5_6.md#released-v052--multilingual-asr-farsi-focus), [Persian accuracy record](development/qwen3-asr-accuracy.md)).
- [v0.5.1 release notes](releases/v0.5.1.md) ([runtime upgrades](development/V0_5_1_RUNTIME_UPGRADES.md))
- [v0.5.0 release notes](releases/v0.5.0.md)
- [v0.4.1 release notes](releases/v0.4.1.md)
- [v0.4.0 release notes](releases/v0.4.0.md)
- [v0.5.0–v0.5.6 qualification record and open gates](development/V0_5_QUALIFICATION.md)
- [H-11 tracked documentation inventory](development/H11_TRACKED_DOC_INVENTORY.md)
- [v0.4.0 qualification record](development/V0_4_QUALIFICATION.md)
- [v0.3.2 release notes](releases/v0.3.2.md) — first public release. Install manually from internal 3.x builds.
- [Release downloads](https://github.com/AmirArshad/ava-nevis/releases)
- [Roadmap and open qualification](../todo.md)
- [App store distribution guide](store/README.md) ([execution runbook](store/RUNBOOK.md), [distribution parity matrix](store/DISTRIBUTION_PARITY_MATRIX.md))

Earlier internal releases and their qualification records are retained as historical evidence. Links in those records to the former private repository may require archive access. These records include [v3.2.0](releases/v3.2.0.md) and its [qualification](development/V3_2_QUALIFICATION.md).

## Current User Guides

- [Troubleshooting](guides/TROUBLESHOOTING.md)
- [Transcription guide](guides/TRANSCRIPTION_GUIDE.md)
- [GPU setup](guides/SETUP_GPU.md)
- [Recording library and transcript storage](guides/MEETING_TRANSCRIPTION.md)
- [macOS installation](guides/MACOS_INSTALLATION.md)
- [macOS feature compatibility](guides/MACOS_FEATURE_COMPATIBILITY.md)
- [Linux experimental beta](guides/LINUX_EXPERIMENTAL.md)
- [Arch User Repository (AUR) package guide](guides/AUR_PACKAGE_GUIDE.md)

## Canonical Contracts

- [IPC contract](development/contracts/ipc.md)
- [Local AI contract](development/contracts/local-ai.md)
- [Meeting persistence contract](development/contracts/meeting-persistence.md)
- [Recording contract](development/contracts/recording.md)
- [Packaging contract](development/contracts/packaging.md)
- [macOS desktop-audio contract](development/contracts/macos-audio.md)

## Development References

- [Build instructions](development/BUILD_INSTRUCTIONS.md)
- [Testing guide](development/TESTING.md)
- [Installer implementation](development/INSTALLER_IMPLEMENTATION.md)
- [Backend development notes](development/BACKEND.md)
- [Linux audio troubleshooting](development/LINUX_AUDIO_TROUBLESHOOTING.md)
- [macOS icon notes](development/MACOS_ICONS.md)
- [Local AI model catalog](development/LOCAL_AI_MODEL_CATALOG.md)
- [Speech model hosting](development/MODEL_HOSTING.md)
- [Speakrs soak / benchmarks](development/SPEAKRS_BENCHMARKS.md)
- [Release compliance](development/RELEASE_COMPLIANCE.md)
- [Dependabot triage](development/DEPENDABOT_TRIAGE.md) (historical May 2026)

## Validation Checklists

- [Recording smoke checklist](../tests/manual/recording-smoke-checklist.md)
- [Recording/transcription regression checklist](../tests/manual/recording-transcription-regression-checklist.md)
- [Local AI add-ons checklist](../tests/manual/local-ai-addons-checklist.md)
- [Linux experimental beta checklist](../tests/manual/linux-experimental-beta-checklist.md)

## Legal And Release Notices

- [Third-party notices](../THIRD_PARTY_NOTICES.md)
- [Speakrs model-pack attribution](../legal/speakrs-model-pack/ATTRIBUTION.md)
- [Bundled Python packages](../legal/PYTHON-BUNDLED-PACKAGES.md)

## New Initiatives

- [Roadmap](initiatives/ROADMAP.md)
- [Cross-platform toolbar mini controller](initiatives/FEATURE_TOOLBAR_MINI_CONTROLLER.md)
- [Chromium browser extension](initiatives/FEATURE_CHROMIUM_EXTENSION.md)
- [Acoustic echo cancellation](initiatives/FEATURE_ECHO_CANCELLATION.md)
- [AUR packaging and automation](initiatives/AUR_PACKAGING_AND_AUTOMATION.md)
- [Audio setup wizard](initiatives/FEATURE_SETUP_WIZARD.md)
- [macOS audio architecture improvements](initiatives/MACOS_AUDIO_ARCHITECTURE.md)

## Completed Reference (kept under initiatives/)

- [Linux support plan](initiatives/LINUX_SUPPORT.md) — historical; see the [current Linux guide](guides/LINUX_EXPERIMENTAL.md)
- [Back-to-back recording & transcription queue](initiatives/FEATURE_BACKGROUND_TRANSCRIPTION_QUEUE.md) — shipped in v2.6.0 · [before/after SVG](architecture/background-transcription-queue-before-after.svg)

- [AvaNevis codebase refactor](initiatives/AVANEVIS_CODEBASE_REFACTOR.md) — **complete** (2026-07-09); design + phase history for maintainers

## Completed Work And Historical Notes

- [Completed implementation docs](completed/)
- [Completed audits](completed/audits/)
- [Completed TODO archives](completed/todo-archives/)
- [Dependabot triage (May 2026)](development/DEPENDABOT_TRIAGE.md) — historical; see root `todo.md` for current dependency hygiene
