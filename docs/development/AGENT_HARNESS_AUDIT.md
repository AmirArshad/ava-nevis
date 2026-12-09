# Agent harness audit — 2026-12-08

## Scope and conclusion

Reviewed tracked root instructions, workflow skills, release prompt templates, setup/adapters and previous usage findings. Two independent Terra agents supplied read-only audits; the lead checked their findings and implemented the changes. No personal sessions, device configuration or application data were used.

[Anthropic's article](https://claude.dev/blog/unhobbling-agent-harnesses/) recommends removing obsolete scaffolding, calibrating delegation and effort, exposing real resource constraints and measuring results. Its reported savings come from illustrative benchmarks, not this repository or its models. They do not establish expected savings here.

The [November usage audit](AGENT_USAGE_AUDIT.md) had already addressed most root-level issues: on-demand skills, proportional review, evidence reuse and bounded build output. Remaining conflicts were concentrated in less frequently used skills. We retained correctness checks and real privacy/authorization boundaries.

## Findings and changes

| Surface | Observed issue | Implemented response |
|---|---|---|
| `release-runbook/SKILL.md` | Fixed diff sizes, wave counts, test durations, subscription allocations and reasoning caps could override task needs. | Choose coherent tasks, model effort and checkpoints from dependencies, risk and real constraints. |
| Release prompt templates | Required fresh-thread review, restricted source/test inspection, omitted lockfiles and embedded Git publication commands. | Conditional targeted review, relevant source and dependency inspection, actual base/branch facts and authorized delivery. |
| `gh-fix-ci/SKILL.md` | Required another approval and a nonexistent planning-skill reference even for authorized fixes. | Distinguish diagnosis from fixing; proceed within existing authority and preserve delivery boundaries. |
| `gh-address-comments/SKILL.md` | Required a selection pause and elevated permissions for all commands. | Address actionable feedback within scope; ask only for blocking ambiguity and use normal tool permissions. |
| `security-threat-model/SKILL.md` | Required feedback before every final report. | Ask for material missing context; otherwise report assumptions and conditional rankings. |
| Setup guide | No concise harness failure reporting or task comparison protocol. | Add sanitized blocker reporting and a small evaluation protocol. Clarify that byte guards limit instruction size, not task execution. |

The root guide and runtime contracts remain unchanged. No new mandatory reviewer, agent roles, reporting service, hidden configuration, telemetry or runtime fallback was introduced. Upstream provenance and licenses remain intact; the newly adapted comment skill is marked `localModified`.

## Evaluation protocol

Use naturally occurring comparable tasks rather than replaying publication or user-data operations. Sample a small documentation edit, a reproducible regression fix and a multi-surface change/runbook. Record scope, model/tool versions, completion criteria, required check outcomes, repeated calls, elapsed time and available usage counters. Keep raw evidence local and ignored; save only sanitized aggregates when requested.

Compare completion/correctness first, then work repeated without changed inputs, clarification stalls and resource use. Account for task complexity and cache/environment differences. If a removed instruction permits an observed failure, add the smallest scoped rule with its reason and evaluate again. Do not infer a percentage saving from prompt bytes or a single task. New sessions must load the revised skills before runtime behavior can be assessed.

## Validation and limitations

- `python3 scripts/agents/validate_setup.py`: passed, including all 18 skills and their metadata, links, adapters, index and context-size guards.
- `python3 -m unittest scripts.agents.test_validate_setup scripts.agents.test_link_skills`: passed (17 tests).
- `sh scripts/agents/link_skills.sh --check`: passed.
- `git diff --check`: passed; final changed content reviewed for private data.

These are instruction-only changes. No application suite, installer, audio/GPU test or native platform acceptance is claimed. No controlled task-level quality, cost or time improvement has yet been measured. Existing sessions may retain old instructions; no personal/global settings were changed.

See the [implementation plan](../superpowers/plans/2026-12-08-agent-harness-audit.md) for file scope and acceptance criteria.

## Follow-up audit — 2026-12-09

A second full-repo audit across all 18 skills, helper docs, `AGENTS.md`, `.cursor/rules/*.mdc`, and `scripts/agents/validate_setup.py` caught remaining friction left over from upstream skills and the Dec 8 pass:

| Surface | Observed issue | Implemented response |
|---|---|---|
| `security-threat-model/references/prompt-template.md` | Still mandated the pre-report feedback pause and `MUST` booster removed from `SKILL.md` in `afe869a`. | Aligned template process and output format with `SKILL.md` (ask only for material missing context; otherwise emit report with explicit assumptions). |
| `grill-me`, `grill-with-docs`, `to-spec` | Broken references to nonexistent `/grilling`, `/domain-modeling`, and `/setup-matt-pocock-skills`; `to-spec` hardcoded unauthorized tracker publish, `ready-for-agent`, and `LONG`/`NOT` boosters. | Replaced broken stubs with concise self-contained interview instructions; made `to-spec` seam checks conditional, required explicit authorization before publishing, and removed boosters. |
| `security-best-practices` & `security-threat-model` | Listed as explicit-only in `AGENTS.md` without `disable-model-invocation` or Codex `allow_implicit_invocation: false`; `security-best-practices` had boosters, contradictory passive mode, and a report-then-wait stall. | Enforced explicit-only invocation in frontmatter, `agents/openai.yaml`, `validate_setup.py`, and `.agents/README.md`; removed passive mode, boosters, and stall on authorized fixes. |
| `frontend-design` | Loaded ~235 lines of optional marketing-site rules and a duplicate pre-delivery checklist on every Electron UI edit. | Offloaded website aesthetics to on-demand `references/website-design-ideas.md` without the redundant checklist; kept Electron product-UI guidance in `SKILL.md`. |
| `requesting-code-review/code-reviewer.md`, `writing-plans/plan-document-reviewer-prompt.md`, `systematic-debugging/*.md` | Persona filler, generic 22-bullet checklist, `## Critical Rules`, mandatory praise, `Dispatch after:` auto-review cue, redundant `dot` diagrams, and over-broad `EVERY layer` / `NEVER fix just the symptom` boosters. | Scoped reviewer template to AvaNevis contracts and `[TEST_EVIDENCE]`; marked plan reviewer optional; removed redundant `dot` diagrams and calibrated debugging/defense-in-depth helpers to real boundaries. |
| `skill-creator`, `handoff`, `update-release-website` | Outdated `py -3.11` and `quick_validate.py` contradiction in `skill-creator`; minor over-prescription in `handoff` and `update-release-website`. | Updated to `py -3.13` and `validate_setup.py`; softened optional steps and scoped website review to affected surfaces. |
| `AGENTS.md`, `.cursor/rules/*.mdc`, `validate_setup.py` | Blanket `"delegate only when requested"` rule; 4-rule Cursor fan-out on `src/renderer/**` and duplicate contract pointers; `"context budget"` error wording in validator. | Recalibrated sub-agent and trivial-plan wording in `AGENTS.md`; merged duplicate Cursor rules (`renderer-patterns` into `electron-ipc`, `transcription-model-cache` into `local-ai-addons`), narrowed `frontend-design-skill` and `meeting-metadata` globs, added duplicate-target check, and renamed validator messages to `"instruction size guard"`. |

`opencode.json` (`"task": "ask"`) and archival files in `systematic-debugging/` were left untouched as non-destructive defaults.
