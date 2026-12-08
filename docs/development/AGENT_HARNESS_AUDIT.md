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
