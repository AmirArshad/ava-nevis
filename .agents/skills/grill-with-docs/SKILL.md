---
name: grill-with-docs
description: Use only when explicitly requested. A relentless interview to sharpen a plan or design, which also creates docs (ADRs and glossary) as we go.
disable-model-invocation: true
---

Conduct a focused, iterative design interview to sharpen the user's plan or design while capturing agreed architecture decisions (ADRs) and domain glossary terms in docs.

- Inspect existing docs, contracts, and code first so terminology and constraints stay consistent with the repo.
- Ask 1 to 3 targeted questions at a time to resolve assumptions, domain boundaries, trade-offs, and edge cases.
- As decisions stabilize, record agreed ADRs and canonical domain terms in the requested docs location (or propose a location if none was specified) rather than waiting until the end.
- Keep docs concise and grounded in the codebase; confirm before creating or modifying unrelated documentation.
