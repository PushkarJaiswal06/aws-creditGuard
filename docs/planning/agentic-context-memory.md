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
- **`services/dashboard`**: Authenticated operator console (`createDashboardHttpServer`, `buildDemoDashboardServer`, `renderDashboardHtml`) with Cognito MFA session verification, onboarding (Free/Paid, regions, contact, protection), policies, incident timeline, audit history, approve/decline/undo (`Alt+A/D/U`), and 390px mobile layout.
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

---

## 3. Live AWS Environment & Constraints (Preserve!)

- **Account/Region**: `us-east-1`, Free-plan credits **USD 140** remaining, expiry `2027-03-14T18:55:57Z`. Hard USD 5 testing ceiling.
- **Verified Live Access**: EC2, EventBridge, AWS Price List (`R14`: 4 redacted events, `USD 0.011276712329/hr`), CloudWatch dashboards/alarms, Auto Scaling, Load Balancers, Free Tier API.
- **Pending AWS Support / Quotas**:
  - Regional Lambda concurrency quota = `10` (`CASE_OPENED` for `1,001`). Do NOT assume positive cap until applied quota updates; keep `CREDIT_GUARD_MUTATIONS_ENABLED="false"`.
  - Bedrock Nova Micro: `NOT_AUTHORIZED` / `Operation not allowed` in `us-east-1` despite scoped IAM; keep deterministic fallback enabled.
- **Safety Rules**: Never store secrets, real 12-digit account IDs, or raw logs in tracked files; never enable mutations or run live AWS mutations without explicit human/Codex target authorization.

---

## 4. Verification Log

- **`R16` (Dec 18, 2026 · Latest)**:
  - `pnpm install:verify` (`scripts/install-and-verify.ps1 -Offline`): **passed in 85.2s** (install + `pnpm build` + `pnpm typecheck` + `19/19` test files / `110/110` tests + offline CDK synths).
  - `vitest.config.ts` sets `fileParallelism: false` to prevent concurrent Windows `AssetStaging` `EPERM: rename` races.

---

## 5. Remaining Implementation Queue

1. **Plan 2 (`EXT-05 / EXT-06` · Next)**: Multi-region collectors & S03 Bedrock/NAT/RDS/Logs/API Gateway scoped AWS SDK adapters behind `createSdkScopeExecutor`.
2. **Plan 3 (Live AWS Deployment & Proof)**: Once AWS quota (`1,001`) and Bedrock access clear, deploy `infra/src/s02-deploy-app.ts` with Codex/human authorization, verify Cognito Hosted UI + 390px browser pass, record live S02 evidence, and run `scripts/teardown.ps1 -DestroyAwsStack`.
