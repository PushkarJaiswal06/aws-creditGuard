# Demo video script and recording run sheet (target 2:50, hard limit under 3:00)

Record at 1080p. Mask before export: the AWS account ID (console header and ARNs), the operator email, the Cognito subject, EC2 instance IDs, the SNS unsubscribe link and local `D:\` paths. Every on-screen claim must match the [claims ledger](claims-ledger.md). Say "fixture" or "modeled" where the ledger does.

## Video script

| Time | Screen | Narration (short) |
|---|---|---|
| 0:00–0:12 | Title card | A campus tech lead's clip processor keeps running after rehearsal and eats the credits saved for tomorrow's livestream. Credit Guard watches the account, explains the cost, and acts only with your approval, with Undo. |
| 0:12–0:27 | Terminal: npm CLI setup preview (monitored Lambda + EC2 list, coverage line, "Account plan: Free") | One command installs it into your own AWS account. It discovers your Lambda functions and EC2 instances, reads whether you are on the Free or Paid plan, and starts in Ask mode with dry-run on and every write disarmed. |
| 0:27–0:42 | Console overview: Free-plan credits and expiry (live), incident list | The console reads live AWS: Free-plan credits come straight from the Free Tier API on every sweep. A five-minute schedule investigates automatically. Nobody clicks "scan". |
| 0:42–1:05 | Email arriving (time visible), then the Lambda incident: evidence pills, Strands explanation, proposal card (concurrency 0, avoidable cost, queue warning) | Here a real SQS burst hit the clip processor. About four minutes later, with no manual step, the sweep found the spike against its learned baseline. A Strands agent on Bedrock explained it from cited evidence and proposed pausing the function. The email links to it. |
| 1:05–1:18 | Click **Approve** on the dry-run proposal → refusal message; mention protected tag | Safety first. In dry-run the executor refuses after Cedar policy evaluation, and nothing changes. Tag anything `credit-guard:protected` and the Guard will never write to it: checked live before every write, and denied in IAM too. |
| 1:18–1:55 | Armed run: Approve with MFA → "executed-verified" → AWS Lambda console shows reserved concurrency 0 → after follow-up, **Request Undo** → console shows unset | For a real action I arm exactly one function for 30 minutes. One MFA-approved, digest-bound action: concurrency set to zero and read back from AWS. Step Functions waits for settled metrics, then Undo restores the exact previous value. |
| 1:55–2:22 | EC2: idle t3.micro incident (CPU, age, live price, residual EBS note) → Approve → EC2 console "stopped" → Undo → "running" | It also finds forgotten EC2 instances. This one sat idle for 30 minutes at USD 0.0104 an hour. Approve stops it, with the EBS storage charge that remains stated up front, and Undo starts it again, each step verified by read-back. |
| 2:22–2:34 | AI spend panel (Bedrock): red "Spike" row for Nova Micro, × baseline, then the "Bedrock token spend spike" email | AI agents can burn credits too. Every sweep reads Bedrock token counts per model, prices them from a versioned table, and compares the last 15 minutes with the day before. This is alert-only: it emails you once an hour and never touches Bedrock. |
| 2:34–2:42 | Audit log tab, Guard running cost tab | Review the action and Undo in the audit trail. The Guard estimates its own operating cost from available usage metrics. |
| 2:42–2:52 | Architecture slide (EventBridge, CloudWatch, Strands + Bedrock, Step Functions, DynamoDB, Cedar, Cognito MFA, SNS) | Self-hosted in your account, least-privilege roles, disarmed by default, and every write needs your approval. Built for AWS Winter Hacks 2026. |

Keep claims honest: detection takes about 4–10 minutes (settled five-minute buckets). Coverage is `us-east-1`, up to 20 Lambda functions and 20 EC2 instances per sweep. EC2 uses a deterministic explanation (no LLM step). Lambda uses Strands + Step Functions. Bedrock token spend is alert-only, priced at on-demand list price (MODELED, before credits), and needs a settled 15-minute window (about 5–15 minutes after the calls).

Our pilot Lambda has two protected windows recorded on its intent until 16:57 UTC (22:27 IST), so a Lambda Pause on our account is refused until then. That refusal is a valid "protected" beat; record the armed Lambda Pause after 22:27 IST, on the teammate's account, or use the R24 fallback.

## Hosted recording run sheet (Dec 20, IST)

Use the [hosted checks](hosted-parity.md) before recording. Keep identities and authentication codes out of frame. Verify the actual time of each event before narrating.

| Target time | Action and evidence |
| --- | --- |
| 20:15 | Sign in with MFA. Check that a conservative guardrail and a benign setting persist after reload, then restore the setting. Decline a separate dry-run proposal if available. |
| 20:20 | Check for an existing dedicated demo instance before scheduling any new launch. Avoid duplicate timers. Allow at least 30 minutes of idle telemetry plus one sweep. |
| 20:55 | If authorized, send one bounded burst to the dedicated rehearsal queue. Check email and match the incident ID. Freeze deployments at 21:00. |
| 21:15 | Capture the dry-run refusal. Only after operator authorization, disable dry-run for the action window. Arm EC2 alone for at most 30 minutes. Capture approved Stop, read-back, Undo and running state. Disarm. |
| After the proposal gate clears | Wait at least 30 minutes from the previous proposal. Send a second authorized burst. Arm only the exact opted-in rehearsal Lambda for 30 minutes. Capture MFA approval, concurrency zero, verification, Undo and the original setting. |
| Immediately after or on any failure | Disarm both paths, restore dry-run and verify. If Undo is refused, preserve the evidence and inspect actual AWS state before manual recovery. Check the audit trail, telemetry window and costs. |
| Any time after 20:05 | Bedrock beat: `node scripts/send-bedrock-burst.mjs --profile <admin> --calls 80` (about $0.005). Open the console with `?panel=bedrock` after the alert email arrives (5–15 min). First live run: R30 in the evidence log. |
| Close | Show the npm path: `npx --yes @pushkar06/credit-guard@next iam --apply --with-demo-workload --profile team`, then `setup --profile credit-guard-guard --scoped-iam --with-demo-workload`, then `demo burst`, `demo live --minutes 30` and `demo safe` ([teammate checklist](teammate-install-checklist.md)). Record actual timing. Never claim a second account was tested without its report. |

## Fallback if a live step fails during recording

- Use today's recorded evidence and screenshots: Lambda pause/undo (R24, claims R12) and EC2 stop/undo (R23, claims E2–E4). On screen, label them "recorded live earlier today, Dec 20".
- Dry-run refusal fallback: approve the EC2 proposal while EC2 is disarmed. It records the approval and refuses to write ("Dry-run: mutations are disarmed"). The instance stays running.
- Last resort for the action beat: `pnpm demo:response`, labelled "local fixture run".
