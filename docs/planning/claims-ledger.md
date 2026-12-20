# Credit Guard · Claims & Evidence Ledger

Every claim in the README, writeup and demo video must appear here with an evidence status. Do not show a claim publicly with a stronger status than it has here.

**Evidence status**

- **Verified live**: observed from real AWS APIs or events in the pilot account (us-east-1, Free plan).
- **Verified locally**: reproduced by tests, demos or synth on a clean checkout, with fixtures or fake AWS transports. No AWS calls.
- **Pending**: implemented or planned, but the acceptance evidence has not been observed yet.

**Nature of a number** (kept from the earlier ledger): `MEASURED` (observed), `MODELED` (calculated from versioned rates, not an invoice), `FIXTURE` (synthetic input).

Last reviewed December 20, 2026 (about 14:50 IST) against `main` at `8a702be`. Rows E1 to E8 and P1 to P6 were measured in the pilot account between 07:56 and 09:20 UTC on December 20; earlier live rows R11 to R16, I3, A4 and A7 between 19:20 and 22:30 UTC on December 19. Times are UTC unless marked IST.

## Local build and test

| # | Claim | Status | Nature | Evidence |
|---|---|---|---|---|
| L1 | Clean checkout installs, builds and typechecks with Node 22 and pnpm 10 | Verified locally | MEASURED | Clean Linux checkout, Dec 19: install 2 s (warm store), build 12 s, typecheck 9 s, all exit 0 |
| L2 | Scenario suite passes: 41 files, 210 tests | Verified locally | MEASURED | `pnpm test` on Windows, Dec 20 ~16:25 IST (with `TEMP` on `D:` to avoid a parallel-synth EPERM rename flake), including the hosted console adapter/template, fresh Lambda tag protection, EC2 response and IAM, fleet sweep, scheduled window/gate, live funding and setup policy-version tests. Supersedes 38 files / 193 tests |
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
| D11 | Live automated funding read inside the deployed stack | Verified live | MEASURED | Every scheduled sweep re-reads Free-plan credits with `freetier:GetAccountPlanState` (read-only) and forecasts with that observation; a failed read keeps the stored snapshot so staleness still fails closed. Deployed Dec 20 (`d1709e4`); credits read USD 179.99 at 09:16 UTC |
| D12 | Forecast-vs-billed reconciliation flags drift over 30% | Verified locally | FIXTURE | `reconcileForecastVsBilled` tests. Live Cost Explorer feed cut from frozen scope |

## Investigation

