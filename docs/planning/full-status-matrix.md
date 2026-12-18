# Credit Guard · Consolidated Status Matrix (`S01–S05`, `A01–A09`, `FR-01–FR-26`, `EXT-01–EXT-06`, `V1–V16`)

> Consolidated from [verification.md](../verification.md), [capabilities.md](capabilities.md), [evidence-log.md](evidence-log.md), [claims-ledger.md](claims-ledger.md), and [agentic-context-memory.md](agentic-context-memory.md) as of `d92d234` (`R17` · 19/19 test files, 110/110 tests).

---

## 1. Product Scenarios (`S01`–`S05`)

| ID | Original Requirement | What Is Done & Implemented | What Is Not Done / Pending |
|---|---|---|---|
| **S01 · Forgotten EC2 rehearsal** | Opted-in EBS-backed instance runs past declared window; duplicate launch event; keep live workload protected; show region/rate, UTC launch & receipt, residual charges, cost to next slot, pause & restore. | **Live-verified (`R14`)** read-only EC2 EventBridge ingestion -> redacted inventory -> AWS Price List (`USD 0.011276712329/hr`), separate `4s/1s/0s/0s` latencies, `CommonIncidentView`, and offline safe stop-proposal/protected-denial tests (`ec2-lifecycle-inventory.test.ts`, `ec2-stop-safety.test.ts`, `ec2-ingestion-and-infra.test.ts`). | Live AWS EC2 stop + restore execution; CloudTrail creator attribution (cut from Dec 18–20 frozen scope). |
| **S02 · Runaway Lambda** | Detect invocation/duration surge vs baseline, suppress benign planned work, project dollar impact, verify approved cap, count delayed/retried SQS work, and restore exact prior concurrency (`null`/`0`/positive). | **Implemented & verified locally (`R15`–`R17`)**: CloudWatch collector, spike detector, `@cedar-policy/cedar-wasm`, Step Functions Standard ASL, private `CALLBACK#*` vault, `OUTBOX_PENDING` timer recovery, API Gateway v2 `HttpJwtAuthorizer`, single-ARN + 60m arming, Pause (`0`) / Cap (`2`) + Undo (`null`), `pnpm demo:response`, and 9 packaged CJS Lambdas. | **Live AWS S02 run** (Pause with Undo / SQS disable on dedicated Lambda, live `CALLBACK#*` `AccessDenied` check, SNS email delay measurement). Quota `1,001` is `CASE_OPENED`. |
| **S03 · Token or egress spike** | Attribute Bedrock token counts or NAT data processing; handle ambiguous caller & unavailable price; compare deterministic vs model output. | **Implemented offline (`R15`)**: `evaluateExtendedServiceIncident`, 12-meter `EXTENDED_PRICE_CATALOG_V2` (Bedrock input/output tokens, NAT Gateway hour/GB, Logs, RDS), and `extended-catalog-reconciliation-policy.test.ts`. | Live Bedrock/NAT/RDS/Logs/API Gateway SDK adapters (frozen out of Dec 18–20 scope; labeled fixture-based). |
| **S04 · Free-plan festival reserve** | Compute earliest limiting date (burn vs expiry), show fresh/stale sources, residual exposure, deny protected slot; distinct zero-burn, unknown, and exhausted displays. | **Implemented & verified locally (`R04`–`R10`)**: `computeFundingForecast` Free runway, `s04-s05-funding.test.ts`, `pnpm demo`, `pnpm start:dashboard`. Live Free Tier API confirmed `USD 140` remaining (expires `2027-03-14T18:55:57Z`). | Live automated `FUNDING#*` ingestion from Free Tier API inside deployed Lambdas. |
| **S05 · Paid budget and grant** | Paid account with/without promotional credits; split eligible/ineligible meters; expire grant mid-period; avoid double-counting at billing watermark; preserve replay. | **Implemented & verified locally (`R08`–`R10`)**: Grant eligibility, prorated partial cutoff, duplicate-lot guard, zero-credit overage (`$2221.17` / `$2232.99` common view), `s04-s05-funding.test.ts`. | Live AWS Cost Explorer / CUR billing feed (cut from Dec 18–20 frozen scope). |

---

## 2. Action & Resilience Safety Checks (`A01`–`A09`)

