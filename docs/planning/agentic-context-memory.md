# Credit Guard · Agentic Context Memory & Teammate Handover

> **Append-only context log.** Read this document before starting work and append/update verified state after completing each phase so any teammate or agent can resume immediately with full context.

---

## 1. Repository Architecture & Package Map

- **`packages/contracts`**: Shared Zod-validated contracts (`common`, `ec2`, `funding`, `incident`, `collector`, `common-view`, `response`) including `IncidentWakeLeaseSchema`, `InvestigationResultRecordSchema`, `PrivateCallbackRecordSchema`, `ApprovalOutboxRecordSchema`.
- **`services/collectors`**: Read-only AWS SDK v3 adapters (`CloudWatchClient`, `LambdaClient`, `EC2Client`, `STSClient`, `PricingClient`) wrapped in `createSdkScopeExecutor` (fail-closed region, per-client STS `GetCallerIdentity` binding, rotating credential pinning, zero sensitive field leakage).
- **`services/estimator`**: Versioned pricing (`PRICE_CATALOG_V1`, `EXTENDED_PRICE_CATALOG_V2` with 12 meters + 10-config `<=15%` calibration), Free/Paid funding forecaster (`computeFundingForecast`), Lambda & EC2 detectors, `CommonIncidentView`, `reconcileForecastVsBilled`, `formatBenchmarkCsv`, `estimateGuardOperatingCost`, `evaluateExtendedServiceIncident` (`S03 / EXT-05`), and CLI demos.
- **`services/investigator`**: `@strands-agents/sdk@1.29.0` read-only investigator (`createInvestigationSession`, `investigateIncident`, `createBedrockInvestigationModel`, `investigateIncidentWithBedrockFallback`) with bounded evidence tools and deterministic fallback.
- **`services/response`**:
  - `dynamodb-store.ts` & `aws-dynamodb-store.ts`: Conditional transactions, `OUTBOX_PENDING` timer index, `CALLBACK#*` private vault, `FUNDING#*`, `INVESTIGATION#*`, `WAKE#*`, hash-chained `AUDIT`.
  - `cedar-policy.ts`: `@cedar-policy/cedar-wasm@4.16.0` strict schema validation & authorization.
  - `executor.ts` & `workflow.ts`: Ask/dry-run defaults, `killSwitchEngaged`, Step Functions Standard ASL definition (`buildS02ApprovalStateMachineDefinition`).
  - `s02-lambda-workers.ts` & `scheduled-investigation.ts`: All 9 packaged CJS Lambda handlers (`initCallbackHandler`, `approvalEndpointHandler`, `retryOutboxDeliveryHandler`, `consumeAndLockHandler`, `executeCapHandler`, `recoverAmbiguousHandler`, `verifyFollowUpHandler`, `executeUndoHandler`, `scheduledInvestigatorHandler`) + `cedar_wasm_bg.wasm`.
  - `policy-and-notifications.ts`: Standing policy >=3 approvals + revocation (`FR-20`), timed opt-in brake (`FR-21`), unified dashboard/email/chat notifications (`FR-13 / EXT-06`).
- **`services/dashboard`**: Authenticated operator console (`createDashboardHttpServer`, `buildDemoDashboardServer`, `renderDashboardHtml`) with Cognito MFA session verification, `GET /api/state` & `GET /api/dashboard-state`, static serving of the light-mode React 18 + Vite + Tailwind CSS v4 UI (`services/dashboard/web`), 3-card KPI hero strip (SVG Credit Runway ring, Protected Workload Shield, Avoidable Impact & SQS queue health), structured dry-run diff, clickable `ev_*` evidence table, tabbed Cedar/Timeline/Hash-Chained Audit Log/Notifications, Guardrails slide-over drawer, and `Alt+A/D/U` controls.
- **`infra`**:
  - `ec2-ingestion-stack.ts` & `read-only-app.ts`: Scoped read-only EC2 S01 EventBridge ingestion stack (live-verified `R14`).
  - `s02-response-stack.ts` & `s02-deploy-app.ts`: S02 Step Functions Standard + DynamoDB + API Gateway v2 `HttpJwtAuthorizer` + Cognito `UserPool` + 9 scoped Lambda workers + EventBridge retry & investigation schedules (`CREDIT_GUARD_MUTATIONS_ENABLED="false"`).
