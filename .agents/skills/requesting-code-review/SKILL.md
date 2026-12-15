---
name: requesting-code-review
description: Use for a requested code review or a concrete high-risk change where targeted review materially reduces risk. Routine task completion does not trigger a separate review workflow.
---

# Requesting Code Review

Review proportionately and inline by default. Ask before delegating; review need is not permission to spawn a worker.

1. Scope the review to changed files, callers, callees and tests. Inspect the working diff for uncommitted work; use the real base for committed changes, not an assumed `HEAD~1` or `origin/main`.
2. Check in order:
   - **Correctness & contracts:** bugs, boundary/empty/zero edge cases, broken callers, IPC/preload/renderer and platform contracts.
   - **Risk & scale:** security, privacy/secret leaks, data-loss writes, check-then-write races, unbounded state or lock/process bugs.
   - **Tests & lean:** risky new logic missing a focused test; dead code, unused options, speculative abstractions or duplicate helpers. Respect documented `shortcut:` limits unless already crossed.
3. Require a concrete failure case per finding; skip vague style nits. Fix blocking issues and verify behavior. Group findings (Must fix / Should fix / Nice to have) with `file:line`, problem, smallest fix and impact. If none remain, state validation scope and what was not checked.

For an explicitly authorized independent reviewer, use `code-reviewer.md` as a scoped template. Send the requirements, exact paths/base and available test evidence; do not copy the whole conversation. The lead owns integrated verification. Request another review only if a material change introduces a new risk, not after each task or minor correction.