| ID | Original Requirement | What Is Done & Implemented | What Is Not Done / Pending |
|---|---|---|---|
| **A01** | Deny protected target, active protected window, or Guard's own resource; record unchanged state. | **Done locally**: Enforced in detector, Cedar policies, `executor.ts`, and `a01-protection-safety.test.ts` + `s02-approval-verification-undo.test.ts`. | Live AWS negative test on protected Lambda. |
| **A02** | Dry-run, global pause, or disabled emergency brake causes zero mutations (re-checked before write). | **Done locally**: `killSwitchEngaged`, `globalPause`, `dryRun`, single-ARN + 60m expiry (`s02-safety-regressions.test.ts`, `s02-cloud-workers-cedar-telemetry.test.ts`). | Live AWS verification with `CREDIT_GUARD_MUTATIONS_ENABLED="false"` then single controlled run. |
| **A03** | Refuse expired, declined, unauthenticated, or wrong-account approval with correlation and zero writes. | **Done locally**: API Gateway JWT authorizer + Cognito `cognito:groups`/`cognito:amr`/`acr` + `ACTOR#*` lookup; HS256 disabled in deployed Lambda (`s02-cloud-workers-cedar-telemetry.test.ts`). | Live Cognito Hosted UI token verification in AWS. |
| **A04** | Reject reused approval or altered parameters; at most one effective action under concurrent workers. | **Done locally**: Digest binding, single-use conditional DynamoDB transitions, target locks, `OUTBOX_PENDING` claims (`s02-safety-regressions.test.ts`). | Live DynamoDB conditional transaction test in AWS. |
| **A05** | Timeout/partial success recovery via read-back without blind retries; hold uncertain target. | **Done locally**: `TargetWriteHoldError`, `recoverAmbiguousOperation`, `wasCallbackAlreadyAccepted` via SFN history (`s02-safety-regressions.test.ts`). | Live Step Functions timeout/recovery run. |
| **A06** | Untrusted metadata/LLM output rendered as data; invalid model claims replaced deterministically; executor uses validated catalog commands only. | **Done locally**: Strands read-only tools + schema validation + deterministic fallback + independent executor (`strands-investigator.test.ts`). | Live Bedrock model response validation (currently `NOT_AUTHORIZED` in AWS). |
| **A07** | Owner state drift after proposal or before undo is detected and preserved. | **Done locally**: `expectedCurrentConfig` / `configVersion` verification before cap and undo (`s02-approval-verification-undo.test.ts`). | Live AWS concurrent owner-edit test. |
| **A08** | Standing policy revoked, broadened, expired, or missing context is denied by fresh Cedar evaluation. | **Done locally**: `@cedar-policy/cedar-wasm@4.16.0` strict schema validation + `revokeStandingPolicy` (`s02-cloud-workers-cedar-telemetry.test.ts`, `extended-catalog-reconciliation-policy.test.ts`). | Live AWS deployed Cedar WASM cold-start verification. |
| **A09** | Verify rollback, detect tampered audit record against checkpoint, hold uncertain post-state. | **Done locally**: Exact `null`/`0`/positive restoration, hash-chained `AUDIT` tamper detection, and post-undo verification (`s02-approval-verification-undo.test.ts`). | Live AWS post-undo health verification. |

---

## 3. Functional Requirements (`FR-01`–`FR-26`)

