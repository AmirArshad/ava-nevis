---
name: gh-address-comments
description: Help address review/issue comments on the open GitHub PR for the current branch using gh CLI; verify gh auth first and prompt the user to authenticate if not logged in.
metadata:
  short-description: Address comments in a GitHub PR review
---

# PR Comment Handler

Find the open PR for the current branch and evaluate its unresolved comments using gh CLI. Verify `gh auth status`; request authentication only if access is missing. Use the environment's normal permissions rather than assuming escalation is needed.

1. Inspect comments with `scripts/fetch_comments.py`. Read the relevant diff and source; distinguish actionable defects from suggestions, already-resolved feedback and conflicting requirements.
2. Honor the requested scope. If asked to address comments, fix actionable items directly. If asked only to review or summarize, report findings without edits. Ask for clarification only when ambiguity or a consequential disagreement blocks the fix; continue independent items.
3. Verify affected behavior under the root guide and report addressed items, reasons for any deferred feedback, and validation evidence. Reuse unchanged passing checks.

Commit/push only within existing authorization and privacy requirements. Posting replies or resolving remote threads requires authorization for those actions; permission to edit code alone does not grant it. Diagnose auth/rate failures before retrying or asking the user to act.
