# Demo video script and recording run sheet (target 2:50, hard limit under 3:00)

Record at 1080p. Mask before export: the AWS account ID (console header and ARNs), the operator email, the Cognito subject, EC2 instance IDs, the SNS unsubscribe link and local `D:\` paths. Every on-screen claim must match the [claims ledger](claims-ledger.md). Say "fixture" or "modeled" where the ledger does.

## Video script

| Time | Screen | Narration (short) |
|---|---|---|
| 0:00–0:12 | Title card | A campus tech lead's clip processor keeps running after rehearsal and eats the credits saved for tomorrow's livestream. Credit Guard watches the account, explains the cost, and acts only with your approval, with Undo. |
| 0:12–0:27 | Terminal: `setup-guard.mjs` plan output (monitored Lambda + EC2 list, coverage line, "Account plan: Free") | One command installs it into your own AWS account. It discovers your Lambda functions and EC2 instances, reads whether you are on the Free or Paid plan, and starts in Ask mode with dry-run on and every write disarmed. |
| 0:27–0:42 | Console overview: Free-plan credits and expiry (live), incident list | The console reads live AWS: Free-plan credits come straight from the Free Tier API on every sweep. A five-minute schedule investigates automatically. Nobody clicks "scan". |
| 0:42–1:05 | Email arriving (time visible), then the Lambda incident: evidence pills, Strands explanation, proposal card (concurrency 0, avoidable cost, queue warning) | Here a real SQS burst hit the clip processor. About four minutes later, with no manual step, the sweep found the spike against its learned baseline. A Strands agent on Bedrock explained it from cited evidence and proposed pausing the function. The email links to it. |
| 1:05–1:18 | Click **Approve** on the dry-run proposal → refusal message; mention protected tag | Safety first. In dry-run the executor refuses after Cedar policy evaluation, and nothing changes. Tag anything `credit-guard:protected` and the Guard will never write to it: checked live before every write, and denied in IAM too. |
| 1:18–1:55 | Armed run: Approve with MFA → "executed-verified" → AWS Lambda console shows reserved concurrency 0 → after follow-up, **Request Undo** → console shows unset | For a real action I arm exactly one function for 30 minutes. One MFA-approved, digest-bound action: concurrency set to zero and read back from AWS. Step Functions waits for settled metrics, then Undo restores the exact previous value. |
| 1:55–2:22 | EC2: idle t3.micro incident (CPU, age, live price, residual EBS note) → Approve → EC2 console "stopped" → Undo → "running" | It also finds forgotten EC2 instances. This one sat idle for 30 minutes at USD 0.0104 an hour. Approve stops it, with the EBS storage charge that remains stated up front, and Undo starts it again, each step verified by read-back. |
| 2:22–2:38 | Audit log tab, Guard running cost tab | Every decision lands in a hash-chained audit log. The Guard measures its own cost: well under a cent for today's runs. Our whole pilot has billed about half a cent of credits. |
| 2:38–2:50 | Architecture slide (EventBridge, CloudWatch, Strands + Bedrock, Step Functions, DynamoDB, Cedar, Cognito MFA, SNS) | Self-hosted in your account, least-privilege roles, disarmed by default, and every write needs your approval. Built for AWS Winter Hacks 2026. |

Keep claims honest: detection takes about 4–10 minutes (settled five-minute buckets). Coverage is `us-east-1`, up to 20 Lambda functions and 20 EC2 instances per sweep. EC2 uses a deterministic explanation (no LLM step). Lambda uses Strands + Step Functions.

## Recording run sheet (Dec 20, IST)

Owner: you click and record; Claude runs every terminal step and reads back AWS state. Nothing is deployed between 19:00 and 20:30 IST.

| IST | Who | Step |
|---|---|---|
| 18:45 | Claude | Launch a fresh `t3.micro` tagged `credit-guard:opt-in=true`, `credit-guard:demo=true`, Name `credit-guard-demo-2`. Its idle proposal lands at about 19:15–19:20 and stays valid for 1 hour |
| 19:20 | You | Start the screen recorder. Open the console at http://localhost:4174 and sign in with MFA. Open AWS console tabs: Lambda `credit-guard-s02-pilot-rehearsal` (Configuration → Concurrency), EC2 Instances, Step Functions, and the mail inbox |
| 19:25 | Claude | `node scripts/send-demo-burst.mjs` (burst 1, dry-run proposal). Note the start time |
| 19:27 | Claude | Arm **EC2 only** for 30 minutes (`arm-s02.mjs --ec2 --confirm-ec2 opted-in-only`) |
| 19:28 | You | EC2 beat: open the EC2 incident → **Approve** (MFA) → wait for "stopped" (about 30 s), show it in the EC2 console → **Request Undo** → "running" (about 10 s). Claude disarms EC2 right after |
| ~19:30–19:35 | You | Email arrives for burst 1. Show the inbox, then the Lambda incident (evidence, Strands explanation, proposal) |
| ~19:36 | You | Click **Approve** on that dry-run proposal → refusal message on screen (dry-run proof) |
| ~19:40 | Claude | Set the trusted control to `dryRun:false` (bootstrap) |
| ~20:00 | Claude | Burst 2. Proposal 1 expires about 30 min after it opened, so the next sweep can open proposal 2 (about 20:05–20:12) |
| ~20:05 | Claude | Arm **only** the demo Lambda ARN for 30 minutes |
| ~20:08 | You | Approve proposal 2 (MFA) → "executed-verified". Show Lambda console: reserved concurrency **0** |
| ~20:14 | You | After the 5-minute settle, **Request Undo** → "undo verified". Show Lambda console: concurrency unset |
| ~20:16 | Claude | Disarm everything, set `dryRun:true` again, read back both. Record R26 in the evidence log |
| 20:20–20:40 | You | Record the audit log and Guard cost tabs, plus the terminal install clip (replay the plan command; it is read-only) |

If a step slips, keep recording: everything is idempotent and the gate shows at most one open proposal per resource.

## Fallback if a live step fails during recording

- Use today's recorded evidence and screenshots: Lambda pause/undo (R24, claims R12) and EC2 stop/undo (R23, claims E2–E4). On screen, label them "recorded live earlier today, Dec 20".
- Dry-run refusal fallback: approve the EC2 proposal while EC2 is disarmed. It records the approval and refuses to write ("Dry-run: mutations are disarmed"). The instance stays running.
- Last resort for the action beat: `pnpm demo:response`, labelled "local fixture run".
