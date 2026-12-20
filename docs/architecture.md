# Architecture and contracts

Proposed implementation stack: TypeScript, AWS CDK, AWS SDK v3 and a browser dashboard. Pin versions at kickoff. Deploy a single-account stack and add regional collectors explicitly. Record each account plan and supported region in the install result. Resource discovery starts read-only.

## Data flow and ownership

### Agent orchestration decision

**Accepted for the first release.** One Strands investigator uses specialized read tools. Its next question depends on the evidence. Step Functions Standard coordinates the predictable parts of an incident, including approval, retry, verification and undo. DynamoDB stores incident revisions, evidence references, decisions and operation outcomes across wakes. The independent executor authorizes each mutation. This gives the team one investigation to trace when containment succeeds but workload health deteriorates.

| Alternative | When to reopen the decision | Evidence for adoption |
| --- | --- | --- |
| LangGraph | Investigation branches frequently across human decisions and recovery checks, and maintaining those transitions has become difficult. | Replay the full incident with LangGraph as workflow owner. Demonstrate simpler transitions and correct resumption through expiry, duplicate decisions, ambiguous writes and undo conflicts. |
| Agent Squad | Independent specialists improve findings and routing between them becomes a recurring problem. | Compare one investigator, specialists with direct dispatch, and specialists with Agent Squad routing on the same incidents. Measure decision quality, routing errors, time and cost per incident. |

These are design choices pending live validation. The [system design notebook](system-design.ipynb) gives the rehearsal example and evaluation criteria.

### As built and run live (Dec 20)

One CDK stack, `CreditGuardS02ResponseStack-<alias>`, deployed by `scripts/setup-guard.mjs` (or `scripts/deploy-s02.mjs` for the pilot), runs in the operator's own account in `us-east-1`.

```text
EventBridge 5-min rule ─► Scheduled investigator Lambda (read-only role)
EventBridge EC2 running/stopped ─┘   │  live Free-plan credits (freetier:GetAccountPlanState)
                                     │  CloudWatch per target, settled 5-min bucket
          ┌──────────────────────────┴───────────────────────────┐
   Lambda fleet (≤20, x86)                                EC2 fleet (≤20 per sweep)
   deterministic spike detector                           deterministic idle/forgotten detector
   + Strands agent on Bedrock (Nova Micro, read tools)    (age, CPU, network, live Price List rate)
   incident + proposal in DynamoDB                        EC2 case in DynamoDB
   Step Functions Standard: wait for approval             SNS email
   SNS email                                              │
          │                                               │
   Console (Cognito, TOTP MFA) ─► API Gateway JWT route ─► Approval Lambda (no AWS write rights)
          │                                               │
   Step Functions callback ─► Executor Lambda            direct invoke ─► Executor Lambda
   Cedar + fresh state + live tags + arming window        Cedar + DescribeInstances re-check + arming window
   PutFunctionConcurrency(0) ─► read-back ─► follow-up    StopInstances ─► read-back stopped
   Undo: explicit, digest-bound ─► exact prior value      Undo: StartInstances ─► read-back running
```

