# Read-Only EventBridge EC2 Ingestion Entry Point, Handler Route & CDK Permissions

This document covers the Dec 17 carryover ingestion path connecting authorized AWS EventBridge `EC2 Instance State-change Notification` signals into scoped priced EC2 inventory and the Common Incident Board, paired with an explicitly synthetic seeded Lambda (`S02`) baseline comparison.

## End-to-End Delivery-to-Output Route

1. **EventBridge Rule (`Ec2InstanceStateChangeRule`):** Filters `aws.ec2` `EC2 Instance State-change Notification` events scoped to `expectedAwsAccountId` (`pending`, `running`, `stopping`, `stopped`, `shutting-down`, `terminated`) and routes deliveries to the read-only ingestion Lambda with SQS Dead-Letter Queue fallback (`Ec2IngestionDlq`) and bounded retries (`2`, max event age `1h`).
2. **Packaged Node.js 22 Lambda (`services/estimator/dist/lambda-ec2-ingestion/index.js`):** Bundled as self-contained CommonJS (`{"type":"commonjs"}`, `index.handler`) from [`services/estimator/src/ec2-ingestion-lambda.ts`](../services/estimator/src/ec2-ingestion-lambda.ts). On invocation, the handler validates `CREDIT_GUARD_ACCOUNT_ALIAS`, `CREDIT_GUARD_REGION`, and 12-digit `CREDIT_GUARD_EXPECTED_ACCOUNT_ID` fail-closed before reading anything, and records `arrivalAtUtc` at entry (`nowUtc()`).
3. **STS-Pinned Scoped EC2 Describe & Terminal Fallback (`createAwsSdkEc2DescribeClient`):** [`services/collectors/src/aws-runtime-adapters.ts`](../services/collectors/src/aws-runtime-adapters.ts) verifies resolved `EC2Client` region and credentials via STS `GetCallerIdentity`, derives managed-group and protection-tag signals from raw tags **before** redacting sensitive tag values, records missing `DisableApiStop` / missing EBS details honestly (`stopProtectionKnown: false`, `ebsDetailsComplete: false`, zero guessed `1 GiB` or coerced `gp3`), and captures per-volume EBS sizes and classes (`attachedEbsVolumes`).
   - **Terminal events when already gone (`terminated` / `shutting-down`):** After account, region, and STS verification succeed, the Describe adapter narrowly maps `InvalidInstanceID.NotFound` (or empty `Reservations`) from `DescribeInstances` to an absent result. For terminal states (`terminated`, `shutting-down`), [`collectEc2CreationEvents`](../services/collectors/src/ec2-event-collector.ts) returns normally with a safe redacted observation marking known scope/state/timings vs unknown attributes (`instanceType: 'unknown-instance-type'`, `rootDeviceType: 'unknown'`, `ebsDetailsComplete: false`, `stopProtectionKnown: false`, `specsWarnings`). Access denials (`AccessDenied` / `UnauthorizedOperation`) and other service errors are never swallowed.
   - **Recoverable vs. non-terminal failures & AWS retry semantics:** Missing instances on non-terminal states (`pending`, `running`, `stopping`, `stopped`) throw `RecoverableEc2DescribeError` (carrying diagnostic `retryable: true` for application inspection) rather than resolving. Independently of custom error properties, EventBridge retries failed target delivery and AWS Lambda retries asynchronous handler failures, routing exhausted failures to the SQS DLQ, while terminal absent instances resolve `statusCode: 200` so they are recorded cleanly without consuming async retries.
4. **Scoped Inventory, Measured Processing Timing & Common Board (`ingestEc2EventBridgeToCommonBoard`):** After `collectEc2CreationEvents` completes awaited AWS Describe reads, [`ingestEc2EventBridgeToCommonBoard`](../services/estimator/src/ec2-ingestion-entry.ts) captures `inventoryRecordedAtUtc` so `eventToArrivalSeconds`, `arrivalToInventorySeconds`, and `totalProcessingSeconds` reflect actual delivery and SDK latency separately; prices compute, mixed EBS volume classes (`gb-months`), and IPv4 charges; attaches the explicitly labeled synthetic `S02` replay baseline (`signalSource: 'synthetic-replay'`, `dataOrigin: 'synthetic'`, `status: 'open'`, `action: null`) excluded from real burn totals; verifies `0` raw `12`-digit account IDs, ARNs, or `i-` IDs (`assertRedactedOutput`); and captures `emittedAtUtc` when publishing the structured redacted JSON record (`credit-guard.ec2-ingestion.record.v1`) to stdout / CloudWatch Logs and the Lambda response.

## Duplication Guarantees (Single vs. Separate Invocations)

- **Within one invocation / batch:** [`collectEc2CreationEvents`](../services/collectors/src/ec2-event-collector.ts) collapses duplicates both by `sourceEventId` and by `(accountAlias, region, resourceId, state, eventAtUtc)` **before** calling `Ec2DescribeClient.describeInstance`, preventing duplicate read calls and double-counting in `duplicateEventsCollapsed`. Conflicting payloads under the same ID or transition fail closed.
- **Across separate Lambda invocations (stateless Phase 2 ingestion):** Each EventBridge delivery triggers its own read-only Lambda invocation and therefore invokes `Ec2DescribeClient` once per separate invocation (there is no cross-invocation DynamoDB dedupe store in this stack yet). All emitted identifiers (`observationId`, `inventoryId`, `incidentId`, `dedupeKey`, `evidenceId`) are deterministic over redacted scope/timestamps, so re-delivered records converge idempotently in [`buildCommonIncidentBoard`](../services/estimator/src/common-view.ts) without duplicating inventory items or inflating hourly burn. Stateful conditional DynamoDB deduplication and workflow wake locks belong to the Dec 18 response slice.