| ID | Original Requirement | What Is Done & Implemented | What Is Not Done / Pending |
|---|---|---|---|
| **FR-01** | One-command install from fresh account, reachable dashboard, elapsed time <= 15 minutes. | **Done locally (`R16`)**: `pnpm install:verify` (`scripts/install-and-verify.ps1 -Offline`) passes in **70.6s–85.2s**; `pnpm start:dashboard` launches local console; `scripts/teardown.ps1` cleans up; live EC2 deploy worked (`R14`). | Fresh-account `cdk deploy` of `s02-deploy-app.ts` + hosted `GET /` (scheduled after live S02 proof). |
| **FR-02** | Onboarding wizard persists account mode, regions, coverage, budget/credits, contact, protection; defaults Ask & dry-run. | **Done locally (`R15`–`R16`)**: `@credit-guard/dashboard` onboarding form & `POST /api/onboarding` persist mode, budget, regions, contact, protection (`mutationsEnabled: false`). | Live persistence to DynamoDB from hosted UI. |
| **FR-03** | EC2 creation observation yields priced inventory with separate event-to-arrival and arrival-to-inventory latencies (<= 2 min). | **Live-verified (`R14`)**: 4 real EC2 lifecycle events in `us-east-1` with `4s, 1s, 0s, 0s` latencies, live Price List pricing, and redacted output. | Broader multi-instance repeatability; creator attribution cut from frozen scope. |
| **FR-04** | Version rates for >= 12 meter kinds; compare 10 reference configs to Pricing Calculator (<= 15% error). | **Done locally + partial live (`R14`–`R15`)**: Live Price List `t3.micro`/`gp3`; 12-meter `EXTENDED_PRICE_CATALOG_V2` & 10-config `<=15%` benchmark (`catalog-and-reconciliation.ts`). | Live Price List adapters for all 12 meters (frozen out of Dec 18–20 scope). |
| **FR-05** | 5-minute scans and 1-minute drill-down with metering and fallback. | **Done locally (`R06`, `R15`)**: `ScheduledInvestigationRule` (5m) -> packaged `scheduledInvestigatorHandler` -> settled CloudWatch window + fallback. | Live scheduled CloudWatch execution in deployed AWS stack. |
| **FR-06** | Usage spikes trigger for meaningful projected impact; evaluate benign bursts & sensitivity. | **Done locally (`R06`)**: Spike detector + benign burst suppression (`s02-rehearsal-replay.test.ts`). | Formal sensitivity calibration curve on live workloads. |
| **FR-07** | Forgotten-resource detector combines age, activity, and declared windows, citing each signal. | **Done locally (`R06`)**: EC2 idle/window detector (`ec2-stop-safety.test.ts`). | Live CloudWatch/VPC/RDS activity feeds (cut from frozen scope). |
| **FR-08** | Free & Paid views show hourly burn, 24h projection, coverage, uncertainty, expiry, zero burn, zero credits. | **Done locally (`R10`, `R16`)**: `computeFundingForecast`, `CommonIncidentView`, `@credit-guard/dashboard`. | Live automated funding feed inside deployed stack. |
| **FR-09** | Daily like-for-like reconciliation flags > 30% drift, shows delta, handles zero denominator. | **Done locally (`R15`)**: `reconcileForecastVsBilled` tested for >30% drift & `zeroDenominator` (`extended-catalog-reconciliation-policy.test.ts`). | Live Cost Explorer / CUR billing feed (cut from frozen scope). |
| **FR-10** | Duplicate deliveries produce one incident in 30m window; separate accounts/regions stay isolated. | **Done locally (`R12`, `R15`)**: Scoped `summaryByResource`, `IncidentWakeLease`, `InvestigationResultRecord` crash recovery. | Live multi-delivery DynamoDB proof in AWS. |
| **FR-11** | Deterministic explanation cites evidence; optional Bedrock enrichment validated; outage fallback. | **Done locally (`R13`, `R15`)**: Strands SDK `1.29.0` + `BedrockModel` + `investigateIncidentWithBedrockFallback`. | Live Bedrock inference (`Operation not allowed` / `NOT_AUTHORIZED` on Nova Micro in AWS; fallback active). |
| **FR-12** | Incident card previews effect, residual charges, affected users, and undo limits. | **Done locally (`R06`, `R16`)**: CLI JSON/Markdown + `@credit-guard/dashboard` action preview card. | Live browser walkthrough recording. |
| **FR-13** | Dashboard and email show same incident with measured delivery delay & authenticated link. | **Done locally (`R17`)**: `buildAuthenticatedIncidentNotification` & `publishIncidentNotificationViaSns` (`s02-cloud-workers-cedar-telemetry.test.ts`). | Live SNS email confirmation & measured delivery delay in AWS. |
| **FR-14** | Single-use approval binds operator, target, digest, expiry; replay fails. | **Done locally (`R12`, `R15`, `R17`)**: API Gateway JWT authorizer + Cognito claims + `CALLBACK#*` vault + single-use DynamoDB transitions. | Live API Gateway + Step Functions callback execution. |
| **FR-15** | Duplicate workflow attempts cause one effective action; read-back confirms or holds uncertain target. | **Done locally (`R12`, `R15`)**: Conditional transactions, target locks, SFN execution-history reconciliation, `DEAD_LETTERED` poison handling. | Live AWS Step Functions + DynamoDB execution. |
| **FR-16** | Restore captured pre-state after compare-and-check; detect concurrent human changes. | **Done locally (`R12`, `R15`)**: Digest-bound exact `null`/`0`/positive undo (`s02-approval-verification-undo.test.ts`). | Live AWS Pause (`0`) + Undo (`null`) proof. |
| **FR-17** | Suppress actionable alerts during planned work while keeping usage/expiry visible. | **Done locally (`R06`, `R16`)**: Protected-slot suppression in detector & dashboard. | Live AWS scheduled alert suppression proof. |
| **FR-18** | Every write path (including undo) evaluates policy; deny missing context or errors. | **Done locally (`R15`)**: `@cedar-policy/cedar-wasm@4.16.0` strict schema validation & fail-closed checks. | Live AWS Lambda cold-start Cedar verification. |
| **FR-19** | Refuse protected resources, live workloads, and Guard infrastructure at execution time. | **Done locally (`R06`, `R15`)**: Re-checked in `executor.ts`, Cedar policies, and scoped IAM roles. | Live AWS protected-target refusal proof. |
| **FR-20** | Offer revocable, bounded standing policy after 3 clean approvals; prove acceptance & expiry. | **Done locally (`R15`)**: `offerStandingPolicyAfterThreeApprovals`, `acceptStandingPolicy`, `revokeStandingPolicy`. | Live operator workflow for 3 consecutive approvals. |
| **FR-21** | Only opted-in brake may act after timeout & fresh policy checks; global pause takes priority. | **Done locally (`R15`)**: `evaluateTimedOptInBrake` verified with `globalPause` priority. | Live timed brake execution. |
| **FR-22** | Dry-run previews without mutating; global pause blocks writes across workers. | **Done locally (`R12`, `R17`)**: `killSwitchEngaged`, single-ARN + 60m arming expiry, `globalPause` checks. | Live AWS controlled arm -> Pause/Undo -> disarm run. |
| **FR-23** | Audit verifier detects altered event or broken sequence against checkpoint. | **Done locally (`R12`)**: Hash-chained `AUDIT` ledger + tamper detection test. | Live DynamoDB audit chain verification. |
| **FR-24** | Seeded scenarios produce reproducible Markdown/CSV with version, cost, sample size, provenance. | **Done locally (`R15`)**: CLI Markdown/JSON + `formatBenchmarkCsv`. | Clean-checkout `README.md` benchmark output capture. |
| **FR-25** | Dashboard supports onboarding, incident, approval, undo, windows, policies, history on 390px viewport & keyboard. | **Done locally (`R16`)**: `@credit-guard/dashboard` covers all sections, `390px`/`720px` CSS (`overflow-x: hidden`), `:focus-visible`, `Alt+A/D/U`, and HTTP `fetch` tests. | Live hosted `GET /` (after S02 live), live Cognito Hosted UI sign-in, and 390px browser pass. |
| **FR-26** | Display monitor cost by service, interval, and source against dollar target. | **Done locally (`R15`)**: `estimateGuardOperatingCost` verified against target. | Live AWS billing measurement of deployed Guard stack. |

