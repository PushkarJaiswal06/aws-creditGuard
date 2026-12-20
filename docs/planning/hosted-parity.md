# Hosted operator console review · December 20

The hosted Lambda serves the dashboard and reads scoped data. Cognito authenticates the operator. The authenticated approval endpoint routes settings and guardrail changes to the operator worker. Hosting the page grants no permission to arm a worker.

| Capability | Hosted evidence | Remaining check |
| --- | --- | --- |
| Sign-in, incidents, evidence and audit | Owner confirmed MFA sign-in. Independent live checks returned 200 for the shell, 401 for unsigned incidents and 403 for a foreign origin. | Confirm sign-in again before recording. |
| Lambda Approve, Decline and Undo | Same approval API as local. Unsigned POST returned 401. Earlier live Lambda read-back is in R24. | Capture a fresh hosted decision. A removed opt-in tag must block automatic restoration. |
| EC2 Stop and Start | Same authenticated decisions, deterministic eligibility rules and read-back. Earlier live proof in R23. | Verify dry-run, brake, expiry and eligible state on the selected case. |
| Guardrails and settings | Hosted save succeeded and the drawer showed a $5 budget. DynamoDB confirmed two protected windows. The summary omitted both. | Verify settings after a fresh sign-in and fix the window read path. |
| Guard cost and notifications | Owner screenshot confirmed the 24-hour cost breakdown in R28. | Check the email links to the hosted incident. |
| CLI, arming and teardown | Administrative operations remain outside the dashboard. | Keep Ask mode, dry-run and workers disarmed outside an approved demonstration. |

Use the [recording run sheet](demo-script.md). A 200 on the page alone does not demonstrate authenticated operations. Do not publish tokens, account IDs or raw operator screenshots.

## R28 hosted review

### Evidence from December 20

The hosted Guard Running Cost tab showed **$0.0202 for 24 hours** and a **$0.62/month linear projection** at the observed pilot load, about 12.4% of the displayed $5 monthly target. This is a list-price estimate before Free Tier and credits. The monthly target and the $5 total pilot authorization are separate. The screenshot does not establish actual charges or remaining pilot funds.

| Source | Observed usage |
| --- | --- |
| Measured Lambda | 1,375 worker requests and 210.662115 GB-seconds |
| Counted Step Functions | 35 Standard transitions |
| Measured DynamoDB | 16,169 read and 2,786 write request units |
| Measured SNS | 9 publishes and 11 email notifications |
| Measured Bedrock Nova Micro | 122,249 input and 17,838 output tokens |
| Measured API Gateway | 23 HTTP API requests |
| Modeled CloudWatch | 480 GetMetricData metrics requested |

Suggested narration — “Credit Guard tracks its own operating cost. At this pilot’s usage, we estimate about 62 cents a month before credits.”

### Claude implementation queue

1. **Critical — show actual protection.** A consistent DynamoDB read confirmed two rehearsal Lambda windows on December 20, 12:57:51–16:57:51 UTC and 12:57:53–16:57:53 UTC, rounded to seconds. The drawer said “No protected windows configured.” In `services/dashboard/src/durable-state-provider.ts`, check the permanent-protection filter and the default onboarding summary. Derive both the shield and drawer from the selected target's trusted intent, including temporary windows on opted-in workloads. Test active, scheduled, expired, overlapping and missing data after refresh. Show the timezone and latest effective expiry. Never infer a successful refusal from storage alone.
2. **High — prevent repeat submissions.** In `services/dashboard/web/src/components/GuardrailsDrawer.tsx`, separate account settings from immediate workload actions. Label the two-hour input as a draft duration. Show saved windows independently. Disable repeat clicks while saving and test backend retries and concurrent submissions in `services/response/src/intent-guardrails.ts`. Preserve legitimate extensions and existing records. Any revocation design requires separate review, MFA, explicit confirmation and audit. Do not weaken the deny.
3. **High — reconcile EC2 status.** The inventory showed awaiting approval alongside declined and restored cases. Check case IDs, timestamps and expiry before calling this stale. Test a genuinely new pending case alongside older terminal cases.
4. **Verify evidence freshness.** Six signals on a restored incident showed Fresh. Compare observation time, snapshot time and current time. Distinguish freshness at investigation from present eligibility. Test aged evidence.
5. **Medium — sub-cent amounts.** Lambda evidence displayed 40 requests and 0.00 USD. Check the underlying precision. Distinguish true zero from a positive amount below one cent.
6. **Follow-up — standing policies.** The screenshot showed 1/3 approvals. Three clean approvals may qualify a policy for human review. They must never activate automation on their own. Track acceptance, expiry and revocation separately.

Before release, run focused regressions, build, typecheck, the full suite and offline synth. Record results separately from R27. Keep live verification and the second-account install open until measured.
