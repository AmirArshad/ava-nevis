---
name: to-spec
description: Use only when explicitly requested. Turn the current conversation into a spec and publish it to the project issue tracker — no interview, just synthesis of what you have already discussed.
disable-model-invocation: true
---

This skill takes the current conversation context and codebase understanding and produces a spec (PRD). Synthesize what you already know rather than starting a new interview.

## Process

1. Explore the repo to understand the current state of the codebase, if you haven't already. Use the project's domain vocabulary throughout the spec, and respect any contracts or ADRs in the area you're touching.

2. Sketch out the seams at which you're going to test the feature. Prefer existing seams over new ones and use the highest practical seam (fewer seams across the codebase is better). Check with the user only if seam choices are genuinely ambiguous or materially change scope.

3. Write the spec using the template below. Publish to an issue tracker only when explicitly authorized by the user and using the project's actual labels (do not assume tracker labels or publish automatically).

<spec-template>

## Problem Statement

The problem that the user is facing, from the user's perspective.

## Solution

The solution to the problem, from the user's perspective.

## User Stories

A numbered list of user stories proportionate to the feature scope. Each user story should use the format:

1. As an <actor>, I want a <feature>, so that <benefit>

<user-story-example>
1. As a mobile bank customer, I want to see balance on my accounts, so that I can make better informed decisions about my spending
</user-story-example>

Cover the core workflows and material edge cases without padding.

## Implementation Decisions

A list of implementation decisions that were made. This can include:

- The modules that will be built/modified
- The interfaces of those modules that will be modified
- Technical clarifications from the developer
- Architectural decisions
- Schema changes
- API contracts
- Specific interactions

Avoid specific file paths or code snippets unless needed for clarity, since they can go stale quickly.

Exception: if a prototype produced a snippet that encodes a decision more precisely than prose can (state machine, reducer, schema, type shape), inline it within the relevant decision and note briefly that it came from a prototype. Trim to the decision-rich parts — not a working demo, just the important bits.

## Testing Decisions

A list of testing decisions that were made. Include:

- A description of what makes a good test (only test external behavior, not implementation details)
- Which modules will be tested
- Prior art for the tests (i.e. similar types of tests in the codebase)

## Out of Scope

A description of the things that are out of scope for this spec.

## Further Notes

Any further notes about the feature.

</spec-template>