---

## 4. Extensions (`EXT-01`–`EXT-06`)

| ID | Original Requirement | What Is Done & Implemented | What Is Not Done / Pending |
|---|---|---|---|
| **EXT-01** | Forecast reserve through next winter-fest slot; compare waiting vs pausing over identical horizon. | **Done locally (`R06`)**: Free slot reserve & capped horizon calculations in `forecaster.ts`. | Side-by-side interactive comparison widget in hosted UI. |
| **EXT-02** | Model grant expiry, service eligibility, and cash overage for Paid account in S05. | **Done locally (`R10`)**: Grant expiry, eligibility, duplicate-lot tests in `s04-s05-funding.test.ts`. | Live AWS Cost Explorer / grant feed. |
| **EXT-03** | Coverage view identifies missing prices, stale partitions, unknown inputs with evidence links. | **Done locally (`R06`, `R16`)**: CLI coverage gaps + `@credit-guard/dashboard` evidence freshness list. | Deep-link evidence inspector on hosted `GET /`. |
| **EXT-04** | Replay previous forecast with frozen inputs and show how later billed values explain drift. | **Done locally (`R10`, `R15`)**: Immutable input revisions + `reconcileForecastVsBilled`. | Live CUR drift replay against historical snapshots. |
| **EXT-05** | Cover Bedrock, NAT/egress, RDS, API throttles, and logs with explicit action eligibility. | **Done locally (`R15`)**: `evaluateExtendedServiceIncident` + 12-meter catalog. | Live AWS SDK collectors for these services (frozen out of Dec 18–20 scope; S03 labeled fixture-based). |
| **EXT-06** | Regional collectors and optional chat notifications; prove regional isolation & authenticated flow. | **Done locally (`R06`, `R15`)**: Region scope checks, `CommonIncidentView` regional isolation, `buildAuthenticatedIncidentNotification` (`chat`). | Live multi-region deployment & chat webhook delivery. |

