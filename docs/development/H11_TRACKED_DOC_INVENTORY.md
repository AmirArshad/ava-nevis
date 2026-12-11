# H-11 tracked documentation inventory

Scope is the documentation sync on `release/0.5.0`. Use the [release plan](../superpowers/plans/2026-12-05-v0.5.0-release-and-store-plan.md) for H-11 sequencing and the [qualification record](V0_5_QUALIFICATION.md) for H-9 evidence. Final Linux and Windows H-9 qualification and the release cut remain open.

```sh
git grep -inE 'whisper|pyannote|ctranslate2|CUDA 12' -- \
  '*.md' '*.txt' '*.rst' '*.adoc' docs legal tests/manual
```

## Updated

| Tracked docs | Verdict and reason |
|---|---|
| `AGENTS.md`, `README.md`, `docs/README.md` | Updated engine, setup, privacy and channel guidance. The README identifies v0.4.1 as the published release. |
| `docs/guides/{README,SETUP_GPU,TRANSCRIPTION_GUIDE,TROUBLESHOOTING,LINUX_EXPERIMENTAL,AUR_PACKAGE_GUIDE,MACOS_INSTALLATION,MACOS_FEATURE_COMPATIBILITY}.md` | Updated user guidance. `LINUX_EXPERIMENTAL.md` retains the historical CachyOS capture evidence and the legacy runtime uninstall rule. |
| `docs/store/{README,RUNBOOK,DISTRIBUTION_PARITY_MATRIX,microsoft-submission}.md` | Updated Store runtime requirements and pending checks. RUNBOOK Wave 1 records the superseded implementation plan. MS-5 tests rejection of the older Toolkit for CUDA 13 backends. |
| `docs/development/{ADVERSARIAL_REVIEW_PROMPTS,BACKEND,BUILD_INSTRUCTIONS,INSTALLER_IMPLEMENTATION,LOCAL_AI_MODEL_CATALOG,SETUP_GPU,TESTING}.md` | Updated live maintenance and test guidance. The model catalog retains its dated pre-Workstream-H assessment, legacy summary pins and upgrade cache paths. The old GPU guide path redirects to the canonical user guide. |
| `docs/development/contracts/{ipc,local-ai,packaging}.md` | Updated GPU, Store and distribution policy. Retained references document old IPC/schema/cache compatibility, upgrade cleanup, legacy summary runtimes, detector diagnostics and fail-closed packaging checks. |
| `tests/manual/{linux-experimental-beta-checklist,local-ai-addons-checklist,recording-smoke-checklist,recording-transcription-regression-checklist}.md` | Updated current test procedures. Retained terms appear in dated hardware evidence or tests of legacy migration and cleanup. |
| `docs/initiatives/{README,ROADMAP}.md`, `todo.md` | Updated live status and pointers. Dated milestones, old decisions, upgrade requirements and prior builds remain as implementation history. |
| `THIRD_PARTY_NOTICES.md` | Updated current NVIDIA runtime ownership. Remaining references credit upstream Speakrs model sources or identify legacy Speakrs and summary dependencies. |

## Historical, archived and legacy records

| Tracked docs | Verdict and reason |
|---|---|
| `docs/completed/**`, `docs/releases/**` | Existing archives and release notes. Matches describe prior shipped or investigated behavior. |
| `docs/architecture/background-transcription-queue-before-after.svg`, `docs/initiatives/{AVANEVIS_CODEBASE_REFACTOR,FEATURE_BACKGROUND_TRANSCRIPTION_QUEUE,LINUX_SUPPORT,LOCAL_INFERENCE_PERFORMANCE}.md` | Historical design diagrams, implementation plans and proposals. Current equivalents are linked from the Markdown records. |
| `docs/development/{PARAKEET_COMPATIBILITY,SPEAKRS_BENCHMARKS,SPEAKRS_SPIKE_NOTES}.md` | Historical, with markers pointing to current contracts or qualification. |
| `docs/development/{AGENT_SETUP_AUDIT,CERTIFICATE_TRUST_MAINTENANCE_2026-10,DEPENDABOT_TRIAGE,DEPENDENCY_ASSESSMENT_2026-10-08,DEPENDENCY_MAINTENANCE_2026-10,DEPENDENCY_SWEEP_2026-11-03}.md` | The setup, certificate and dependency audits retain dated findings. |
| `docs/development/{V0_4_*,V0_5_*,V2_*,V3_*}.md` | Dated qualification, benchmark and audit evidence. The v0.5.0 records preserve earlier slices for comparisons, while the current rows describe their own exact host and artifact. |
| `docs/superpowers/{plans,specs}/**` | Prior design and implementation history. The active v0.5.0 plan explicitly supersedes the earlier engine and runtime choices in Sections 0–8 and names retired components in Workstream H and its implementation history. |
| `legal/speakrs-model-pack/ATTRIBUTION.md` | Required provenance for the pinned Speakrs model pack, including converted upstream model and parameter sources. |