- **`scripts`**: `install-and-verify.ps1` (one-command install/build/typecheck/test/synth with elapsed time), `teardown.ps1`, `demo-response.mjs`, `demo-investigation.mjs`.

---

## 2. Cumulative Git History (`origin/main`)

| Commit | Summary |
|---|---|
| `5414041` | 98-test checkpoint: funding fixes, EC2 ingestion, S02 response store/workflow, Strands investigator, demos |
| `07d6a15` / `a68efe0` | Live AWS EC2 S01 pilot (`R14`) & evidence log updates |
| `c7301f7` | Preserved byte-identical `docs/planning/Credit Guard Project Bible (AWS Winter Hacks 2026).md` |
| `fb8ace0` | Recorded AWS access results and next implementation review |
| `4e16378` | Hardened S02 workers, API Gateway JWT authorizer, Cognito MFA mapping, authoritative outbox recovery, scheduled Strands investigator, wake leases, and `s02-deploy-app.ts` |
| `15c9927` | Added `@credit-guard/dashboard` authenticated HTTP server & UI tests |
| `abc40ae` | Added 12-meter catalog, calibration, reconciliation, CSV, Guard cost, S03/EXT-05, standing policy, timed brake, notifications, and `R15` register updates |
| `fa2ea07` | Added `pnpm start:dashboard`, `scripts/install-and-verify.ps1`, and `docs/planning/agentic-context-memory.md` |
| `c85d9c0` | Completed `FR-01 / FR-25` local console (policies, audit history, regions, contact, 390px/keyboard), `scripts/teardown.ps1`, `vitest` Windows `fileParallelism: false`, and handover memory |

---

## 3. Live AWS Environment & Constraints (Preserve!)

- **Account/Region**: `us-east-1`, Free-plan credits **USD 140** remaining (up from `USD 100` initial observed in `aws-pilot.md` after `+USD 40` Free-plan activity credit earned between checks), expiry `2027-03-14T18:55:57Z`. Hard USD 5 testing ceiling.
- **Verified Live Access**: EC2, EventBridge, AWS Price List (`R14`: 4 redacted events, `USD 0.011276712329/hr`), CloudWatch dashboards/alarms, Auto Scaling, Load Balancers, Free Tier API.
- **Pending AWS Support / Quotas**:
  - Regional Lambda concurrency quota = `10` (`CASE_OPENED` for `1,001`). Do NOT assume positive cap until applied quota updates; keep `CREDIT_GUARD_MUTATIONS_ENABLED="false"`.
  - Bedrock Nova Micro: `NOT_AUTHORIZED` / `Operation not allowed` in `us-east-1` despite scoped IAM; keep deterministic fallback enabled.
- **Safety Rules**: Never store secrets, real 12-digit account IDs, or raw logs in tracked files; never enable mutations or run live AWS mutations without explicit human/Codex target authorization.

---

## 4. Verification Log

- **`R17` (Dec 18, 2026)**:
  - `pnpm install:verify` (`scripts/install-and-verify.ps1 -Offline`): **passed in 70.6s** (`19/19` test files, `110/110` tests, offline CDK synths, all 6 demos, `git diff --check`).
  - Frozen scope & safety rules added to `AGENTS.md`: HS256 blocked in deployed Lambda runtime, single allow-listed ARN + expiring `CREDIT_GUARD_MUTATIONS_ARMED_UNTIL_UTC`, SNS email notification publisher, and `docs/planning/claims-ledger.md` (`LIVE-MEASURED` / `FIXTURE` / `MODELED`).
  - Consolidated status matrix created at [docs/planning/full-status-matrix.md](full-status-matrix.md) covering `S01–S05`, `A01–A09`, `FR-01–FR-26`, `EXT-01–EXT-06`, and `V1–V16`.
