# Credit Guard · remaining product work and release gates

This checkpoint follows the five published commits through 5414041 and the first round of cloud-worker review. Track acceptance evidence in the [capability register](capabilities.md), [evidence log](evidence-log.md), and [AWS pilot](aws-pilot.md).

## What already works

- Shared observation, funding, intent, proposal, approval, operation and audit contracts.
- EC2 lifecycle inventory and forgotten-resource detector, Lambda CloudWatch collection and spike detector, versioned estimates, protected work, coverage and common incident view.
- Free-plan expiry and runway, Paid-plan budget and credit-grant projections with corrected eligibility and cutoff calculations.
- Deterministic investigation and the actual Strands SDK tool loop with a scripted model, evidence grounding and model failure fallback.
- Local response simulator and AWS SDK-backed DynamoDB adapter with conditional operation reservation, callback outbox records, exact undo, and audit chain. AWS persistence and the actual Step Functions worker flow require live verification.
- A scoped read-only EC2 deployment path with non-synthetic regional Price List inputs and pre-published Lambda bundle. The live pilot uses a dedicated IAM identity and separate read-only worker role.

## Priority order for the remaining implementation

| Priority | Deliverable | Requirements | Acceptance evidence |
| --- | --- | --- | --- |
| 1 | Completed scoped S01 pilot; repeat and extend coverage for production | FR-01/03/04, S01 | Real EventBridge event, packaged handler reads actual EC2 inventory, versioned prices, separate timestamps and redacted output |
| 2 | Fix cloud response workers | FR-14–16/18/19/22/23, A01–09 | Authenticated requests, private durable callback delivery, correct ASL inputs/outputs, supported Cedar engine, actual post-action telemetry, safe deny and resume paths |
| 3 | Connect live collectors and investigation | FR-05/06/07/10/11 | Scheduled reads, scoped live inventory and usage, persisted incident and evidence revisions, deduplicated wakes, bounded Strands tools and live Bedrock or explicitly declared fallback |
| 4 | Build operator dashboard and onboarding | FR-02/08/12/13/17/25, EXT-01/03 | Onboard account mode, show balance/expiry and budget, timestamped evidence, protection windows, preview, authenticated approve/decline/undo, mobile and keyboard support |
| 5 | Prove live durable response | FR-14–16/19/22, S02 | Authorized bounded workload, cap or eligible alternative depending on account quota, protected denial, persisted approval, one effective action, independent verification and undo |
| 6 | Extend detection and action coverage | FR-04/05/06/07, S03, EXT-05/06 | Bedrock token attribution, NAT/egress, logs, RDS and API throttling with explicit prices, user intent and safe catalog eligibility. Add regional isolation |
| 7 | Funding reconciliation and advanced policy | FR-09/20/21/26, EXT-02/04 | Live funding adapter, reconciliation, versioned replays, explicit narrow standing permission, revocation, opt-in timed brake, measured operating cost |
| 8 | Submission proof and installation | FR-01/24/25/26 | Repeatable setup, reachable app, clean checkout, test report, redacted measured evidence, teardown and three-minute video |

## Ownership and release criteria

- Codex owns review, the live test, its IAM provisioning and cleanup, and independent reproduction of acceptance checks.
- Antigravity owns the S02 worker corrections in the active handoff. Its new response diff remains uncommitted until review.
- Experience work can proceed against the common contracts in parallel. Mark fixture-backed views clearly, and keep real action controls disabled until the authenticated endpoint is reviewed.
- The Free account's observed regional Lambda quota is 10. Request an increase if suitable or choose a separately evaluated containment action for this account. A positive reserved-concurrency cap cannot currently be used. Do not weaken IAM, approval or recovery rules to force a demonstration.
- Test evidence and measured savings are distinct. Use actual observed data in production and keep synthetic scenarios for tests. Do not present modeled estimates as invoices or verified workload recovery.
