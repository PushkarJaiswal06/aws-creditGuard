# S02 Live Pilot Runbook (Dec 19, 2026)

> **Human authorization required** before any deployment, IAM change, or AWS mutation. Keep all account IDs, emails, ARNs, and raw logs out of tracked files.

## 1. Verified Prerequisites (`us-east-1`, Dec 19 IST)

- **Regional Lambda concurrency quota**: `400` total / `400` unreserved (`GetAccountSettings`). Positive reserved concurrency caps are now unblocked.
- **Bedrock Nova Micro (`amazon.nova-micro-v1:0`)**: `AUTHORIZED` (region, agreement, entitlement `AVAILABLE`). Direct `Converse` probe succeeded in `281 ms` (4 input / 8 output tokens). Deployed investigator execution-role & Strands tool-loop verification remain to be run.
- **Credit / cost guardrails**: USD 5 dedicated test ceiling; dedicated tagged pilot Lambda only.

## 2. Preflight (Read-Only)

```powershell
node scripts/s02-preflight.mjs --region us-east-1 --profile <pilot-profile> --function <tagged-pilot-fn>
```

Verify the function is tagged, has no unexpected concurrent changes, and matches the intended queue binding.

## 3. Deploy Disarmed Stack (Schedule DISABLED, Mutations OFF)

```powershell
npx cdk --app "node infra/dist/s02-deploy-app.js" deploy `
  -c accountAlias=<alias> `
  -c expectedAwsAccountId=<12-digit-id> `
  -c region=us-east-1 `
  -c targetFunctionName=<tagged-pilot-fn> `
  -c bedrockModelId=amazon.nova-micro-v1:0 `
  -c operatorEmail=<oncall-email> `
  -c dashboardBaseUrl=https://<console-host> `
  -c investigationScheduleEnabled=false
```

Confirm defaults in stack outputs/env:
- `CREDIT_GUARD_MUTATIONS_ENABLED="false"`
- `CREDIT_GUARD_MUTATIONS_ARMED_AT_UTC="1970-01-01T00:00:00Z"`
- `CREDIT_GUARD_MUTATIONS_ARMED_UNTIL_UTC="1970-01-01T00:00:00Z"`
- `ScheduledInvestigationRule` state is `DISABLED`.

## 4. Validate & Apply Trusted Configuration Bootstrap

1. Write a private JSON config (outside git) matching `BootstrapConfigDocument` (real table name, region, account ID, `controlState`, `intent`, `priceCatalog`, live `funding`, and Cognito `actors` with MFA & `credit-guard:*` roles).
2. Validate scope & actor claims with zero writes:
   ```powershell
   pnpm bootstrap:s02 --config <private-config.json> --dry-run
   ```
3. Check current readiness gate:
   ```powershell
   pnpm bootstrap:s02 --config <private-config.json> --verify-only
   ```
4. Apply and verify canonical read-back:
   ```powershell
   pnpm bootstrap:s02 --config <private-config.json>
   ```
5. Only after bootstrap reports `"ready": true`, re-deploy with `-c investigationScheduleEnabled=true` (or enable the single rule intentionally).

## 5. Security & Negative Proofs (Before Arming Any Mutation)

- **Live `CALLBACK#*` deny**: Assume `InvestigatorReadOnlyRole` and attempt `dynamodb:GetItem` on `CALLBACK#<test>` -> capture `AccessDeniedException`.
- **SNS confirmation**: Confirm operator email subscription link; trigger one test alert and record exact publish-to-inbox receipt latency (noting standard SNS at-least-once semantics).
- **Cognito MFA claims**: Sign in via Managed Login / Hosted UI (`pnpm start:dashboard:live`), inspect verified JWT claims reaching `ApprovalEndpointWorker`, confirm `amr` / `cognito:groups` satisfy `verifyInboundIdentityClaims`.

## 6. Single Authorized Live S02 Cycle (Explicit Human Sign-Off Required)

1. Confirm spike remains bounded (≤ 3 concurrent invocations during initial test).
2. Arm **exactly one** allow-listed Lambda ARN for ≤ 60 minutes:
   - `CREDIT_GUARD_MUTATIONS_ENABLED="true"`
   - `CREDIT_GUARD_ALLOWED_MUTATION_ARN=<single-pilot-arn>`
   - `CREDIT_GUARD_MUTATIONS_ARMED_AT_UTC=<now-utc>`
   - `CREDIT_GUARD_MUTATIONS_ARMED_UNTIL_UTC=<now+45m-utc>`
3. Observe scheduled investigator (Strands + Nova Micro, checking fallback provenance), Step Functions `StartExecution` handoff, SNS email alert, operator browser link (`/?incidentId=...`), Cognito MFA Approve, Cedar WASM check, Lambda cap write + read-back verification, CloudWatch `AWS/SQS:ApproximateAgeOfOldestMessage` follow-up, and explicit Undo restoring exact prior setting (`null` / `0` / positive).
4. Immediately disarm (`CREDIT_GUARD_MUTATIONS_ENABLED="false"`).
5. Record redacted timings, token counts, latencies, and cost in `docs/planning/evidence-log.md` and `docs/planning/claims-ledger.md`.

## 7. Teardown

```powershell
pwsh scripts/teardown.ps1 -DestroyAwsStack -DryRun -AccountAlias <alias> -ExpectedAwsAccountId <12-digit-id> -Region us-east-1 -AwsProfile <pilot-profile>
pwsh scripts/teardown.ps1 -DestroyAwsStack -ConfirmDestroy -AccountAlias <alias> -ExpectedAwsAccountId <12-digit-id> -Region us-east-1 -AwsProfile <pilot-profile>
```
