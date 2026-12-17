# Team and workspace

Open [Credit-Guard.code-workspace](../Credit-Guard.code-workspace) in VS Code or Cursor. It opens the existing directory as one workspace and hides generated CDK output and dependencies in Explorer. Use the root [agent guide](../AGENTS.md) for shared instructions. This planning pack lives under docs. The product folders below are proposed kickoff locations.

## Workstreams

| Role to claim | Owns | First producer → consumer handoff |
| --- | --- | --- |
| Platform and integration | infra/, packages/contracts/, tooling/, deployment, replay and audit storage | Publish v1 observation and incident interfaces and a seeded fixture for Detection and Experience |
| Detection and funding | services/collectors/, services/estimator/, services/investigator/, prices/ | Deliver matching real and replay incidents with explicit units, evidence refs, coverage and price version |
| Response and policy | services/response/, policies/, tests/safety/ | Publish proposal, approval and audit contracts with Platform. Supply a dry-run executor and denied example for Experience |
| Experience and proof | apps/dashboard/, tests/scenarios/, docs/planning/ evidence and submission | Render the same incident in Free and Paid mode. Give other owners a reproducible set of UI inputs and expected outcomes |

These are responsibilities, not assignments to named people. Claim a workstream and list the files in the [handoff log](planning/handoff.md) before editing. Pair across a boundary to update the schema, producer, consumers and fixture in one change. One person may hold several roles. Coordinate file ownership with teammates even during independent work. Resolve overlapping edits against the current file before applying patches.

## Kickoff and delivery

| Integration point | Exit check | Independent work alongside it |
| --- | --- | --- |
| Dec 17, from 08:00 IST | Open Git history during the event, select toolchain, establish contract versions and deploy a read-only observation path. First live creation event and seeded usage event reach a common incident view | Forecast fixtures, dashboard components, policy decisions, cost log and scenario design |
| Dec 18 | Demonstrate both funding modes, EC2 forgotten and Lambda usage paths, authenticated approval, protected denial, verification and undo on an authorized test target | Pricing coverage, residual cost, notifications, accessibility, Bedrock grounding and calibration |
| Dec 19 | Run integrated scenarios, present explicit confidence and uncertainty, compare deterministic and optional model output, demonstrate bounded policy including revocation | Extend service catalog, grant projection, audit verification, self-cost and regional coverage |
| Dec 20 | Re-run from a clean checkout, confirm evidence and cost ledger, finish supported advanced paths, record and submit before end-of-day midnight IST | Cross-check every public claim, credit reused components, list AI tools and verify signed-out links |

Advance an independent workstream while another waits for account access or a contract. Mark blocked items individually. A functioning integration is a release checkpoint. Keep the full [register](planning/capabilities.md) in view at every handoff.

## Tooling and GitHub

Kickoff defaults for team review are Node 22, TypeScript strict mode, a pnpm workspace, project-local CDK CLI, a React dashboard and a single shared schema library. Agree versions in the first implementation change and record the actual install, test, synth and deploy commands here once they exist. Git, Node, npm, pnpm, VS Code and Cursor were discoverable in the planning shell. AWS CLI, CDK CLI and GitHub CLI were absent from that shell's command lookup. Local CDK and Git with the team's existing authentication are viable paths. Fresh checkout, tool authentication and AWS access still need testing.

Confirm the GitHub destination with the team before the first push. Preserve the true dates of planning material and implementation commits. Add project-specific ignores at initialization before staging files. Keep AWS configuration, credentials, infrastructure outputs, raw telemetry and local attachments outside published history. One short PR per requirement group, with owners, scenario results and remaining dependencies. Team chooses the license at kickoff, with Apache-2.0 proposed by the Bible.

## Agent handoff

Read the product, architecture and team pages first. Read action safety before touching mutable infrastructure. Find the relevant requirement and scenario. Claim files, inspect local changes, record contract dependencies, make the smallest complete integration, and verify through normal application entry points. Record actual commands, result, cost or simulation label, branch/commit and the next owner. Use the [handoff log](planning/handoff.md) and [evidence log](planning/evidence-log.md).
