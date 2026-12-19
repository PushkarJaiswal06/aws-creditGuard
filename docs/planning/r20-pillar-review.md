# R20 pillar review and next assignments

Antigravity added the executable bootstrap, handoff recovery, SQS age collection and durable dashboard provider. These improve the scheduled workflow. Local acceptance is a separate milestone from live AWS proof.

## Independently observed AWS progress

December 19 IST, us-east-1, dedicated pilot profile. Lambda GetAccountSettings returned regional concurrency 400 and unreserved concurrency 400. The previous quota-10 constraint has changed. Bedrock GetFoundationModelAvailability for amazon.nova-micro-v1:0 returned AUTHORIZED, with region, agreement and entitlement AVAILABLE. A single Converse probe succeeded with four input tokens, eight output tokens, stopReason max_tokens and service-reported latency 281 ms. This establishes direct model invocation under the pilot identity. The deployed investigator's execution-role and Strands tool loop still require verification. No response mutation or resource deployment was performed.

Independent R20 verification passed build, typecheck and all 128 tests in 22 files. The five integration-gate tests and typecheck passed again after the durable snapshot change. Standard SNS receipt, full live workflow and fresh setup remain open.

| Pillar | Current coverage | Next acceptance |
| --- | --- | --- |
| Account setup and funding | Bootstrap CLI and read-back, Free/Paid forecasts | Real scoped configuration from current account and pricing sources, operator setup, refresh and expiry |
| Detection and estimation | EC2 lifecycle live pilot, Lambda metrics and spike detection locally | Scheduled live metrics on one dedicated rehearsal, guard cost and honest coverage |
| Investigator and memory | Strands tools, deterministic fallback, revision and handoff persistence | Actual model-access check, duplicate delivery and runtime evidence; preserve fallback provenance |
| Approval, policy and recovery | Standard ASL workers, Cedar, callback recovery and undo tests | Live scoped approval, protected refusal, safe arming, read-back, explicit undo and conflict handling |
| Operator UI and notification | React, provider interface, SNS SDK publisher | Working authenticated live launcher, real incident discovery, approval and undo actions, operator receipt |
| Packaging and evidence | Offline build, synth and prior read-only cloud proof | Fresh install, scoped deploy, run inventory, cost and teardown evidence |
| Broader service coverage | S03 and extended service fixtures | Source live telemetry and rates for each service with separate action eligibility checks after core proof |

## Codex code ownership

Persist the complete incident and funding forecast in the durable revision. The dashboard should use the stored financial objects and display missing data for old revisions. Display protection intent without claiming an observed refusal. Use the full execution ARN as the runtime correlation ID. Retain compatibility with older revision records. A targeted test compares the dashboard's actual cost and forecast values with the scheduled assessment rather than a placeholder.

## Antigravity's next assignment

1. Wire a real dashboard launch path to the scoped DynamoDB provider. Add the missing Cognito sign-in flow (including managed login domain or explicitly chosen SRP flow), trusted actor provisioning and browser access. Supply CREDIT_GUARD_DASHBOARD_URL from deployment configuration. Discover/select incidents without requiring a manually copied ID. The provider currently has no production caller. Exercise a distinct live and local-demo startup.
2. The durable view currently sets undoRequest to null. Implement a validated action-specific undo request from the original durable operation and current authorization, with exact digest, expiry and target. Wire live approval and undo routes to the actual execution ARN. Derive status from durable read-back and verification rather than callback registration. Regression-test decline, pending approval, verified applied, undo conflict and verified restoration from the actual worker records.
3. Tighten recovered execution verification by comparing the full canonical input digest, requiring DescribeExecution permission on the scoped investigator role, and refusing ambiguous recovery. Persist a notification retry record independent of the latest sweep so a changing incident signature cannot strand a pending notification. Standard SNS delivery is at least once; show possible duplicates explicitly and deduplicate at the consumer when supported.
4. Make the bootstrap dry-run validate all cross-record scope checks and actor validity before reporting success. Keep scheduled collection disabled or readiness-gated until verified configuration exists. Prevent live UI from inheriting demo reserves, prices, forecasts or false protection proof. Codex owns the incident/forecast snapshot change; coordinate before editing the same files.
5. Complete the bounded live pilot preparation, capability/evidence register update and release runbook. Verify the actual dedicated IAM profile, quota and available model before arming. Preserve the existing configuration and cost constraints. Hold mutation until explicit authorization and the real safety prerequisites pass.

Run build, typecheck, all tests, six demos and both stack synth paths. Leave this implementation diff uncommitted for review. Report the exact evidence for each pillar.