The inventory itself contains the search expression. Runtime source, including renderer HTML, is outside this documentation scan. Other tracked docs and text manifests had no retired-term matches and required no H-11 update. This includes the other recording, persistence and macOS audio contracts, the Store identity worksheet, the recording storage guide, and the agent skill guides. Generated legal inventories and the release compliance assets remain with the post-bump release task.

## Per-file verdicts

Every file in each row shares its verdict. **Current** means checked with no H-11 edit required. **Attribution** covers current upstream provenance and retained license records. **Historical** includes dated analysis and superseded plans, and **Archived** covers existing completed-work and release records.

| Directory | Verdict | Filenames |
|---|---|---|
| `.` | Current | `CLAUDE.md`, `CONTRIBUTING.md`, `LICENSE.txt`, `requirements-common.txt`, `requirements-dev.txt`, `requirements-linux-build.txt` |
| `.` | Current | `requirements-linux.txt`, `requirements-macos-build.txt`, `requirements-macos.txt`, `requirements-windows-build.txt`, `requirements-windows.txt`, `requirements.txt` |
| `.` | Updated | `AGENTS.md`, `README.md`, `THIRD_PARTY_NOTICES.md`, `todo.md` |
| `.agents` | Current | `README.md` |
| `.agents/archive/frontend-design` | Current | `LICENSE.txt`, `SKILL.md` |
| `.agents/skills/executing-plans` | Current | `SKILL.md` |
| `.agents/skills/finishing-a-development-branch` | Current | `SKILL.md`, `discard.md`, `merge-locally.md` |
| `.agents/skills/frontend-design` | Current | `LICENSE.txt`, `SKILL.md` |
| `.agents/skills/frontend-design/references` | Current | `website-design-ideas.md` |
| `.agents/skills/gh-address-comments` | Current | `LICENSE.txt`, `SKILL.md` |
| `.agents/skills/gh-fix-ci` | Current | `LICENSE.txt`, `SKILL.md` |
| `.agents/skills/grill-me` | Current | `SKILL.md` |
| `.agents/skills/grill-with-docs` | Current | `SKILL.md` |
| `.agents/skills/handoff` | Current | `SKILL.md` |
| `.agents/skills/release-runbook` | Current | `SKILL.md` |
| `.agents/skills/release-runbook/references` | Current | `prompt-templates.md` |
| `.agents/skills/requesting-code-review` | Current | `SKILL.md`, `code-reviewer.md` |
| `.agents/skills/security-best-practices` | Current | `LICENSE.txt`, `SKILL.md` |
| `.agents/skills/security-best-practices/references` | Current | `golang-general-backend-security.md`, `javascript-express-web-server-security.md`, `javascript-general-web-frontend-security.md`, `javascript-jquery-web-frontend-security.md`, `javascript-typescript-nextjs-web-server-security.md`, `javascript-typescript-react-web-frontend-security.md` |
| `.agents/skills/security-best-practices/references` | Current | `javascript-typescript-vue-web-frontend-security.md`, `python-django-web-server-security.md`, `python-fastapi-web-server-security.md`, `python-flask-web-server-security.md` |
| `.agents/skills/security-threat-model` | Current | `LICENSE.txt`, `SKILL.md` |
| `.agents/skills/security-threat-model/references` | Current | `prompt-template.md`, `security-controls-and-assets.md` |
| `.agents/skills/skill-creator` | Current | `LICENSE.txt`, `SKILL.md` |
| `.agents/skills/skill-creator/references` | Current | `openai_yaml.md` |
| `.agents/skills/systematic-debugging` | Current | `CREATION-LOG.md`, `SKILL.md`, `condition-based-waiting.md`, `defense-in-depth.md`, `root-cause-tracing.md`, `test-academic.md` |
| `.agents/skills/systematic-debugging` | Current | `test-pressure-1.md`, `test-pressure-2.md`, `test-pressure-3.md` |
| `.agents/skills/to-spec` | Current | `SKILL.md` |
| `.agents/skills/update-release-website` | Current | `SKILL.md` |
| `.agents/skills/verification-before-completion` | Current | `SKILL.md` |
| `.agents/skills/writing-plans` | Current | `SKILL.md`, `plan-document-reviewer-prompt.md` |
| `.claude` | Current | `README.md` |
| `backend` | Current | `requirements.txt` |
| `build` | Current | `ICON_NEEDED.txt` |
| `docs` | Updated | `README.md` |
| `docs/architecture` | Current | `long-recording-safety-before-after.svg` |
| `docs/architecture` | Historical | `background-transcription-queue-before-after.svg` |
| `docs/completed` | Archived | `CODE_REVIEW_REMEDIATION_2026-05.md`, `DESIGN_LOCAL_AI_ADDONS.md`, `FEATURE_AUDIO_VISUALIZER.md`, `FEATURE_AUTO_UPDATER.md`, `FEATURE_COMBINED_BUTTON.md`, `FEATURE_SPEAKER_DIARIZATION.md` |
| `docs/completed` | Archived | `FEATURE_TRANSCRIPT_SUMMARIES.md`, `FIRST_TIME_UX_IMPROVEMENTS.md`, `FULL_AUDIT_REMEDIATION_ARCHIVE.md`, `INSTALLER_PERFORMANCE_IMPROVEMENTS.md`, `INSTALLER_SIZE_NOTES.md`, `MACOS_SUPPORT.md` |
| `docs/completed` | Archived | `PLAN_LOCAL_AI_FEATURES.md`, `README.md`, `SESSION_NOTES.md`, `TRANSCRIPTION_RETRY_RECOVERY.md`, `json-based-events.md` |
| `docs/completed/archive` | Archived | `AGENT_GUIDE.md` |
| `docs/completed/audits` | Archived | `MACOS_QUALITY_AUDIT.md`, `MACOS_SECURITY_AUDIT.md`, `README.md`, `SECURITY_AUDIT.md` |
| `docs/completed/todo-archives` | Archived | `README.md`, `TODO_ARCHIVE_2026-05-15.md`, `TODO_ARCHIVE_2026-05-16_ELECTRON_UPGRADE.md`, `TODO_ARCHIVE_2026-05-18_LOCAL_AI_ADDONS.md`, `TODO_ARCHIVE_2026-05-20_CODE_REVIEW_REMEDIATION.md`, `pre-public-launch.md` |
| `docs/development` | Current | `AGENT_HARNESS_AUDIT.md`, `AGENT_USAGE_AUDIT.md`, `LINUX_AUDIO_TROUBLESHOOTING.md`, `MACOS_ICONS.md`, `RELEASE_COMPLIANCE.md`, `RELEASE_FFMPEG_NOTICE.md` |
| `docs/development` | Historical | `AGENT_SETUP_AUDIT.md`, `CERTIFICATE_TRUST_MAINTENANCE_2026-10.md`, `DEPENDABOT_TRIAGE.md`, `DEPENDENCY_ASSESSMENT_2026-10-08.md`, `DEPENDENCY_MAINTENANCE_2026-10.md`, `DEPENDENCY_SWEEP_2026-11-03.md` |
| `docs/development` | Historical | `PARAKEET_COMPATIBILITY.md`, `SPEAKRS_BENCHMARKS.md`, `SPEAKRS_SPIKE_NOTES.md`, `V0_4_QUALIFICATION.md`, `V0_5_BUNDLE_AUDIT.md`, `V0_5_CI_PIPELINE_AUDIT.md` |
| `docs/development` | Historical | `V0_5_PERFORMANCE_BASELINE.md`, `V0_5_QUALIFICATION.md`, `V2_10_INFERENCE_PERFORMANCE.md`, `V2_10_LANGUAGE_MODEL_QUALIFICATION.md`, `V2_10_LINUX_RELEASE_QUALIFICATION.md`, `V2_10_SUMMARY_QUALIFICATION.md` |
| `docs/development` | Historical | `V2_11_SPEAKRS_ELECTRON_QUALIFICATION.md`, `V2_12_NATIVE_DEPENDENCIES.md`, `V2_12_PYTHON_DEPENDENCIES.md`, `V2_12_QUALIFICATION.md`, `V2_9_DEPENDENCY_COMPATIBILITY.md`, `V3_0_QUALIFICATION.md` |
| `docs/development` | Historical | `V3_1_QUALIFICATION.md`, `V3_2_QUALIFICATION.md` |
| `docs/development` | Updated | `ADVERSARIAL_REVIEW_PROMPTS.md`, `BACKEND.md`, `BUILD_INSTRUCTIONS.md`, `H11_TRACKED_DOC_INVENTORY.md`, `INSTALLER_IMPLEMENTATION.md`, `LOCAL_AI_MODEL_CATALOG.md` |
| `docs/development` | Updated | `SETUP_GPU.md`, `TESTING.md` |
| `docs/development/contracts` | Current | `macos-audio.md`, `meeting-persistence.md`, `recording.md` |
| `docs/development/contracts` | Updated | `ipc.md`, `local-ai.md`, `packaging.md` |
| `docs/guides` | Current | `MEETING_TRANSCRIPTION.md` |
| `docs/guides` | Updated | `AUR_PACKAGE_GUIDE.md`, `LINUX_EXPERIMENTAL.md`, `MACOS_FEATURE_COMPATIBILITY.md`, `MACOS_INSTALLATION.md`, `README.md`, `SETUP_GPU.md` |
| `docs/guides` | Updated | `TRANSCRIPTION_GUIDE.md`, `TROUBLESHOOTING.md` |
| `docs/initiatives` | Current | `AUR_PACKAGING_AND_AUTOMATION.md`, `FABLE_REFACTOR_PLAN_REVIEW_PROMPT.md`, `FEATURE_ECHO_CANCELLATION.md`, `FEATURE_SETUP_WIZARD.md`, `LONG_RECORDING_SAFETY.md`, `MACOS_AUDIO_ARCHITECTURE.md` |
| `docs/initiatives` | Current | `MEETING_OBJECTS_AND_PRIVATE_SYNC.md`, `phase-0-smoke-baseline.md` |
| `docs/initiatives` | Historical | `AVANEVIS_CODEBASE_REFACTOR.md`, `FEATURE_BACKGROUND_TRANSCRIPTION_QUEUE.md`, `LINUX_SUPPORT.md`, `LOCAL_INFERENCE_PERFORMANCE.md` |
| `docs/initiatives` | Updated | `README.md`, `ROADMAP.md` |
| `docs/releases` | Archived | `v0.3.2.md`, `v0.4.0.md`, `v0.4.1.md`, `v2.10.0.md`, `v2.10.1.md`, `v2.10.2.md` |
| `docs/releases` | Archived | `v2.10.3.md`, `v2.11.0.md`, `v2.12.0.md`, `v2.5.0.md`, `v2.6.0.md`, `v2.7.0.md` |
| `docs/releases` | Archived | `v2.8.0.md`, `v2.9.0.md`, `v3.0.0.md`, `v3.1.0.md`, `v3.2.0.md` |
| `docs/store` | Current | `microsoft-identity.md` |
| `docs/store` | Updated | `DISTRIBUTION_PARITY_MATRIX.md`, `README.md`, `RUNBOOK.md`, `microsoft-submission.md` |
| `docs/superpowers/plans` | Current with historical sections | `2026-12-05-v0.5.0-release-and-store-plan.md` |
| `docs/superpowers/plans` | Historical | `2026-07-13-recording-awareness-and-long-recording-safety.md`, `2026-07-14-capture-spool-architecture.md`, `2026-07-14-recovery-regression-hardening.md`, `2026-07-15-cancel-recording-discard.md`, `2026-07-16-speakrs-diarization-migration.md`, `2026-08-28-linux-experimental-compatibility.md` |
| `docs/superpowers/plans` | Historical | `2026-08-28-v2.8.0-linux-core-beta-release.md`, `2026-08-28-v2.9.0.md`, `2026-09-01-v2.9-linux-ai-addons.md`, `2026-09-02-linux-speakrs-review-hardening.md`, `2026-09-03-linux-speakrs-only.md`, `2026-09-04-documentation-instruction-synchronization.md` |
| `docs/superpowers/plans` | Historical | `2026-09-04-macos-speakrs-integrity-manifest.md`, `2026-09-04-v2.9-capture-modes.md`, `2026-09-06-inference-performance.md`, `2026-09-06-parakeet-integration.md`, `2026-09-06-v2.10.md`, `2026-09-07-agent-setup.md` |
| `docs/superpowers/plans` | Historical | `2026-09-07-language-model-policy-whisper-large.md`, `2026-09-07-settings-navigation-shortcuts.md`, `2026-09-07-summary-languages-and-models.md`, `2026-09-22-cachyos-parakeet-qualification.md`, `2026-09-22-parakeet-three-platform-gpu.md`, `2026-09-23-parakeet-review-fixes.md` |
| `docs/superpowers/plans` | Historical | `2026-09-30-qwen-chunk-budget-fix.md`, `2026-10-01-macos-urllib3-audit.md`, `2026-10-03-v2.10-release-preparation.md`, `2026-10-03-v210-adversarial-fixes.md`, `2026-10-08-dependency-upgrades-prompt.md`, `2026-10-08-history-language-design.md` |
| `docs/superpowers/plans` | Historical | `2026-10-09-python-modernization.md`, `2026-10-13-dependabot-maintenance.md`, `2026-10-13-held-dependency-qualification.md`, `2026-10-20-v2.10.2.md`, `2026-11-03-ci-failures.md`, `2026-11-03-dependency-sweep.md` |
| `docs/superpowers/plans` | Historical | `2026-11-03-hf-xet-qualification.md`, `2026-11-03-v2.10.3-release.md`, `2026-11-03-windows-dependency-qualification.md`, `2026-11-10-v2.11-speaker-upgrade.md`, `2026-11-15-agent-usage.md`, `2026-11-18-audio-import-design-prompt.md` |
| `docs/superpowers/plans` | Historical | `2026-11-18-local-audio-import-design.md`, `2026-11-18-v2.12.md`, `2026-11-20-v3.0-adversarial-review-plan.md`, `2026-11-20-v3.0-chat-design.md`, `2026-11-20-v3.0-release-plan.md`, `2026-11-21-v3.1-release-plan.md` |
| `docs/superpowers/plans` | Historical | `2026-11-21-v3.1-ux-designs.md`, `2026-11-22-v3.2-release-plan.md`, `2026-12-08-agent-harness-audit.md` |
| `docs/superpowers/specs` | Historical | `2026-09-01-v2.9-linux-ai-addons-design.md` |
| `legal` | Current | `FFMPEG-COMPLIANCE.json`, `PYTHON-BUNDLED-PACKAGES.md`, `ffmpeg-SOURCE-OFFER.txt` |
| `legal/speakrs-model-pack` | Attribution | `ATTRIBUTION.md` |
| `legal/speakrs-model-pack/LICENSES` | Attribution | `Apache-2.0-cudarc.txt`, `Apache-2.0.txt`, `CC-BY-4.0.txt`, `MIT-cudarc.txt`, `MIT-onnxruntime.txt`, `MIT-pyannote.txt` |
| `tests/fixtures` | Current | `README.md`, `llama-cli-v0.3.0-help.txt`, `summary-context-qualification-en.md`, `summary-context-qualification-fa.md` |
| `tests/manual` | Current | `summary-language-fixtures.json`, `summary-language-review-fixtures.json` |
| `tests/manual` | Updated | `linux-experimental-beta-checklist.md`, `local-ai-addons-checklist.md`, `recording-smoke-checklist.md`, `recording-transcription-regression-checklist.md` |