- **`R18` (Dec 18, 2026)**:
  - Added light-mode React 18 + Vite + Tailwind CSS v4 + Lucide frontend in `services/dashboard/web` (`@credit-guard/dashboard-web`), wired into `services/dashboard/src/server.ts` (`GET /` serves `web/dist` when built while preserving `renderDashboardHtml`, plus `GET /api/state`, `GET /api/dashboard-state`, CORS headers, and `/assets/*` traversal guard) and `services/dashboard/src/cli.ts` (populated `protectedWorkloads` with `$45.00` live reserve, `cedarPolicyText`, `revisions`, `auditHistory`, `investigation`, `earnedAutonomy`, `paidForecast`, and local demo `Approve -> PHASE#undo -> Verified Undo` state machine transitions).
  - Verified with `pnpm build`, `pnpm typecheck`, `pnpm test` (`19/19` test files, `111/111` tests), both offline CDK synths, and `git diff --check`. Committed as `30928a2`.
- **`R19` (Dec 19, 2026 · Latest · Uncommitted for Codex Review)**:
  - Addressed all release blockers (Findings 1–8) and evidence/accuracy items (P1.1–P1.4) from `docs/planning/review-30928a2.md` in the uncommitted working tree (no commits, no pushes, no AWS calls/deployments):
    - **Finding 3 (P0.1a)**: Paginated `GetExecutionHistory` correlation (`inspectCallbackDeliveryStatus` + `wasCallbackAlreadyAccepted`) scoped to latest `TaskStateEntered` window; distinguishes `delivered`/`rejected`/`timed-out`/`aborted`/`pending`/`unknown`; requires conditional consume + outbox mark before incrementing `reconciledCount`.
    - **Finding 4 (P0.1b)**: Added optional `boundProposal` / `boundUndoRequest` on `ApprovalOutboxRecordSchema` (atomically persisted on approve/undo); unified `serializeStepFunctionsCallbackPayload` shared by initial and retry paths; rejects missing `actor` or digest mismatch; verified restoration of `null`, `0`, and `5`.
    - **Finding 5 (P0.2)**: Added `isMutationArmingWindowValid` requiring exact target ARN, valid `mutationsArmedAtUtc` and `mutationsArmedUntilUtc`, max 60-minute lifetime, `armedAt <= now < armedUntil`, and `globalPause` always enforced on undo.
    - **Finding 8 (P0.3)**: Expanded `ProposalLifecycleStatus` to separate delivery-pending, dispatched, verified-applied, held, failed, undo-delivery-pending, undo-dispatched, undo-verified, and undo-conflict; removed premature `Undo Verified` claims and premature `cleanApprovals` increments from `cli.ts` and `IncidentWorkspace.tsx`.
    - **Finding 2 (P0.4)**: Split `SendStepFunctionsTaskCallbacks` (`SendTaskSuccess`/`SendTaskFailure`, `Resource: '*'`) from `ReadScopedStepFunctionsExecutionHistory` (scoped to workflow ARNs); added `PRICE#*`/`FUNDING#*` to `ControlPlanePolicyAdminRole`, `TELEMETRY#*` write + scoped `states:StartExecution` to `InvestigatorReadOnlyRole`, `CREDIT_GUARD_MUTATIONS_ARMED_AT_UTC`, `CREDIT_GUARD_STATE_MACHINE_ARN`, and `CREDIT_GUARD_SQS_BASE_URL`.
    - **Finding 1 (P0.5/P0.6)**: Added `services/response/src/config-bootstrap.ts` (`bootstrapLiveConfigurationSnapshot`, `evaluateLiveReadiness`) and deduplicated `StartExecution` handoff (`StepFunctionsExecutionStarter`, `createAwsSdkStepFunctionsExecutionStarter`, `WAKE#` handoff tracking with `ExecutionAlreadyExists` safety and crash recovery).
    - **Finding 6 (P0.7)**: Added operation-scoped pre-action baseline methods (`putPreActionTelemetryBaseline`, `getPreActionTelemetryBaseline`, `getLatestLiveTelemetrySampleBefore`), `persistTelemetrySample: false` on post-action follow-ups, and left missing SQS data as `missing`.
    - **Finding 7 (P0.8)**: Hardened `services/dashboard/src/server.ts` with mandatory Bearer JWT + MFA + role/scope verification on `/api/state`, `/api/dashboard-state`, `/api/onboarding`, `/api/session`, `/api/session/sign-out`, and `/v1/approvals`; removed wildcard CORS (loopback/explicit allow-list); isolated state per `${accountAlias}::${subjectId}`; revoked signed-out `jti`; added non-sensitive `GET /api/public-config`; updated React `App.tsx` and `GuardrailsDrawer.tsx`.
    - **P1.1–P1.4**: Removed HeroStrip hardcoded `$140`/`72%`/`28%`/`100`/`$45` defaults; updated `catalog-and-reconciliation.ts` to compute modeled USD from versioned catalog rates against archived usage fixtures (perturbation tested), price protected workloads independently, and return `unsupported-rate` across missing regions; derived standing-policy eligibility from consecutive verified scoped audit entries; separated `publishLatencyMs` vs `measuredReceiptDelayMs: null` + added `operatorEmail` in `s02-deploy-app.ts`; pinned repo root and added STS identity + resource preview + `-ConfirmDestroy`/`-DryRun` guards in `scripts/install-and-verify.ps1` and `scripts/teardown.ps1`.
  - Verification: `pnpm build` (0), `pnpm typecheck` (0), `pnpm test` (**20/20 files, 121/121 tests**, including new `tests/scenarios/review-30928a2-regressions.test.ts` transitioning 6/6 red -> 10/10 green), all 6 demos (0), all 3 offline CDK synths (0 after transient Windows `%TEMP%` `EPERM: rename` rerun), `git diff --check` (0).
  - Remaining dependencies: Codex review sign-off on uncommitted diff; real AWS deployment verification (live `CALLBACK#*` deny, Cognito Hosted UI MFA claim forwarding, live SQS/CloudWatch pre/post windows, SNS receipt delay, `PutFunctionConcurrency(0)` vs SQS trigger disable, and Bedrock authorization status); `@aws-sdk/client-sns` runtime binding when online install is authorized.
