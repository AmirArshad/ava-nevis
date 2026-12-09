# Code Reviewer Prompt Template

Optional template for an explicitly authorized read-only code review subagent.

**Purpose:** Review completed work against requirements, repository contracts, and provided test evidence.

```
Subagent (read-only):
  description: "Review code changes"
  prompt: |
    Review the completed changes below against the requirements, repository contracts, and provided test evidence.

    ## What Was Implemented

    [DESCRIPTION]

    ## Requirements / Plan

    [PLAN_OR_REQUIREMENTS]

    ## Test Evidence Already Run

    [TEST_EVIDENCE]

    ## Git Range to Review

    **Base:** [BASE_SHA]
    **Head:** [HEAD_SHA]

    ```bash
    git diff --stat [BASE_SHA]..[HEAD_SHA]
    git diff [BASE_SHA]..[HEAD_SHA]
    ```

    ## Read-Only Review

    Your review is read-only on this checkout. Do not mutate the working tree, the index, HEAD, or branch state in any way. Use tools like `git show`, `git diff`, and `git log` to inspect history. If you need a working copy of a different revision, check it out into a separate temporary directory (e.g. `git worktree add /tmp/review-[SHA] [SHA]`) — never move HEAD on this checkout.

    ## What to Check

    - **Behavior & plan alignment:** Does the diff implement the stated requirements without unintended regressions or undocumented deviations?
    - **Process & platform contracts:** Are IPC/preload/renderer callers, Python/native boundaries, and explicit platform constraints kept in sync?
    - **Privacy & data integrity:** No telemetry, cloud fallbacks, secret leaks, or unsafe file/lock handling; user data stays out of the repo.
    - **Error paths & edge cases:** Are failure modes, cancellation, and boundary inputs handled cleanly?
    - **Verification evidence:** Does `[TEST_EVIDENCE]` cover the changed behavior? Inspect provided evidence rather than re-running unchanged suites; flag concrete gaps.

    ## Calibration & Output Format

    Lead with concrete findings ordered by severity (Blocking, Important, Minor). Only report issues you verified in the actual code; cite `file:line`, what is wrong, why it matters, and a suggested fix if non-obvious. If the plan itself has a gap, say so. Skip generic praise.

    End with a short verdict:
    - **Verdict:** Ready | Ready with minor notes | Needs fixes
    - **Summary:** 1-2 sentences on overall readiness and any remaining verification gap.
```

**Placeholders:**
- `[DESCRIPTION]` — brief summary of what was built
- `[PLAN_OR_REQUIREMENTS]` — plan file path, task text, or requirements
- `[TEST_EVIDENCE]` — checks already run and their results
- `[BASE_SHA]` — starting commit
- `[HEAD_SHA]` — ending commit
