---
name: security-best-practices
description: Use only when explicitly requested for security best practices guidance, a security review/report, or secure-by-default coding help in supported languages (python, javascript/typescript, go). Do not trigger for general code review, debugging, or non-security tasks.
disable-model-invocation: true
---

# Security Best Practices

## Overview

This skill provides a description of how to identify the language and frameworks used by the current context, and then to load information from this skill's references directory about the security best practices for this language and or frameworks.

This information can be used to write secure-by-default code, or (when requested) produce a prioritized vulnerability report and apply authorized fixes.

## Workflow

Identify the languages and primary frameworks in scope (including both frontend and backend when both are in scope).

Check this skill's `references/` directory for matching guidance (`<language>-<framework>-<stack>-security.md` and `<language>-general-<stack>-security.md`) and read the relevant files. For web apps where the frontend framework is unspecified, also check `javascript-general-web-frontend-security.md`.

If no matching reference file exists, rely on established security best practices for the stack; if generating a report, note that no bundled stack-specific reference file was available.

Choose the mode that matches the user's request:

1. **Secure-by-default implementation:** apply the relevant guidance directly while writing new or modified code.
2. **Security report:** produce a prioritized report grouped by severity and urgency. If the user only asked for a report, stop after delivering it and offer to work on fixes; if the user already authorized fixes, proceed directly.

## Workflow Decision Tree

- If the language/framework is unclear, inspect the repo to determine it and list your evidence.
- If matching guidance exists in `references/`, load only the relevant files and follow their instructions.
- If no matching guidance exists, consider if you know any well known security best practices for the chosen language and or frameworks, but if asked to generate a report, let the user know that concrete guidance is not available (you can still generate the report or detect for sure critical vulnerabilities)

# Overrides

While these references contain the security best practices for languages and frameworks, customers may have cases where they need to bypass or override these practices. Pay attention to specific rules and instructions in the project's documentation and prompt files which may require you to override certain best practices. When overriding a best practice, you MAY report it to the user, but do not fight with them. If a security best practice needs to be bypassed / ignored for some project specific reason, you can also suggest to add documentation about this to the project so it is clear why the best practice is not being followed and to follow that bypass in the future.

# Report Format

When producing a standalone report, write it to `security_best_practices_report.md` (or the path the user requested), or report inline if the user did not ask for a file.

- Include a short executive summary at the top.
- Group findings by severity, focusing on the highest-impact issues, with numeric IDs for easy reference.
- Include a one-sentence impact statement for critical findings and exact `file:line` references for cited code.
- After writing a report file, summarize the findings and report the output path.

# Fixes

If the user requested only a report, wait for confirmation before editing code. If fixes are already authorized, proceed directly.

When applying fixes:
- Check for functional regressions and second-order impacts before editing, since insecure patterns are sometimes relied on elsewhere; verify with the project's test suite.
- Add brief comments only where the security rationale is non-obvious.
- Follow the repository's commit and authorization rules; keep unrelated security fixes cleanly separated.

# General Security Advice

Below is a few bits of secure coding advice that applies to almost any language or framework.

### Avoid Using Incrementing IDs for Public IDs of Resources

When assigning an ID for some resource, which will then be used by exposed to the internet, avoid using small auto-incrementing IDs. Use longer, random UUID4 or random hex string instead. This will prevent users from learning the quantity of a resource and being able to guess resource IDs.

### A note on TLS

While TLS is important for production deployments, local development often runs without TLS or behind an out-of-scope TLS proxy. Avoid reporting missing TLS as a vulnerability in local-dev contexts. Only enable `Secure` cookies when the application actually serves over TLS (provide an env/config toggle if needed so local dev/testing does not break). Avoid recommending HSTS unless the deployment owner understands its long-term lockout risks.
