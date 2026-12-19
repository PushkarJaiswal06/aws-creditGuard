# S02 live cycle: morning run sheet (Dec 20, from 10:00 IST)

Owner present throughout. Nothing here runs without the owner's typed go-ahead for the armed part. Keep account IDs, emails and the operator subject out of screenshots and tracked files. All private inputs live in `cdk.out/s02-private` (ignored).

Starting state (checked 04:00 IST): both stacks deployed, mutations OFF, schedule DISABLED, trusted control `dryRun: true`, bootstrap `ready`, operator enrolled with TOTP and registered as trusted actor, pilot Lambda reserved concurrency absent (null).

Each detection needs a bounded burst (60 SQS messages over about 5 minutes) and then about 7 minutes for the 5-minute CloudWatch buckets to settle before the investigator runs.

| Step | Who | What | Evidence to capture |
|---|---|---|---|
| 1 | Claude | Burst, wait, run the investigator in dry-run over the burst buckets | Incident `awaiting-approval`, proposal `set-lambda-concurrency-cap` 0, `source: strands`, `review-existing-proposal`, execution at `WaitForApprovalCallback`, SNS email time |
| 2 | Owner | Open the email link, sign in with MFA, click **Approve** on the dry-run proposal | Cedar/kill-switch refusal shown with its reason; no Lambda write; reserved concurrency still null (read-back) |
| 3 | Claude | Set trusted control `dryRun: false` in the private bootstrap config, `pnpm bootstrap:s02 --dry-run`, then apply and read back | Read-back shows `dryRun: false`, still disarmed |
| 4 | Claude | Burst, wait, investigate | New non-dry-run proposal waiting for approval |
| 5 | Owner | Types the go-ahead to arm the pilot ARN for at most 30 minutes | The typed message |
| 6 | Claude | `node scripts/arm-s02.mjs --account <id> --arm --minutes 30 --confirm-arn <allowed ARN>` | Read-back of both writing workers armed with the expiry |
| 7 | Owner | **Approve** in the dashboard | Workflow executes once; `GetFunctionConcurrency` = 0; queue backlog grows; dashboard shows verified-applied |
| 8 | Owner | **Undo** in the dashboard | Reserved concurrency absent again (exact restore); queue drains |
| 9 | Claude | `node scripts/arm-s02.mjs --account <id> --disarm`; set `dryRun: true` again and apply | Read-back disarmed; control dry-run |
| 10 | Owner + Claude | Optional protected refusal: burst, investigate, owner clicks **Mark workload protected** in the guardrails drawer, then **Approve** | Refusal citing protection, no write, state unchanged. Restore with a bootstrap re-apply (the dashboard cannot loosen protection by design) |
| 11 | Claude | Guard cost for the whole run (`guard-cost-cli`), ledger rows R12 and A2 updated | Measured usage and list price |

If anything is ambiguous (timeout, unexpected state, owner drift) stop, disarm, read back the function and queue, and record it. Never retry a write blindly.

After the video: teardown both stacks, the manual `$default` stage and email subscription, the private bucket and worker ZIPs, probe logs; the AWS admin removes the two temporary deployer policies. Ask the owner first if anything should stay up for judging.
