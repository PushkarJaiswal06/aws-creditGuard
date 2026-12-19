# Credit Guard · Claims & Evidence Ledger

Every claim in the README, writeup and demo video must appear here with an evidence status. Do not show a claim publicly with a stronger status than it has here.

**Evidence status**

- **Verified live**: observed from real AWS APIs or events in the pilot account (us-east-1, Free plan).
- **Verified locally**: reproduced by tests, demos or synth on a clean checkout, with fixtures or fake AWS transports. No AWS calls.
- **Pending**: implemented or planned, but the acceptance evidence has not been observed yet.

**Nature of a number** (kept from the earlier ledger): `MEASURED` (observed), `MODELED` (calculated from versioned rates, not an invoice), `FIXTURE` (synthetic input).

Last reviewed December 19, 2026 against `89e42de` (main) and the planning docs listed in each row. Local rows were re-run on a clean Linux checkout the same day. Live rows also draw on [the live handoff](claude-code-live-handoff.md). A live session is adding the remaining S02 measurements.

## Local build and test

| # | Claim | Status | Nature | Evidence |
|---|---|---|---|---|
| L1 | Clean checkout installs, builds and typechecks with Node 22 and pnpm 10 | Verified locally | MEASURED | Clean Linux checkout, Dec 19: install 2 s (warm store), build 12 s, typecheck 9 s, all exit 0 |
| L2 | Scenario suite passes: 27 files, 147 tests | Verified locally | MEASURED | `pnpm test` on `89e42de`, Dec 19. Supersedes R21's 23 files / 131 tests |
| L3 | S02 preflight script tests pass: 13 of 13 | Verified locally | MEASURED | `node --test scripts/s02-preflight.test.mjs`, Dec 19 |
| L4 | All six demos run | Verified locally | MEASURED | `demo`, `demo:collector`, `demo:view`, `demo:ingest`, `demo:investigate`, `demo:response` all exit 0, Dec 19 |
| L5 | Three offline CDK synths succeed (EC2 ingestion 8 resources; S02 response 36 resources incl. 9 Lambda workers) | Verified locally | MEASURED | `synth:infra`, `synth-cli.js --s02`, `s02-deploy-app.js`, Dec 19 |
| L6 | One-command install and verify (`pnpm install:verify`) completes in about 71–85 s | Verified locally (Windows only) | MEASURED | R16/R17 in [evidence log](evidence-log.md). Uses PowerShell; not re-run on Linux |
| L7 | Local dashboard serves `GET /` and rejects unauthenticated API calls | Verified locally | MEASURED | `start:dashboard` on loopback: `GET /` 200, `GET /api/state` without token 401, Dec 19 |

## Detection, pricing and forecasting

| # | Claim | Status | Nature | Evidence |
|---|---|---|---|---|
| D1 | Real EC2 lifecycle events (pending, running, shutting-down, terminated) ingested into redacted, priced inventory | Verified live | MEASURED | R14, Dec 18 15:34–15:42 UTC, [aws-pilot.md](aws-pilot.md) |
| D2 | EC2 event-to-inventory latency 4 s, 1 s, 0 s, 0 s across the four events | Verified live | MEASURED | R14. Sample of one instance; not a general latency claim |
| D3 | t3.micro plus 8 GiB gp3 burn of USD 0.011276712329 per hour | Verified live | MODELED | R14, live Price List `ec2-price-list-20261218T153504Z`. Billed cost not yet checked |
| D4 | Lambda public rates match Price List (x86 first tier USD 0.0000166667 per GB-s, USD 0.0000002 per request) | Verified live | MODELED | [S02 checkpoint](s02-live-deployment-checkpoint.md). Gross public rates, not billed amounts |
| D5 | S02 spike detection: rehearsal spike at USD 30.12/h vs USD 0.03/h baseline, protected live window preserved, duplicate retry deduplicated | Verified locally | FIXTURE / MODELED | `pnpm demo` section 1, `s02-rehearsal-replay.test.ts` |
| D6 | Cap to 2 avoids a modeled USD 359.99 over 12 h (USD 361.44 to USD 1.45) | Verified locally | FIXTURE / MODELED | `pnpm demo` section 2. Queued clips may still cost money later |
| D7 | Free-plan runway picks the earlier of plan expiry and credit depletion, with next-slot reserve shortfall | Verified locally | FIXTURE | `pnpm demo` section 3, `s04-s05-funding.test.ts` |
| D8 | Paid budget exposure with a mid-period expiring grant, eligibility split and no double counting | Verified locally | FIXTURE / MODELED | `pnpm demo` section 4, `s04-s05-funding.test.ts` |
| D9 | 12-meter price catalog with 10 reference configs within 15% | Verified locally | FIXTURE / MODELED | `catalog-and-reconciliation.ts`, `extended-catalog-reconciliation-policy.test.ts` |
| D10 | S03 Bedrock token and NAT egress attribution | Verified locally (fixture-based by frozen scope) | FIXTURE | `extended-catalog-reconciliation-policy.test.ts`. No live adapters; label as fixture-based |
| D11 | Live automated funding read inside the deployed stack | Pending | — | Free Tier API was read manually (A1); runtime ingestion not deployed |
| D12 | Forecast-vs-billed reconciliation flags drift over 30% | Verified locally | FIXTURE | `reconcileForecastVsBilled` tests. Live Cost Explorer feed cut from frozen scope |

## Investigation