## Entry Points & Commands

- **Packaged Lambda handler:** `createEc2IngestionLambdaHandler` / `handler` in [`services/estimator/src/ec2-ingestion-lambda.ts`](../services/estimator/src/ec2-ingestion-lambda.ts), compiled and bundled to `services/estimator/dist/lambda-ec2-ingestion/index.js` by `pnpm build`.
- **Programmatic pipeline entry:** `ingestEc2EventBridgeToCommonBoard` in [`services/estimator/src/ec2-ingestion-entry.ts`](../services/estimator/src/ec2-ingestion-entry.ts).
- **Offline CLI demos & CDK synth:**
  - `pnpm demo:ingest` / `pnpm --silent demo:ingest:json` — synthetic EventBridge -> scoped EC2 inventory -> common board report.
  - `pnpm synth:infra` — offline CloudFormation synthesis for [`CreditGuardEc2IngestionStack`](../infra/src/ec2-ingestion-stack.ts).

## Least-Privilege AWS IAM Permissions (Read-Only Ingestion)

The CDK ingestion role (`Ec2ReadOnlyIngestionRole`) grants only the following permissions and explicitly **denies** EC2/Lambda/IAM mutating APIs (`ec2:StopInstances`, `ec2:StartInstances`, `ec2:TerminateInstances`, `ec2:ModifyInstanceAttribute`, `lambda:PutFunctionConcurrency`, `lambda:DeleteFunctionConcurrency`, `iam:*`):

| Action | Resource / Condition Scope | Purpose |
| --- | --- | --- |
| `ec2:DescribeInstances` | `*` conditioned on `aws:RequestedRegion` & `aws:PrincipalAccount` | Read instance type, OS, tenancy, root device type, EBS mappings, and tags |
| `ec2:DescribeVolumes` | `*` conditioned on `aws:RequestedRegion` & `aws:PrincipalAccount` | Read per-volume GiB size and volume class (`gp3`/`gp2`/`io2`/`io1`/`st1`/`sc1`/`standard`) |
| `ec2:DescribeInstanceAttribute` | `*` conditioned on `aws:RequestedRegion` & `aws:PrincipalAccount` | Read `disableApiStop` protection state cleanly (`stopProtectionKnown` flag) |
| `ec2:DescribeAddresses` | `*` conditioned on `aws:RequestedRegion` & `aws:PrincipalAccount` | Count associated Elastic IP / public IPv4 charges |
| `sts:GetCallerIdentity` | `*` conditioned on `aws:PrincipalAccount` | Verify resolved AWS SDK credentials match `expectedAwsAccountId` before reads |
| `logs:CreateLogStream`, `logs:PutLogEvents` | `/aws/lambda/credit-guard-ec2-ingest-<accountAlias>` | Emit redacted structured ingestion JSON logs |
| `sqs:SendMessage` | Ingestion SQS Dead-Letter Queue ARN | Retain failed EventBridge deliveries for inspection |

## Cleanup & Cost Guardrails

- Ingestion Lambda defaults to `CREDIT_GUARD_SYNTHETIC_MODE=false`, `CREDIT_GUARD_DRY_RUN=true`, `reservedConcurrentExecutions: 5`, and `14`-day encrypted SQS DLQ retention (`RemovalPolicy.DESTROY`).
- No live AWS deployment or read was executed during offline validation; live verification requires explicit operator credentials, authorized 12-digit account ID, region, and a dedicated tagged test resource, recorded in [evidence-log.md](planning/evidence-log.md).


## Scoped read-only deployment assembly

The live-test entry point is `infra/src/read-only-app.ts`. Build with `pnpm build`. In the authorized operator's shell set `CREDIT_GUARD_ACCOUNT_ALIAS`, `CREDIT_GUARD_EXPECTED_ACCOUNT_ID`, `CREDIT_GUARD_REGION` and `CREDIT_GUARD_ALLOWED_EC2_IDS` (comma-separated dedicated test instance IDs). Keep the values outside tracked files.

Set `CDK_OUTDIR=cdk.out/read-only` in the same shell and run `node infra/dist/read-only-app.js`. The generated cloud assembly includes the template, asset manifest and bundled Lambda code. The app requires the target list, restricts EventBridge delivery and rejects an unrelated event at the handler before creating a Describe client. It disables fixture comparisons and omits the reserved-concurrency setting for this test deployment. Account and region validation remains in the ingestion path. The Describe role still has account-and-region scoped reads because the APIs require wildcard resources.

For live assembly, set `CREDIT_GUARD_EC2_PRICE_CATALOG` to a current regional AWS Price List catalog generated by `scripts/fetch-ec2-pilot-prices.ps1`. The handler rejects non-live sources in the scoped deployment. The pilot supports publishing a private S3 bundle directly via `CREDIT_GUARD_ASSET_BUCKET`, `CREDIT_GUARD_ASSET_KEY`, and a pre-provisioned scoped role via `CREDIT_GUARD_INGESTION_ROLE_ARN`. `scripts/run-readonly-aws-pilot.ps1` performs the bounded provisioning, EventBridge observation and cleanup under the authenticated non-root profile. Review its scope and account eligibility before starting. Do not commit generated assemblies or actual resource IDs.
