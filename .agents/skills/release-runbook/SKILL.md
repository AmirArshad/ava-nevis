---
name: release-runbook
description: Turn a release or multi-phase implementation plan into sequenced build, targeted review and checkpoint prompts with provider-agnostic model guidance. Use when planning release execution, splitting big phases into coherent tasks or generating sequenced multi-agent prompts.
---

# Release Runbook

Produce a usable execution sequence from the plan, with clear completion criteria, dependencies and applicable gates. Match the workflow to the actual work and user preferences.

1. Resolve the source plan, target branch/base, available tools/models and any real deadline or quota from context. Ask only for missing decisions that affect execution. A single checkout and inline execution are sufficient unless independent work benefits from authorized delegation or worktrees.
2. Group work by shared context, interfaces and dependencies. Choose task size by cohesion and risk rather than diff length. Keep contract changes across processes together where splitting them would obscure correctness. Isolate dependency mutations from work that shares dependency trees; do not share mutable installs between concurrent dependency changes.
3. Assign models and reasoning effort using actual availability, task difficulty and observed results. Honor user-selected models/providers. Do not invent subscription allocations, token countdowns or time limits. If results are shallow, consider supported higher effort before adding process rules. Make separate review useful for concrete risk or an explicit request; do not schedule it after every task by default.
4. Emit a sequence with task, branch/base, file or symbol scope, acceptance criteria, focused validation and integration dependencies. Add review steps only where justified and explain their purpose. One lead owns integrated gates and installers. Follow root validation requirements, reusing evidence while inputs remain unchanged; checkpoint counts and test durations are not fixed.
5. State the requested delivery and remaining native/manual gates. Branch creation, commits, pushes, PRs, merges, tags and releases require the applicable authorization. A generated runbook grants none of these permissions. Preserve the current branch unless the requested workflow calls for another; apply the repo privacy checks before publication.

Use [references/prompt-templates.md](references/prompt-templates.md) when generating copy-paste prompts. Adapt the templates and replace their fields with repo-specific facts; include only relevant steps. If a required input is unknown, identify that dependency rather than inventing a command or model.

When asked to save the strategy, update the plan and `todo.md` with coherent tasks and completion evidence. Keep runtime rules in canonical contracts. Report failures with actionable evidence and unresolved limits; avoid repeated attempts without a new hypothesis.