- **`R20` (Dec 19, 2026 · Latest · Uncommitted for Codex Review)**:
  - Completed all four integration gates from `docs/planning/r19-integration-review.md` while preserving Codex's `@aws-sdk/client-sns` adapter (`services/response/src/sns-client.ts`, `tests/scenarios/sns-runtime.test.ts`) and `scripts/s02-preflight.*`:
    - **Gate 1 (Executable Bootstrap CLI + Trusted `dryRun`)**: Added canonical read-back verification and operator-claim validation in `services/response/src/config-bootstrap.ts`; added `services/response/src/bootstrap-cli.ts` (`pnpm bootstrap:s02`) supporting `--config`, `--dry-run`, and `--verify-only`; derived `effectiveDryRun` from fresh trusted `controlState` inside `scheduledInvestigatorHandler` and fixed `evaluateReadOnlyLambdaIncident` (`services/estimator/src/incident-entry.ts`) + `scheduled-investigation.ts` so `dryRun` actually flows through (previously ignored).
    - **Gate 2 (Crash-Safe Handoff & Notification Recovery)**: Extended `ExecutionHandoffRecord` (`notificationStatus`, `inputDigest`, `notificationLastError`) and added `updateExecutionHandoffNotification` in `dynamodb-store.ts` & `aws-dynamodb-store.ts`; persisted handoff BEFORE SNS dispatch without swallowing errors; added `describeExecutionInput` (`DescribeExecutionCommand`) verification on `ExecutionAlreadyExists` (fails closed on mismatch); retried `RETRY_PENDING` notifications independently without restarting Step Functions; added `'investigation-recorded'` to `ResponseOutcomeSchema` so investigations without resource actions never audit as `'executed-verified'`.
    - **Gate 3 (CloudWatch SQS Age Metric)**: Updated `services/response/src/production-telemetry.ts` to query CloudWatch `AWS/SQS:ApproximateAgeOfOldestMessage` (`Maximum` over the settled window, `QueueName` dimension) when SQS `GetQueueAttributes` omits age; preserves `missing` (never fabricates `0`).
    - **Gate 4 (Durable Authenticated Dashboard Data Path & Browser Link)**: Added `services/dashboard/src/durable-state-provider.ts` (`createDurableDashboardStateProvider`) loading durable incident revisions, investigation results, execution handoffs/snapshots, trusted controls, funding, and hash-chained audits (with `deriveConsecutiveVerifiedApprovals` and account-scope checks); wired `stateProvider` + `?incidentId=` into `services/dashboard/src/server.ts` and `App.tsx`; updated `buildAuthenticatedIncidentNotification` to prefer browser GET-navigable `dashboardBaseUrl` (`CREDIT_GUARD_DASHBOARD_URL`) while keeping POST-only `/v1/approvals` separate.
  - Combined verification: `pnpm build` (0), `pnpm typecheck` (0), `pnpm test` (**22/22 files, 128/128 tests**, including `sns-runtime.test.ts` 2/2, `review-30928a2-regressions.test.ts` 10/10, and `r19-integration-gates.test.ts` 5/5), `node --test scripts/s02-preflight.test.mjs` (**13/13 passed**), all 6 demos (0), all 3 offline CDK synths (0), `git diff --check` (0).
  - Next live AWS dependencies (separate human authorization required): review pilot target via `scripts/s02-preflight.mjs`, deploy `s02-deploy-app.ts` with disarmed defaults, run `pnpm bootstrap:s02 --config <private-config> --verify-only` then apply, confirm Cognito MFA sign-in claims, confirm SNS email subscription + measure receipt delay, prove `CALLBACK#*` `AccessDenied`, execute one controlled authorized S02 action/verify/undo cycle, and run `scripts/teardown.ps1`.
