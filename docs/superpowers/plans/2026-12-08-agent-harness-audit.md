# Agent harness audit implementation plan

**Goal:** Remove remaining workflow friction while preserving privacy, authorization and application correctness gates.
**Approach:** Apply the relevant guidance from [Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses/) to repo-owned development instructions. Two independent Terra audits checked workflow skills and setup/adapters; the lead verified the findings against source.
**Constraints:** Instruction-only changes; no application behavior, personal settings, external publication policy, generated assets or historical plans change. Keep existing licenses, upstream provenance, explicit-only triggers and platform acceptance requirements.

### Task 1: Make release execution proportional
**Files:** `.agents/skills/release-runbook/SKILL.md`, `.agents/skills/release-runbook/references/prompt-templates.md`.
**Implementation:** Replace fixed line counts, wave counts, test durations, subscription percentages and reasoning caps with task dependencies, risk and real resource signals. Make separate review and parallelism conditional. Permit relevant source/test inspection and lockfile review. Retain integrated verification and explicit publication authorization; adapt templates to current branch/base and user scope.
**Validation:** Read both files together against the root guide; inspect templates for hidden mandatory reviews, test exclusions or publication steps.

### Task 2: Honor existing task authorization
**Files:** `.agents/skills/gh-fix-ci/SKILL.md`, `.agents/skills/gh-address-comments/SKILL.md`, `.agents/skills/security-threat-model/SKILL.md`, `skills-lock.json`.
**Implementation:** Distinguish investigation-only requests from authorized fixes, remove redundant selection/approval pauses, ask only for material missing decisions, and retain uncertainty in threat reports. Remove unconditional privilege escalation from comment handling. Mark the newly adapted upstream skill without replacing provenance hashes.
**Validation:** Check diagnosis-only, already-authorized fix and materially ambiguous cases by reading the resulting instructions. Verify metadata through the setup validator.

### Task 3: Record evidence and future evaluation
**Files:** `.agents/README.md`, `docs/development/AGENT_HARNESS_AUDIT.md`, `todo.md`.
**Implementation:** Record findings, retained boundaries, limitations, a small representative-task evaluation protocol and private harness failure reporting. Clarify that instruction byte guards are not execution token budgets. No new reporting service or telemetry.
**Validation:** Run `python3 scripts/agents/validate_setup.py`, `python3 -m unittest scripts.agents.test_validate_setup scripts.agents.test_link_skills`, `sh scripts/agents/link_skills.sh --check` and `git diff --check`. Inspect staged content and all outgoing commit metadata/diffs for private data before the authorized commit/push. App builds and hardware tests do not validate this surface.