| # | Claim | Status | Nature | Evidence |
|---|---|---|---|---|
| I1 | Strands investigator uses read-only tools, validates output and falls back to a deterministic explanation | Verified locally | FIXTURE | `strands-investigator.test.ts`, `pnpm demo:investigate` (scripted model) |
| I2 | Bedrock Nova Micro is reachable from the account | Verified live | MEASURED | Direct `Converse` probe Dec 19: 281 ms, 4 input / 8 output tokens ([runbook](s02-live-pilot-runbook.md)). Supersedes the Dec 18 `NOT_AUTHORIZED` result |
| I3 | Deployed investigator role runs the Strands tool loop on Bedrock | Pending | — | Needs the S02 stack deployed and a scheduled or manual run |

## Response, approval and safety (S02, A01–A09)

| # | Claim | Status | Nature | Evidence |
|---|---|---|---|---|
| R1 | Full approve, cap, verify and undo workflow restores exact prior concurrency (absent, 0 or positive) | Verified locally | FIXTURE | `pnpm demo:response` (2 simulated writes, audit chain valid), `s02-approval-verification-undo.test.ts` |
| R2 | Protected targets and the Guard's own resources are refused with state unchanged (A01) | Verified locally | FIXTURE | `a01-protection-safety.test.ts`, `pnpm demo` section 1 |
| R3 | Dry-run, global pause and disarmed state cause zero writes; arming allows one ARN for at most 60 minutes (A02) | Verified locally | FIXTURE | `s02-safety-regressions.test.ts`, `review-30928a2-regressions.test.ts` |
| R4 | Expired, reused, altered or unauthenticated approvals are refused; at most one effective action (A03, A04) | Verified locally | FIXTURE | `s02-cloud-workers-cedar-telemetry.test.ts`, `s02-safety-regressions.test.ts` |
| R5 | Ambiguous timeouts are read back, not retried blindly (A05); owner drift is preserved (A07) | Verified locally | FIXTURE | `s02-safety-regressions.test.ts`, `s02-approval-verification-undo.test.ts` |
| R6 | Every write path, including undo, is evaluated by Cedar (cedar-wasm 4.16.0) and fails closed (A08) | Verified locally | FIXTURE | `s02-cloud-workers-cedar-telemetry.test.ts` |
| R7 | Hash-chained audit ledger detects tampering (A09) | Verified locally | FIXTURE | `s02-approval-verification-undo.test.ts` |
| R8 | Server-side MFA assurance and single-use PKCE for operator sign-in | Verified locally | FIXTURE | `mfa-assurance.test.ts`, `cognito-auth-diagnostics.test.ts` (commit `dd2360f`) |
| R9 | Regional Lambda concurrency quota allows a positive cap (400 total, 400 unreserved) | Verified live | MEASURED | `GetAccountSettings` Dec 19 ([runbook](s02-live-pilot-runbook.md)). Supersedes the Dec 18 quota of 10 |
| R10 | Dedicated S02 rehearsal workload deployed (128 MiB, SQS batch 1, max concurrency 2); 3 smoke plus 30 bounded burst messages produced 33 Lambda REPORT records | Verified live | MEASURED | `CreditGuardS02PilotWorkload` CREATE_COMPLETE, [live handoff](claude-code-live-handoff.md). Original reserved concurrency verified absent (null) |
| R11 | S02 response stack deployed on AWS, disarmed, schedule disabled; bootstrap configuration applied and read back | Verified live | MEASURED | `CreditGuardS02ResponseStack-s02-pilot` CREATE_COMPLETE with 9 workers, Cognito, Step Functions, DynamoDB, API Gateway, SNS ([live handoff](claude-code-live-handoff.md)). Target-corrected stack update was still pending at handoff |
| R12 | Live Pause (reserved concurrency 0) with exact Undo on the dedicated Lambda | Pending | — | Needs R11 and the owner's typed authorization for one ARN |
| R13 | Live `CALLBACK#*` AccessDenied for roles other than the callback role | Verified live | MEASURED | Ephemeral probe Lambda under the real investigator role: CONTROL read allowed, synthetic `CALLBACK#` read denied ([live handoff](claude-code-live-handoff.md)). Probe deleted |
| R14 | Live Cognito MFA sign-in with verified token claims | Pending | — | No live signed operator token observed yet |
| R15 | SNS email notification arrives with a measured delivery delay | Pending | — | Publisher verified locally (`sns-runtime.test.ts`); receipt delay is `null` until measured |

## Account and submission

| # | Claim | Status | Nature | Evidence |
|---|---|---|---|---|
| A1 | Free-plan credit balance about USD 140, expiry 2027-03-14 18:55:57 UTC | Verified live | MEASURED | Free Tier API; latest reading about USD 139.999539 on Dec 19 ([checkpoint](s02-live-deployment-checkpoint.md)) |
| A2 | Pilot spend stays within the owner-approved USD 5 ceiling | Pending | — | Authorization limit, not a measurement. Billed cost for R14 and S02 runs not yet checked |
| A3 | All live test resources torn down after each run | Verified live for R14 only | MEASURED | R14 cleanup checks in [aws-pilot.md](aws-pilot.md). S02 cleanup pending |
| A4 | Guard's own monitoring cost per account-day | Verified locally | MODELED | `estimateGuardOperatingCost`. Live measurement pending |
| A5 | Hosted dashboard reachable at `GET /` | Pending | — | Scheduled after live S02 (frozen scope) |
| A6 | Under-three-minute demo video | Pending | — | Due Dec 20 midnight IST |

## Corrections from the previous ledger

- Lambda quota of 10 with the 1,001 request `CASE_OPENED` is superseded by R9 (400 on Dec 19).
- Bedrock Nova Micro `NOT_AUTHORIZED` is superseded by I2 (successful direct probe on Dec 19).
- The 19-file / 110-test install figure is superseded by L2 (26 files / 143 tests).