- **`R21` (Dec 19, 2026 · Latest · Uncommitted for Codex Review)**:
  - Completed Assignments 1–5 from `docs/planning/r20-pillar-review.md` while preserving all Codex edits (`durable-state-provider.ts` financial snapshot/forecast/ARN/protection fixes, `sns-client.ts`, `sns-runtime.test.ts`, `s02-preflight.*`, `r20-pillar-review.md`, `handoff.md`, `AGENTS.md`, Project Bible):
    - **Assignment 1 (Live Dashboard Launcher, Cognito Sign-In & Incident Discovery)**: Added `services/dashboard/src/live-cli.ts` (`pnpm start:dashboard:live`), exported from `services/dashboard/src/index.ts`; added authenticated `GET /api/incidents` and optional `cognitoDomain` / `cognitoRedirectUri` on `GET /api/public-config` in `services/dashboard/src/server.ts`; added Cognito Hosted UI link in `SignInModal.tsx` (note: uses `response_type=token` implicit link as interim UI; upgrade to Authorization Code + PKCE recommended before public hosting); added incident selector dropdown + auto-selection in `App.tsx`; passed `dashboardBaseUrl` -> `CREDIT_GUARD_DASHBOARD_URL` through `infra/src/s02-deploy-app.ts` and `infra/src/s02-response-stack.ts`.
    - **Assignment 2 (Action-Specific Durable `UndoRequest` & Truthful Undo State)**: Added `listLatestIncidentRevisions` (`INCIDENT#INDEX#<target>`) and derived digest-validated `UndoRequest` in `durable-state-provider.ts` strictly from durable `VERIFIED_APPLIED` execute operation + target lock + trusted MFA actor + active controls; tightened `undo-verified` mapping to require `phase === 'undo' && verificationState === 'verified-applied'`; removed `'exec-dashboard-demo-1'` fallback in `IncidentWorkspace.tsx`.
    - **Assignment 3 (Canonical Digest Recovery & Stranded-Notification Prevention)**: Checked full canonical `sha256Hex(canonicalJson(parsedActual)) === inputDigest` on `ExecutionAlreadyExists` in `scheduled-investigation.ts`; added scoped `states:DescribeExecution` (`InvestigatorDescribeScopedExecution`) in `infra/src/s02-response-stack.ts`; added `WAKE#NOTIFY_PENDING` index (`listPendingInvestigationNotifications`) in `dynamodb-store.ts` & `aws-dynamodb-store.ts` and top-of-sweep retry drain in `scheduled-investigation.ts` so changing incident signatures cannot strand retries; tagged SNS payload with `deliverySemantics: 'standard-sns-at-least-once'` in `policy-and-notifications.ts`.
    - **Assignment 4 (Bootstrap `--dry-run` Validation & Disabled Schedule Default)**: Extracted `validateBootstrapConfiguration` in `config-bootstrap.ts` and called it inside `bootstrap-cli.ts --dry-run`; defaulted `investigationScheduleEnabled` to `false` (`ScheduledInvestigationRule` `DISABLED`) in `infra/src/s02-response-stack.ts` & `s02-deploy-app.ts` until verified bootstrap finishes; preserved Codex's honest missing-data / unverified-protection UI fields.
    - **Assignment 5 (Live Pilot Runbook & Updated AWS State)**: Created `docs/planning/s02-live-pilot-runbook.md` reflecting Codex's Dec 19 read-only AWS observations in `us-east-1`: regional Lambda concurrency quota **`400`** (`400` unreserved, up from `10`) and Bedrock `amazon.nova-micro-v1:0` **`AUTHORIZED`** (direct `Converse` probe succeeded in `281 ms`, 4 input / 8 output tokens; deployed investigator role & Strands tool loop still require live verification).
  - Verification: `pnpm build` (0, run prior to final test-only regex fix in `tests/scenarios/r20-pillar-readiness.test.ts`), `pnpm typecheck` (0), `pnpm test` (**23/23 files, 131/131 tests**, including `r20-pillar-readiness.test.ts` **3/3** verifying both `BootstrapScopeMismatch` and `BootstrapActorRoleInvalid` on `--dry-run`), `node --test scripts/s02-preflight.test.mjs` (**13/13**), all 6 demos (0), all 3 offline CDK synths (0), `git diff --check` (0).
  - Next live AWS dependency (explicit human authorization required): follow `docs/planning/s02-live-pilot-runbook.md` (preflight -> disarmed deploy -> bootstrap `--dry-run`/`--verify-only`/apply -> `CALLBACK#*` `AccessDenied` + SNS email receipt + Cognito MFA claims -> single bounded authorized S02 cycle -> disarm & teardown).