- **Two response paths, stated plainly.** Lambda incidents use the Strands investigator plus Step Functions Standard (approval wait, settled-metric follow-up, explicit undo, ambiguous-write recovery). EC2 cases use a separate **deterministic** path: evidence and pricing are computed, the case is stored in DynamoDB, and approval invokes the executor directly. EC2 has no Strands step and no Step Functions. Both paths share Cognito MFA approval, Cedar evaluation, the arming window, the protected-tag rules and the hash-chained audit records. The Bible allows deterministic explanations; the model is optional enrichment.
- **Automatic vs approved.** Detection, investigation, pricing, incident memory and alerts run unattended on the schedule. Every write, including Undo, needs an arming window (at most 60 minutes, auto-expiring, set by `scripts/arm-s02.mjs`) and a per-proposal MFA approval. For Lambda, dry-run in the trusted control state refuses the write even when armed; EC2 Stop/Start is gated by its own separate arming window (disarmed means the approval is recorded but nothing is written).
- **Protection.** Lambda: the executor role may write only to the exact actionable ARNs. Pause and Undo both require a current credit-guard:opt-in=true tag. If removed while paused, an operator must review and restore concurrency manually. Right before each write it re-reads live tags, and `credit-guard:protected=true` or `credit-guard:opt-in=false` refuses the write (fail closed if the tags cannot be read). IAM also denies concurrency writes to protected-tagged functions and to the Guard's own functions. EC2: IAM allows Stop/Start only on instances tagged `credit-guard:opt-in=true` and denies them on `credit-guard:protected=true`. The executor re-reads the instance and refuses ASG/Spot members, instance-store roots and stop-protected instances.
- **Coverage limits.** `us-east-1`, up to 20 x86 Lambda functions per install, up to 20 EC2 instances per sweep. CloudWatch is queried per target (not yet batched). Detection latency is about 4–10 minutes, because the sweep waits for a settled 5-minute bucket.

### Building the event-driven agent

| Integration | Deliverable and acceptance check |
| --- | --- |
| Platform | Freeze Observation, Evidence, Incident, Proposal and ActionResult interfaces. A seeded incident survives a worker restart with its next question and outstanding operation intact. |
| Detection | Feed EC2 creation and Lambda usage into the same detector interface. The same burst during a protected event and an expired rehearsal yields different, evidence-backed decisions. |
| Investigation | Start with deterministic evidence gathering. Register typed, read-only tools in the Strands TypeScript investigator, use Bedrock for tool selection and explanations, and compare both routes on the same fixture. |
| Response | Use Step Functions Standard for waits, decision callbacks and verification. Test a protected denial, duplicate approval and conflicting owner edit before a scoped live action. |
| Experience | Render the incident timeline, pending decision, next observation and funding impact in both modes. Distinguish measured usage, estimated savings and confirmed workload recovery. |