| # | Claim | Status | Nature | Evidence |
|---|---|---|---|---|
| I1 | Strands investigator uses read-only tools, validates output and falls back to a deterministic explanation | Verified locally | FIXTURE | `strands-investigator.test.ts`, `pnpm demo:investigate` (scripted model) |
| I2 | Bedrock Nova Micro is reachable from the account | Verified live | MEASURED | Direct `Converse` probe Dec 19: 281 ms, 4 input / 8 output tokens ([runbook](s02-live-pilot-runbook.md)). Supersedes the Dec 18 `NOT_AUTHORIZED` result |
| I3 | Deployed investigator role runs the Strands tool loop on Bedrock | Verified live | MEASURED | Scheduled investigator Lambda under its own role returned `source: strands`, no fallback, on every run from 19:38 UTC; CloudWatch `AWS/Bedrock` shows Nova Micro input/output tokens for those runs. After the Dec 20 prompt clarification the model selected `review-existing-proposal` for the open proposal (21:20 UTC). The model's choice is advisory and validated |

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
| R11 | S02 response stack deployed on AWS, disarmed, schedule disabled; bootstrap configuration applied and read back | Verified live | MEASURED | `CreditGuardS02ResponseStack-s02-pilot` with 9 workers (512 MB, own log groups), Cognito, Step Functions, DynamoDB, API Gateway, SNS. Target corrected to the real pilot Lambda; bootstrap `ready` on read-back after each update |
| R11a | Live spike detected and a dry-run pause proposal opened against the real pilot Lambda | Verified live | MEASURED | Bounded 60-message SQS bursts: investigator measured 360 requests/h vs baseline 0 (spike threshold crossed), live queue snapshot, complete meters; incident `awaiting-approval`, proposal `set-lambda-concurrency-cap` to 0, dry-run. Detection runs on settled 5-minute CloudWatch buckets |
| R11b | Approval workflow starts and waits for a human callback | Verified live | MEASURED | Step Functions Standard execution entered `WaitForApprovalCallback` and stayed RUNNING (02:17 IST). An earlier run failed there because real task tokens exceed 256 characters; fixed by `StepFunctionsTaskTokenSchema` (max 2048) |
| R12 | Live Pause (reserved concurrency 0) with exact Undo on the dedicated Lambda | Verified live | MEASURED | Dec 20: scheduled sweep opened the non-dry-run proposal (no manual step); one ARN armed 30 min; operator approved with MFA; executor re-checked Cedar and wrote `ReservedConcurrentExecutions=0`, read back 09:39:11 UTC; 5-minute settle and follow-up check passed; Undo with MFA 09:49:34 restored "unset", read back 09:49:39 (5 s); disarmed and dry-run restored, both read back. A first approval at 09:13 was refused by the executor (policy-version mismatch, P5) with no write |
| R13 | Live `CALLBACK#*` AccessDenied for roles other than the callback role | Verified live | MEASURED | Ephemeral probe Lambda under the real investigator role: CONTROL read allowed, synthetic `CALLBACK#` read denied ([live handoff](claude-code-live-handoff.md)). Probe deleted |
| R14 | Live Cognito MFA sign-in accepted by the live dashboard | Verified live | MEASURED | Operator enrolled TOTP; live dashboard accepted the session with `MFA: pool-required-totp` (server-side AdminGetUser check, not an MFA claim in the token). Trusted actor record written and read back |
| R15 | SNS email notification arrives with a measured delivery delay | Verified live | MEASURED | Incident persisted ~20:20:12 UTC, published by 20:20:17, inbox shows 01:50 IST (20:20 UTC): under 60 s at minute resolution. Sample of one; standard SNS is at-least-once |

## Production agent: fleet, EC2 and real-time detection (Dec 20)