---

## 5. Remaining Implementation Queue (Frozen Scope Dec 18–20)

1. **Today (Live AWS with Human/Codex Authorization)**: Pause test (`PutFunctionConcurrency` = 0 on scratch Lambda), S02 live run (Pause with Undo / SQS disable, single allow-listed ARN armed for ~60m then disarmed), live `CALLBACK#*` AccessDenied negative proof, SNS email confirmation + delivery delay, Builder Center check-in.
2. **Dec 19**: Complete `claims-ledger.md` with live S02 measurements, clean-checkout `README.md`, hosted `GET /` (only after live S02 works), record and rehearse under-3-minute demo video (including protected livestream beat, hiding account ID/email/local paths).
3. **Dec 20**: Buffer and final submission.

---

## 6. Claude Code takeover checkpoint (Dec 20, ~04:00 IST)

- Owner handed supervision from Codex to Claude Code on Dec 20 00:43 IST. All live work below was owner-approved in thread, disarmed (mutations OFF, schedule DISABLED, dry-run ON).
- Live fixes found only in AWS: deployed target was the default name (resynth with the real pilot target); workers OOM at 128 MB with no logs (512 MB + per-worker log groups); scheduled investigator never collected the SQS queue snapshot the detector requires (`collectLiveQueueSnapshot`); real Step Functions task tokens exceed 256 chars (`StepFunctionsTaskTokenSchema`, max 2048); Nova Micro chose `monitor` over an open proposal (system prompt clarified; now `review-existing-proposal`).
- New, uncommitted for owner review: `scripts/deploy-s02.mjs` (FR-01, ~120 s disarmed redeploy), `services/response/src/guard-operating-cost.ts` + `guard-cost-cli.ts` + dashboard tab (FR-26, live), `services/response/src/intent-guardrails.ts` + `/api/intent-guardrails` + drawer controls (FR-02/17, conservative-only), HeroStrip horizon text fix.
- Evidence: claims-ledger rows I3, R11a, R11b, R14, R15, A4, A7, A8; evidence-log R22. 31 files / 160 tests pass.
- Next (needs owner at 10:00 IST): fresh burst; owner clicks Approve on the dry-run proposal to show the Cedar refusal; owner's typed go-ahead to arm one ARN for <= 60 min for live Pause -> verify -> Undo -> verify -> disarm; live guardrail write demo; video; teardown (both stacks, manual stage + email subscription, private bucket, probe logs; admin removes the two temporary deployer policies).

