# Workstream handoffs

| Owner | Scope and files | State | Next dependency |
| --- | --- | --- | --- |
| Antigravity, Gemini 4 Hydrogen XHigh | First implementation pass, pnpm workspace, packages/contracts, services/estimator and tests/scenarios | Local replay delivered | [Checkpoint brief](antigravity-handoff.md) |
| Codex | Design review, contract fixes, validation and documentation | Local replay verified | Read-only collector integration and account access |
| Codex, pre-event planning | Created the missing docs linked by the existing README, workspace and agent guide. Added the planning register and logs | Planning material only | Team claims implementation workstreams at kickoff |

## Entry format

**2026-12-17, 11:10 UTC · S02/S04/S05/A01, working tree from 5d1a14d.** Antigravity delivered the local CLI and scenarios. Codex corrected incomplete usage intervals, prioritization of missing prices, account and region isolation, billing cutoff fixture and JSON output. Start at services/estimator/src/replay.ts. Ran pnpm install --ignore-scripts, pnpm typecheck, pnpm test (18 passed), pnpm demo and pnpm --silent demo:json with JSON parsing. A separate Node check verified the USD 0.01 arithmetic fixture with two duplicate observations. See the [run log](evidence-log.md).

**Next Antigravity assignment.** Own services/collectors and its scenario tests. Read the contracts first. Add a read-only CloudWatch Lambda adapter behind an injectable client. Produce completed request and duration buckets for one account, region and function, with stable per-meter IDs and UTC windows. Test delayed, missing, paginated and duplicate samples through the existing detector. Make partial meter coverage explicit, keep incomplete observations out of proposals, and agree contract extensions with Codex. Use offline fixtures until a scoped live target is available. Codex reviews scope, telemetry freshness, dependency changes and the end-to-end trace. Keep deployment and mutation separate from this check.

**Design review, S02.** Codex linked the supplied product walkthrough, added the end-to-end investigation and undo sequence to the notebook, documented Evidence and ActionResult in the architecture, and added integration checks to verification. Platform owns durable wake delivery, Detection owns scoped evidence, Response owns authorized execution and undo, and Experience owns the timeline. The next dependency is a named owner and authorized workload for the first live run.

Record UTC time, owner, workstream, touched paths, requirement/scenario, commit or planning-only status, contract changes and affected consumers. List commands actually run and their outcomes. Link the evidence, identify any uncertainty and name the next owner or open decision.

## Decisions awaiting the team

- GitHub owner/repository and teammates' workstream claims.
- Demonstration account plan, supported region, permitted resources, approved test budget and teardown owner.
- Available account features and funding evidence for Free and Paid demonstrations. Identify any modeled view.
- License and package versions when initializing Git and implementation after the official opening.

The planning pass inspected the root files, current tool availability, official event rules and linked AWS references. Runtime commands and cloud runs belong in subsequent entries.

Workspace verification used Get-ChildItem, rg --files, Get-Command and a read-only Python check of local Markdown links, IDE workspace JSON, requirement IDs and scenario IDs. The first link check found that the previously inspected root documents and IDE workspace file were missing. Restored their observed contents using create-only writes. The repeated check passed with 10 Markdown files, 25 local links, 32 unique capability rows and 14 scenario/safety definitions. Git was uninitialized. No AWS run or charge was incurred by this planning pass.
