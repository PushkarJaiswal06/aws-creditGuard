# Credit Guard

Credit Guard is a self-hosted AWS cost guard for Free-plan builders, Paid-plan developers, and teams spending against promotional credits. It detects costly resources and runaway usage, explains what changed, and applies scoped, verifiable actions with the owner's approval or an explicitly accepted policy.

The Winter Hacks story follows a campus winter-fest tech lead protecting tomorrow's livestream reserve after tonight's rehearsal. The two account modes apply the same detection and response workflow to different financial consequences.

## Start here

Read the [product walkthrough](docs/walkthrough.md) for the operator experience, account modes and high-level workflow. The notebook follows the same rehearsal incident through verified undo.

Explore the incident lifecycle, decision traces and recovery experiments in the [system design notebook](docs/system-design.ipynb).

| Document | Use it to |
| --- | --- |
| [Product and goals](docs/product.md) | Align on the expanded scope, account journeys, and success criteria |
| [Architecture and contracts](docs/architecture.md) | Build compatible components across workstreams |
| [Action safety](docs/action-safety.md) | Define what investigation, approval, execution, and undo can do |
| [Verification and demo](docs/verification.md) | Track AWS assumptions, scenarios, measurable outcomes, and submission evidence |
| [Team and workspace](docs/team-workspace.md) | Assign work, open the IDE workspace, and coordinate integration |
| [Agent instructions](AGENTS.md) | Give coding agents the same working rules and handoff format |

## Build window

Status of this foundation: pre-event planning. The official build window opens Thursday, December 17, 2026 at 08:00 IST and ends at midnight IST at the end of Sunday, December 20. Initialize Git, scaffold packages, and start the implementation during that window. The folder layout and commands in the workspace plan are proposed for kickoff. [Winter Hacks schedule](https://www.wemakedevs.org/aws/winter#schedule) · [Official rules](https://www.wemakedevs.org/aws/winter/rules)

This foundation builds on the supplied Project Bible through §6.10 and the AWS CreditGuard proposal. The Bible refers to §§7–22, which were outside the supplied attachment. The architecture, action contracts, verification matrix, and team plan here are new planning decisions for the team to review.