---

## 7. Production agent checkpoint (Dec 20, ~15:30 IST)

- Owner unfroze scope on Dec 20 (see AGENTS.md "Owner decision"): fleet discovery, EC2 forgotten-instance Stop/Start with Undo, installs on other accounts. Admin profile used only on Credit Guard stacks and Credit Guard–tagged test resources.
- Live and verified (claims ledger E1–E5, P1, P5, R12, D11; evidence log R23, R24): idle EC2 stop/undo with MFA; scheduled Lambda spike detection in 4 m 15 s; live Lambda pause to 0 and exact undo; live Free-plan credit read on every sweep.
- Bugs found only live and fixed with tests: rolling window never proposed a spike from idle (aligned 5-minute bucket); setup wrote `setup-ask-v1` so the executor refused real approvals (A04); dashboard never enabled Undo because cloud workers do not advance the execution snapshot (derive from approval + operation records); EC2 cooldown reset by Undo's new LaunchTime; redeploys switched the schedule off.
- Current live state: both stacks deployed, mutations disarmed (read back), trusted control dry-run ON, 5-minute schedule ENABLED, EC2 state rule ENABLED, demo t3.micro running (terminate at teardown). Dashboard: `node scripts/start-live-dashboard.mjs --profile credit-guard-deployer`.
- Teammate path: README "Install on your AWS account" (`setup-guard.mjs`, `start-live-dashboard.mjs`, `arm-s02.mjs --alias`, `uninstall-guard.mjs`). Not yet run on a second account (P6).
- Known gaps: cloud workers still do not update the execution snapshot (dashboard derives around it); one-open-proposal gate holds until expiry after a decline; Phase 5 informational detectors (NAT, Logs, API Gateway) not built; Paid-plan path not exercised live.

## 8. Finish-line checkpoint (Dec 20, ~16:10 IST)

