# Release runbook prompt templates

Adapt these templates to the requested workflow. Replace fields with concrete repository facts before emitting a prompt. Include review, worktree or publication steps only when warranted and authorized. Do not emit shell setup that assumes a default branch, clean working tree or approval to pull, switch, push or merge.

## Build task

```text
Implement <task and plan section> on <authorized branch/workspace>.
Goal and completion criteria: <observable behavior and constraints>.
Dependencies: <required earlier tasks or evidence>.
Start with <relevant plan/contract sections, files and symbols>; follow related source and tests as needed to understand behavior.
Preserve <task-specific invariants and unrelated work>.
Run <focused validation>. Apply the root guide's required integrated gate for this surface; <lead> owns shared gates/installers. Reuse unchanged passing evidence.
Report changed files, validation results and remaining blockers. Deliver <authorized commit/push or local diff>, following repo privacy checks where applicable.
```

Use current branch/base facts. When independent worktrees are requested, specify their dependencies and integration owner. Share dependency trees only where tools do not mutate them; dependency/lockfile work needs isolated installs. Do not embed absolute device paths in saved runbooks.

## Targeted review (conditional)

```text
Review <actual implementation base and head or working diff> against <requirements>.
Focus on <concrete risks, interfaces and failure paths>.
Start with the diff, then inspect relevant surrounding source, contracts and dependency/lockfile changes. Run targeted checks when needed to resolve uncertainty; reuse available evidence.
Report actionable findings with location, impact and suggested correction. If none remain, state the review scope and validation limits. Do not treat an approval label as proof of correctness.
```

Use an independent reviewer only when requested or authorized and useful for the risk. Cross-provider review is an option, not a subscription-balancing requirement. Mechanical fixes can stay inline; changes that introduce a new risk may justify further review. Do not exclude lockfiles wholesale: use focused package/version/integrity queries for large dependency diffs.

## Integration checkpoint

```text
Integrate <completed tasks> into <authorized target> if integration is authorized.
Inspect the combined diff and interface contracts. Run <required integrated commands> for the current inputs unless matching passing evidence exists. Capture verbose output in ignored logs and preserve exit status.
Update <status/qualification paths> with actual results, skips and remaining manual/native gates. Do not mark a task complete solely because its code landed.
Deliver <authorized action or reviewable diff>; apply publication/privacy checks. Report unresolved failures with their evidence and next useful action.
```

## Release qualification (when requested)

```text
Qualify <release and exact inputs> using <applicable release plan/contracts>.
Run missing required regression, setup, security and legal checks for these inputs; reuse valid existing results.
Build and verify <target packages> on matching hosts. Record evidence and limitations in <qualification/status paths>.
Perform only the authorized delivery steps. Keep unresolved signing, hardware, store and release-cut decisions explicit; an automated pass cannot substitute for those gates.
```

Select available models and effort per task; adapt to real time/quota constraints. Do not hard-code effort caps or reduce reasoning automatically when fixes involve new design or risk.