For each wake, load the incident revision from DynamoDB, identify the missing evidence, and take the next authorized step. Persist the result before yielding to an event, timer or operator. The model recommends a catalog option. The executor independently derives and authorizes the AWS operation. The [notebook](system-design.ipynb) specifies the tool adapters, memory boundary and approval protocol. [Strands SDK](https://strandsagents.com/docs/api/typescript/) · [AWS callback integration](https://docs.aws.amazon.com/step-functions/latest/dg/connect-to-resource.html)

1. Collect direct EC2 state changes or management API events from an active CloudTrail trail through EventBridge. Reconcile inventory with Describe calls so pre-existing resources and late events are covered. Keep creator attribution unknown until supported by evidence. [AWS event paths](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-service-event-cloudtrail.html)
2. EventBridge Scheduler drives bounded CloudWatch sweeps. Use five-minute scans, shorter drill-down only where source resolution permits, watermarks for late data and per-service query budgets. CloudWatch batching reduces requests while pricing can still depend on metrics requested. [CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/)
3. Normalize evidence, join effective regional prices, and maintain lifecycle intervals and usage buckets in DynamoDB. Price EC2 compute while running. Account separately for residual storage and addresses. Sum Lambda duration multiplied by allocated memory per configuration interval. Use metric sums for period counters. Match token direction, model and region for Bedrock.
4. Group findings into incidents. A deterministic investigator selects evidence and action candidates. An optional model can cite evidence IDs and select from that catalog. Validate each claim. Use the deterministic explanation when evidence or model access is insufficient.
5. Expose incidents and forecasts through an authenticated API and dashboard. Email links lead to the incident view. Step Functions or an equivalent durable state machine coordinates approval, execution, verification and audit. Use conditional state transitions across retries.
6. Compare estimates against a matching Cost Explorer service, currency and time window. Reconcile gross estimates with a comparable cost basis and record discounts, credits and uncovered charges separately. Preserve both versions when later billing restates a period.

## Versioned interfaces

Platform owns the envelope and migrations. Each producer owns its payload and reviews changes with its named consumer before merge. The following are proposed fields and invariants, not executable schemas.

| Record | Producer → consumer | Required meaning |
| --- | --- | --- |
| Evidence v1 | Trusted read adapter → investigation and verification | Incident scope, immutable ID, source observation references, measured value and unit, observation window, freshness and redaction level. A recommendation may cite only evidence available in the same scope. |
| ActionResult v1 | Executor → verifier, audit and dashboard | Operation key, proposal digest, observed before/after configuration, outcome including unknown or conflict, read-back timestamp, workload health evidence and next check. Undo links to the original operation. |
| Observation v1 | Collectors → pricing and detection | Unique source and event ID, account scope, region, resource identity, meter, quantity/unit, event UTC, received UTC, source and evidence ID. Separate lifecycle transitions from additive usage. |
| Price v1 | Price catalog → estimator | Region, service, SKU, dimensions, valid interval, source, currency, rate and unit. Keep immutable version references. |
| Forecast v1 | Estimator → UI and detector | Funding mode, reference time, usage coverage and watermark, horizon, scenario, rate basis, uncertainty bounds and reasons, residual cost and assumptions. |
| Incident v1 | Detector → investigator, UI | Stable ID, scope and resource, class, first/last timestamps, status, severity, baseline, detector version, evidence refs, projected exposure and merge interval. |
| Proposal v1 | Investigator → approval and executor | Immutable target, catalog action and parameters, observed pre-state, resource/config version, expected effects, undo constraints, expiry, policy version, canonical digest. |
| Audit v1 | Workflow → audit reader | Ordered sequence per target, correlation ID, actor or policy ref, proposal digest, previous and current digest, outcome, verification evidence and UTC. Append conditionally. |
| Funding v1 | Plan adapter → estimator | Account plan, budget period, source and observation time, currency, expiry and eligibility per credit lot. Manual inputs explicitly identified. |

Use UTC instants and half-open intervals. Use decimal quantities and explicit units, avoid binary floating-point accumulation, round only when displaying money. Distinguish unknown, zero and unavailable. Namespace identifiers by account, region and service. Additive fields need backward-compatible defaults. Reject or quarantine unsupported major versions while tracking the error.

## Forecasting decisions

Free-plan runway uses available credits divided by estimated eligible hourly burn, bounded by plan expiry. With zero observed burn show the expiry and the observation coverage. With stale or partial inputs expose a range or unknown. A reported credit snapshot has its own accounting cutoff. When its overlap with estimated charges is unknown, expose the uncertainty and avoid subtracting the same usage twice. [Free Tier account plan API](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_freetier_GetAccountPlanState.html)

Paid exposure combines billed-to-date, uncovered recent estimates and projected future spend over the chosen period, less eligible credits applied once. Handle expiry within the forecast horizon. Compare with a user-set budget. Show modeled avoidable spend as the difference between baseline and action over the same horizon. Keep observed bill reductions separate. [Credit application](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/useconsolidatedbilling-credits.html)

## Reliability and observability

Deduplicate exact observations before charging usage. Recompute affected intervals for out-of-order lifecycle records. Merge duplicate incidents within the Bible's 30-minute window by account, region, resource and class. Reopen on a materially new signal after closure. Use conditional writes and retryable delivery for notifications. Dead-letter failed ingestion, expose backlog age and plan a replay path that preserves observation IDs. Degrade to read-only when current state is uncertain. Track collector lag, last successful sweep, duplicate counts, unpriced usage, action uncertainty and the monitor's own cost.

The UI, seeded replay and live collectors should enter through the same application interfaces. Replay must be visibly labeled and use a separate namespace and a non-mutating executor. [Safety](action-safety.md) · [Verification](verification.md)
