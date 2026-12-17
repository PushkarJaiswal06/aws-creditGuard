# Workstream handoffs

| Owner | Scope and files | State | Next dependency |
| --- | --- | --- | --- |
| Codex, pre-event planning | Created the missing docs linked by the existing README, workspace and agent guide. Added the planning register and logs | Planning material only | Team claims implementation workstreams at kickoff |

## Entry format

**Design review, S02.** Codex linked the supplied product walkthrough, added the end-to-end investigation and undo sequence to the notebook, documented Evidence and ActionResult in the architecture, and added integration checks to verification. Platform owns durable wake delivery, Detection owns scoped evidence, Response owns authorized execution and undo, and Experience owns the timeline. The next dependency is a named owner and authorized workload for the first live run.

Record UTC time, owner, workstream, touched paths, requirement/scenario, commit or planning-only status, contract changes and affected consumers. List commands actually run and their outcomes. Link the evidence, identify any uncertainty and name the next owner or open decision.

## Decisions awaiting the team

- GitHub owner/repository and teammates' workstream claims.
- Demonstration account plan, supported region, permitted resources, approved test budget and teardown owner.
- Available account features and funding evidence for Free and Paid demonstrations. Identify any modeled view.
- License and package versions when initializing Git and implementation after the official opening.

The planning pass inspected the root files, current tool availability, official event rules and linked AWS references. Runtime commands and cloud runs belong in subsequent entries.

Workspace verification used Get-ChildItem, rg --files, Get-Command and a read-only Python check of local Markdown links, IDE workspace JSON, requirement IDs and scenario IDs. The first link check found that the previously inspected root documents and IDE workspace file were missing. Restored their observed contents using create-only writes. The repeated check passed with 10 Markdown files, 25 local links, 32 unique capability rows and 14 scenario/safety definitions. Git was uninitialized. No AWS run or charge was incurred by this planning pass.
