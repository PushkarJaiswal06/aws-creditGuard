# Demo video script (target 2:45, hard limit under 3:00)

Record at 1080p. Before recording: hide the AWS account ID (console header), the operator email, the Cognito subject, the SNS unsubscribe link and local `D:\` paths. Every on-screen claim must match the [claims ledger](claims-ledger.md); say "modeled" or "fixture" where the ledger does.

| Time | Screen | Narration (short) |
|---|---|---|
| 0:00–0:15 | Title, then the winter-fest story slide | A campus tech lead's overnight clip processor keeps running after rehearsal and eats the credits reserved for tomorrow's livestream. Credit Guard catches that, asks before acting, and can undo. |
| 0:15–0:35 | Dashboard overview: Free-plan credits, runway, live incident list | Live AWS account on the Free plan. Credits, plan expiry and runway are tracked separately from Paid budgets and promo credits. |
| 0:35–1:05 | The live incident: spike evidence pills, Strands explanation, proposal card with backlog warning; the SNS email arriving | A real Lambda burst: 360 requests an hour against an expected zero. A Strands agent on Bedrock, with read-only tools, cites the evidence and recommends reviewing the proposal: pause by setting reserved concurrency to 0. It warns the SQS backlog will build. The email arrived within a minute. |
| 1:05–1:25 | Approve on the dry-run proposal, refusal with reason; guardrails drawer "Mark workload protected" (if recorded) | Safety first: dry-run and protected workloads are refused by Cedar before any write, and the state is unchanged. The dashboard can only make the Guard more cautious. |
| 1:25–2:05 | Armed run: Approve, read-back concurrency 0, queue growing; Undo, read-back restored, queue draining | Armed for one Lambda ARN for 30 minutes. One approved, digest-bound action, read back and verified, then an exact undo to the prior state. |
| 2:05–2:25 | Audit log tab, Guard Running Cost tab | Every step is hash-chained. The Guard measures its own cost: under half a cent for tonight's run, about a dollar a month projected. |
| 2:25–2:45 | Architecture slide (EventBridge/CloudWatch, Step Functions, DynamoDB, Cedar, Bedrock, Cognito, SNS) and the one-command deploy | Self-hosted in your account, deployed in about two minutes, disarmed by default. Built for AWS Winter Hacks 2026. |

Fallback if the armed run is not recorded: replace 1:25–2:05 with `pnpm demo:response` (label it "local fixture run") and say the live pause is pending.