---

## 5. AWS Validation Register (`V1`–`V16`)

| ID | Original Validation Gate | Current Status | Pending Action |
|---|---|---|---|
| **V1** | Fresh deployment on actual Free-plan account; record plan, permissions, unavailable services. | **Partial live**: Free-plan `$140` verified; EC2/CW/ALB/ASG/Price List work; Bedrock `NOT_AUTHORIZED`; Lambda quota `10`. | Deploy `s02-deploy-app.ts` live and record full S02 run. |
| **V2** | Direct EC2 state changes & CloudTrail latency; measure delivery & processing separately. | **Live-verified (`R14`)**: 4 real EC2 events at `4s, 1s, 0s, 0s`. | Include `R14` latency in video & `claims-ledger.md`. |
| **V3** | Verify Bedrock model access, dimensions, attribution, fallback. | **Live-probed**: Nova Micro `NOT_AUTHORIZED` / `Operation not allowed`; deterministic fallback active. | 30m check on alternate Nova/Titan `us.` profile ID; otherwise ship with LLM off & fallback declared. |
| **V4** | Free Tier API balance/expiry & Paid grant provenance. | **Live-verified**: Free Tier API returned `$140`, expiry `2027-03-14T18:55:57Z`. | Wire runtime read if needed; Paid grant remains owner-supplied. |
| **V5** | Cost Explorer enablement, charges, reconciliation lag. | **Cut from frozen scope** | Document as modeled/fixture-based for Dec 18–20. |
| **V6** | Pin price source/version, region, unit; validate 10 reference configs. | **Done locally + live EC2**: `R14` live Price List + 10-config `<=15%` benchmark (`R15`). | — |
| **V7** | Verify Lambda concurrency behavior & restoration when override was absent. | **Done locally**: `null`/`0`/positive tested; live quota = `10` (`1,001` `CASE_OPENED`). | Test `PutFunctionConcurrency` = `0` (Pause) on scratch Lambda in AWS. |
| **V8** | RDS stop duration & configuration limits. | **Cut from frozen scope** | Deferred post-hackathon. |
| **V9** | Scheduler cadence, regional coverage, deduplication & failover gaps. | **Done locally**: `ScheduledInvestigationRule` + `IncidentWakeLease` + `InvestigationResultRecord`. | Live scheduled execution in AWS. |
| **V10** | Cedar schema validation, packaging & cold start on target runtime. | **Done locally**: `@cedar-policy/cedar-wasm@4.16.0` + `cedar_wasm_bg.wasm` bundled & tested. | Live Lambda cold-start timing in AWS. |
| **V11** | Investigator SDK & regional model access; deterministic route. | **Done locally**: Strands SDK `1.29.0` tested; Bedrock blocked in AWS -> deterministic route ready. | — |
| **V12 / V14** | Demo account, rules, build-window git history, under-3-minute video. | **In progress**: Git history verified; student verification, check-in, and video due **Dec 20 midnight IST**. | Complete Builder Center check-in & record <3m video. |
| **V16** | CloudWatch query/log prices & monitor cost per account-day. | **Done locally**: `estimateGuardOperatingCost` (`FR-26`). | Measure actual AWS Guard cost during live S02 run. |