- Codex reviews (12:48 and 15:32 IST) were addressed by the finish-line plan: fresh Lambda tag gate at execution (claims P7), stated coverage limits (P8), cost against the USD 5 cap (P9), install defaults (schedule on, `--no-schedule` to opt out), two-path architecture section (Lambda = Strands + Step Functions; EC2 = deterministic + DynamoDB case + Cedar re-check), capability register rows refreshed to R23/R24/R25.
- Live deploy lesson (R25): CloudFormation could not resolve `GetAtt Arn` on the EC2 state rule after worker code changed and rolled back twice; the invoke permission now uses the literal rule ARN (`ec2-response-iam.test.ts`).
- Teammate kit: `docs/planning/teammate-install-checklist.md` + `scripts/send-demo-burst.mjs` (bounded burst to Credit Guard's own demo queue).
- Live state: disarmed, dry-run on, 5-minute schedule enabled, no EC2 running. Recording session planned ~19:30 IST; a fresh tagged t3.micro is to be launched ~18:45 IST so its idle proposal lands by ~19:20 IST.
- Run tests with `TEMP`/`TMP` on `D:\cg-tmp`: parallel CDK synths under the default Windows temp folder hit an EPERM rename flake.
- Hosted console (P10, R26): `scripts/deploy-console.mjs` deploys `CreditGuardConsole-<alias>` (read-only Lambda + Function URL running the same dashboard server via `services/dashboard/src/lambda-host.ts`); `deploy-s02.mjs` reads `console-outputs.json` and keeps the hosted origin in the Cognito callbacks on every redeploy. Deploy the console with the admin profile (the scoped deployer policy does not cover it). Operator MFA sign-in on the hosted URL still to be recorded.


Dec 20 · R27 · Hosted parity and S02 safety. Claude deployed both stacks and the ten-handler script correction reached main in 6d62dc1. Codex updated the existing response stack only (106 s). All ten AWS worker digests match the tested ZIP, Lambda and EC2 writes disarmed, bootstrap ready, dry-run true, five-minute schedule enabled, SNS confirmed. Hosted shell 200, unsigned incidents and approval API 401, foreign origin 403. No workload action, new stack or test burst. Incremental cost unmeasured, within the existing USD 5 authorization scope. Build, typecheck, 43 files / 232 tests, 15 Node preflight and release tests, and offline synth passed. The live tag gate now requires opt-in for Undo too. Removal while paused requires manual review. See [hosted parity](hosted-parity.md) and [recording run sheet](demo-script.md).

Dec 20 · R28 · [Hosted review](hosted-parity.md#r28-hosted-review). Owner screenshots show $0.0202 estimated list cost over 24 h and $0.62/month projected. Earlier read-only DynamoDB verification confirmed two overlapping protected windows through 22:27:53 IST, despite the empty summary. Preserve protection during the 21:15 recording. Claude should start with the [handoff](handoff.md). Documentation only. No new AWS calls, spend, deployment or runtime tests in this update.

## R29 teammate IAM handoff
Start at packages/cli/README.md. Generate with iam --account ACCOUNT --with-demo-workload. Admin creates three managed policies and attaches only Deploy and Services plus AWS SignInLocalDevelopmentAccess to the dedicated login user. Fresh setup needs --scoped-iam and matching demo and alias options. All stack roles are bounded, including on upgrade. This install cannot pause Lambda or stop/start EC2. No change to existing pilot. node --test packages/cli/test/iam.test.mjs and node packages/cli/test/smoke.mjs STAGE passed. Next verify in an isolated account, recording only the failing action and redacted resource on denial.

## R30 CLI complete and Bedrock spend detector (Dec 20, ~20:20 IST)
Commits ce3f721 (npm CLI: `iam --apply/--remove`, `demo status|burst|live|safe`, opt-in-only boundary) and 3299a28 (alert-only Bedrock token-spend sweep, `/api/bedrock`, console panel, burst script). Both deployed to s02-pilot, disarmed, dry-run on, schedule enabled. Live Bedrock alert 14:37:43 UTC at 65.53× baseline. Teammate path is npm-only per teammate-install-checklist.md. Evidence: evidence-log R30, claims ledger B1–B3 and C1–C3.