| # | Claim | Status | Nature | Evidence |
|---|---|---|---|---|
| E1 | Every EC2 instance in the region is inventoried and priced live; only instances tagged `credit-guard:opt-in=true` are actionable | Verified live | MEASURED / MODELED | Scheduled sweep and EventBridge state rule on the pilot. Test instance `credit-guard-ec2-demo` (t3.micro, AL2023, no public IP, created and tagged by Credit Guard) priced at USD 0.0104/h compute from the live Price List API; first recorded 365 s after launch by the 5-minute sweep |
| E2 | A forgotten (idle) opted-in EC2 instance gets a Stop proposal and an email, in Ask mode | Verified live | MEASURED | 08:27:50 UTC, 31 min after launch: CPU 0.2 %, network below threshold, case `awaiting-approval`, "Stopping avoids USD 0.12 compute over 12 h while USD 0.01 EBS residual continues"; SNS email to the operator |
| E3 | Approved Stop is re-checked by Cedar against live state, executed once and verified by read-back | Verified live | MEASURED | Operator approved with MFA (`pool-required-totp`) 08:43:36; Cedar permit + `StopInstances` 08:43:41; read-back `stopped` 08:44:05 (28 s after approval). AWS `StateTransitionReason` 08:43:42 |
| E4 | Undo starts the instance again only if Credit Guard stopped it and it is unchanged, verified by read-back | Verified live | MEASURED | Undo with MFA 08:45:37; Cedar permit + `StartInstances` 08:45:41; read-back `running` 08:45:48 (11 s). Case `restored-verified`; re-proposal cooldown 6 h |
| E5 | EC2 arming is separate from Lambda arming and time-boxed | Verified live | MEASURED | `arm-s02.mjs --ec2 --confirm-ec2 opted-in-only --minutes 30`: EC2 armed 08:36:52 to 09:06:52 with Lambda still disarmed; disarmed by read-back 08:46 |
| E6 | Executor IAM can Stop/Start only opted-in instances and never protected ones; every other EC2 write is denied | Verified locally | FIXTURE | `ec2-response-iam.test.ts` synth assertions (tag-conditioned allow, protected deny, explicit deny list). The blanket `ec2:*` executor deny was narrowed to this list under the owner decision of Dec 20 |
| E7 | EC2 refusals: not opted in, ASG/Spot/EKS member, instance store, launch drift, stop protection, disarmed, expired or altered proposal | Verified locally | FIXTURE | `ec2-live-response.test.ts` (11 tests) |
| E8 | Every Lambda in the region (up to 20) is swept on schedule; per-target failures are isolated | Verified locally; deployed live | FIXTURE / MEASURED | `fleet-sweep.test.ts`; live pilot registry holds the opted-in rehearsal Lambda |
| P1 | Scheduled detection without any manual step: burst to proposal and email | Verified live | MEASURED | Burst started 08:53:28 UTC; the 08:57:42 scheduled sweep opened a non-dry-run pause proposal and emailed it: 4 min 15 s. Each sweep evaluates the latest settled 5-minute bucket, so worst case is about 10 min. Sample of one |
| P2 | Quiet buckets before a spike no longer block detection; quiet sweeps write no empty incidents | Verified live and locally | MEASURED | Seen live 08:22 UTC (rolling 15-minute window refused a 528 req/h spike as "partial coverage"); fixed in `d1709e4`/`55ab246`, `scheduled-window-gate.test.ts` |
| P3 | One open proposal per resource: a sustained spike does not email a new proposal every 5 minutes | Verified locally | FIXTURE | `scheduled-window-gate.test.ts` |
| P4 | Redeploys keep an enabled schedule; setup refuses a Paid account without a budget before deploying | Verified live (deploy) / locally (setup) | MEASURED | `deploy-s02.mjs` restored the schedule after three redeploys on Dec 20 |
| P5 | Setup-guard installs and live approvals agree on the policy version | Verified live (refusal) and locally (fix) | MEASURED | 09:13 UTC a real MFA approval was refused by the executor with `denied-digest-mismatch` (A04) because setup had written `setup-ask-v1`; no write, state unchanged by read-back. Fixed in `8a702be` with a regression test |
| P6 | Teammate install on a second account | Pending | — | `README.md` "Install on your AWS account"; teammate runs it with their own credentials |
| P7 | The Lambda executor honors protection tags added after setup: `credit-guard:protected=true` or missing/false `credit-guard:opt-in` refuses pause and Undo with zero writes; a failed tag read refuses (fail closed); IAM also denies concurrency writes to protected-tagged functions | Verified locally; deployed live | FIXTURE | `lambda-fresh-protection.test.ts` (6 tests: protected after proposal, opt-out, unreadable tags, Undo after protection, case-insensitive tags, IAM synth). Deployed Dec 20 10:34 UTC (R25); IAM policy simulator on the live executor role: `lambda:ListTags` allowed, concurrency writes `explicitDeny` when `credit-guard:protected=true`. An end-to-end live refusal on a protected-tagged function is not yet recorded |
| P8 | Coverage is bounded and stated | Documented | — | `us-east-1`; up to 20 x86 Lambda functions per install (opted-in first, arm64 not priced yet); up to 20 EC2 instances per sweep; CloudWatch queried per target. Setup prints what it monitors and what it skipped |
| P9 | Pilot spend stays under the USD 5 cap | Verified live | MEASURED | Free Tier API, Dec 20 10:30 UTC: USD 180 credits earned (100 sign-up + 4 × 20 activities), USD 179.995 left, so about USD 0.0045 billed since the account opened. Billing lags up to ~24 h; today's EC2 (~2.5 instance-hours) and Guard usage add an estimated < USD 0.05. Cost Explorer is not enabled on this Free-plan account |
| P10 | Hosted operator console over HTTPS | Deployed, owner confirmed MFA sign-in | MEASURED | See [hosted parity](hosted-parity.md) for independent authentication checks, the operator worker, and pending persistence and hosted action evidence. |

## AI spend (Bedrock) and npm CLI (Dec 20, R30)

| # | Claim | Status | Nature | Evidence |
|---|---|---|---|---|
| B1 | Every 5-minute sweep reads per-model Bedrock token counts from CloudWatch and flags a spike against the 24 h baseline | Verified live | MEASURED | R30: 80-call Nova Micro burst at 14:33 UTC, alert stored 14:37:43 UTC, 34,184 tokens (exactly the burst), 65.53× baseline |
| B2 | Bedrock cost per hour is estimated from a versioned on-demand price table | Verified locally and live | MODELED | Table `bedrock-on-demand-us-east-1-v2026-12` (Nova, Claude Haiku/Sonnet); list price before credits; unknown models flagged on tokens only, never priced |
| B3 | Bedrock detection is alert-only: one email per model per hour, no proposal, no write to Bedrock | Verified locally and live | MEASURED | Conditional alert put (dedupe test), investigator IAM limited to `cloudwatch:ListMetrics` and `BEDROCK#` rows (template test), one alert row live |
| C1 | `credit-guard iam --apply` creates a bounded deployer user and local profile in one command, and `iam --remove` deletes it | Verified live (our account) | MEASURED | R30 `iamtest` apply, 11-case IAM simulation, remove with zero leftovers |
| C2 | The scoped runtime boundary allows Lambda concurrency and EC2 Stop/Start only on `credit-guard:opt-in=true` resources, never protected ones or the Guard | Verified live (IAM simulator) | MEASURED | R30 boundary simulation: allowed / implicitDeny / explicitDeny as intended |
| C3 | `credit-guard demo burst`, `live`, `safe` and `status` runs the full demo from npm without a repo checkout | Verified locally (mock AWS smoke) | MEASURED | `packages/cli/test/smoke.mjs` on the packed archive in CI; live run on the teammate account is P6 |

## Account and submission

| # | Claim | Status | Nature | Evidence |
|---|---|---|---|---|
| A1 | Free-plan credit balance about USD 140, expiry 2027-03-14 18:55:57 UTC | Verified live | MEASURED | Free Tier API; latest reading about USD 139.999539 on Dec 19 ([checkpoint](s02-live-deployment-checkpoint.md)) |
| A2 | Pilot spend stays within the owner-approved USD 5 ceiling | Pending | — | Authorization limit, not a measurement. Billed cost for R14 and S02 runs not yet checked |
| A3 | All live test resources torn down after each run | Verified live for R14 only | MEASURED | R14 cleanup checks in [aws-pilot.md](aws-pilot.md). S02 cleanup pending |
| A4 | Guard's own operating cost from real usage | Verified live | MEASURED usage, MODELED price | `guard-cost-cli` over 18:30 to 21:00 UTC: 152 worker invocations, 58.5 GB-s, 613 WRU, 785 RRU, 2 SNS emails, 32k/4.3k Nova Micro tokens, priced at list rates = USD 0.0038 (linear projection about USD 1.10/month vs USD 5 target). CloudWatch API usage modeled; Bedrock metric is account-wide. Shown on the dashboard's Guard Running Cost tab |
| A5 | Hosted dashboard reachable at `GET /` | Pending | — | Scheduled after live S02 (frozen scope) |
| A6 | Under-three-minute demo video | Pending | — | Due Dec 20 midnight IST |
| A7 | One-command deploy of the disarmed pilot | Verified live (update path) | MEASURED | `node scripts/deploy-s02.mjs --account <id> --apply`: identity check, build, synth, content-addressed bundle, stack update, stage, subscription, bootstrap readiness in 119 to 120 s (twice). First-time create path not re-run on a fresh account |
| A7b | One-command install for any account's chosen Lambda (`scripts/setup-guard.mjs`) | Verified live on the pilot account only | MEASURED | Dec 20 ~03:40 IST: deploy, live facts, 7-day learned baseline (1.6 req/h), live Price List rates, Free-plan credits, existing operator kept (no duplicate invite), bootstrap applied and verified `ready`, dry-run ON, 114 s. Not yet run on a second, clean account; x86 and us-east-1 only |
| A8 | Dashboard guardrail edits written to AWS can only make the Guard more cautious | Verified locally | FIXTURE | `intent-guardrails.test.ts`, `dashboard-guardrail-endpoints.test.ts`: planned/protected windows and mark-protected accepted; loosening, unknown, past or over-long edits refused; approver role and read-back required. Live write pending the morning demo |

## Corrections from the previous ledger

- Lambda quota of 10 with the 1,001 request `CASE_OPENED` is superseded by R9 (400 on Dec 19).
- Bedrock Nova Micro `NOT_AUTHORIZED` is superseded by I2 (successful direct probe on Dec 19).
- The 19-file / 110-test install figure is superseded by L2 (31 files / 160 tests).
- R14, R15, I3 and A4 moved from Pending or local to Verified live on Dec 19 to 20 (see rows).
