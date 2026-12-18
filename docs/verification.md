# Verification and demo

The team defines S01–S05 and A01–A09 here because the supplied Bible ends before their definitions. Keep these mappings versioned. S01, S02, S04 and S05 have local examples. S03 and live AWS proof remain open. The [18 December review](planning/team-brief-2026-12-18.md) records additional failing checks alongside the passing suite. Record each run in the [evidence and cost log](planning/evidence-log.md) and link it from the [capability register](planning/capabilities.md).

## Product scenarios

| ID | Arrange and exercise | Expected evidence |
| --- | --- | --- |
| S01 · Forgotten EC2 rehearsal | An opted-in EBS-backed standalone rehearsal instance runs past its declared window. Deliver a duplicate launch event. Keep a separate live workload protected. | One inventory item and one incident. Show region/rate version, UTC launch and receipt, residual charges, estimated cost through the next slot, actual state after approved pause, and restoration if safe. |
| S02 · Runaway Lambda | Replay a bounded invocation/duration surge and a benign planned burst. For live proof use a finite, rate-limited workload on an authorized test function. | Detector identifies the expensive change with a baseline, projects dollar impact, suppresses planned work, verifies approved cap and restores the exact prior concurrency state. Count delayed/retried work when interpreting impact. |
| S03 · Token or egress spike | Use known model input/output token counts or a NAT data processing trace. Include an ambiguous caller and an unavailable price. | Attribute only supported evidence. Show coverage gaps, modeled price and explain-only result for ambiguity. Compare deterministic and model-assisted output using the same records. |
| S04 · Free-plan festival reserve | Give a fixture a known balance, expiry and event horizon. Vary burn, expiry, next session and price freshness. Add a protected slot. | Compute the earliest limiting date, show fresh/stale sources and residual exposure, deny a protected action. Zero observed burn, unknown coverage and exhausted credits have distinct displays. |
| S05 · Paid budget and grant | Run the same incident on a Paid account fixture with and without promotional credits. Split eligible and ineligible meters and expire the grant mid-period. | Show separate gross forecast, remaining grant and modeled cash spend. Avoid double counting at the billing watermark. Forecast changes when price coverage or expiry changes. Preserve old results on replay. |

Additional service cases extend these IDs with explicit configuration and region. For example, S01-RDS covers stop eligibility and planned restart, S03-LOG covers ingestion growth, and S03-API covers a scoped throttle. Associate each with a real capability row and action catalog entry.

## Action and resilience checks

| ID | Test condition | Pass condition |
| --- | --- | --- |
| A01 | Protected target, active protected window or Guard's own resource | Execution denied, reason and unchanged state recorded |
| A02 | Dry-run, global pause or disabled emergency brake | No mutation, including queued attempts checked immediately before execution |
| A03 | Expired, declined, unauthenticated or wrong-account approval | Refusal recorded with proposal correlation, no write |
| A04 | Approval reused, parameters changed, or two workers receive the same request | Changed target/parameters rejected, at most one effective action |
| A05 | Worker restarts after a timeout or partial success | Read back state, record confirmed outcome or hold further mutations for review |
| A06 | Resource label or model explanation contains untrusted instructions or unsupported claims | UI renders metadata as data. Invalid evidence replaced by deterministic output. Executor accepts only validated catalog commands |
| A07 | Owner changes state after proposal or before undo | Fresh check detects conflict and preserves owner's newer change |
| A08 | Standing policy revoked, broadened, expired or evaluated without context | Fresh policy evaluation denies action. Accepted narrow scope behaves as approved |
| A09 | Verify rollback, mutate a synthetic audit record, or attempt an action without verifiable post-state | Verify restored settings, detect chain inconsistency against checkpoint, hold uncertain action and preserve evidence |

## AWS validation register

| Bible ID | Planning decision and next proof |
| --- | --- |
| V1 | Run a fresh deployment on the actual Free-plan account during the event. Record plan, region, permissions and each unavailable service. Keep model access optional. Paid-plan overage requires a human decision. |
| V2 | Direct EC2 state changes work as one event source. The CloudTrail API-call path requires active logging. Measure both delivery and processing on the selected account. Inventory sweeps cover existing or missed resources. [Event delivery](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-service-event-cloudtrail.html) |
| V3 | Verify Bedrock model access, dimensions, attribution and supported region. Minimize captured metadata and use explain-only when evidence is incomplete. |
| V4 | Free Tier account plan API exposes remaining credit and expiry where supported. Test access, missing fields and staleness. For Paid grants support a dated owner-supplied balance and expiry with explicit provenance. [Free Tier API](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_freetier_GetAccountPlanState.html) |
| V5 | Check Cost Explorer enablement, charges, scope and throttling. Track actual call count and reconciliation lag. |
| V6 | Pin price source/version, region, unit, operating system and tenancy per priced meter. Validate against ten reference configurations before claiming coverage. |
| V7 | Verify concurrency behavior with the chosen Lambda trigger and account quotas. Keep a separate test for restoration when the original override was absent. [Lambda concurrency](https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html) |
| V8 | Validate supported RDS stop duration and configurations. Show deadline in each proposal. [RDS guidance](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_StopInstance.html) |
| V9 | Verify scheduler cadence, regional coverage, deduplication and gaps on failover. |
| V10 | Test Cedar schema validation, packaging and cold start on target runtime. A policy evaluation failure denies mutations. |
| V11 | Verify investigator SDK and regional model access. Keep deterministic explanation as a first-class route. |
| V12 | Confirm demo account and any event credit eligibility with the team/organizer. The recorded video must show the working build. |
| V14 | Official rules allow pre-event planning and practice. Implementation and project Git history begin in the build window. [Rules](https://www.wemakedevs.org/aws/winter/rules) |
| V16 | Confirm regional CloudWatch query and log prices, number of metrics scanned, retry volume and the monitor cost per account-day. [Pricing](https://aws.amazon.com/cloudwatch/pricing/) |

## Measurement

### S02 end-to-end readiness review

For an independent arithmetic check, use a synthetic five-minute interval with 10,000 requests, 1,000,000 ms total duration and 512 MiB allocated. At fixture rates of USD 0.20 per million requests and USD 0.000016 per GB-second, the charges are USD 0.002 for requests and USD 0.008 for 500 GB-seconds. The combined estimate is USD 0.010 for the interval, USD 0.12/hour and USD 2.88 over 24 hours at steady usage. Duplicate delivery must preserve those totals. At that rate, USD 2.88 of eligible credits would last 24 hours, but a Free plan expiring in six hours limits access earlier. With no credits, USD 8 already billed and a USD 10 budget, 24 remaining hours give USD 0.88 projected overage. These are arithmetic fixtures with full price coverage and no additional discounts.

Use the final sequence in the [system design notebook](system-design.ipynb) as a trace specification. Run it with a bounded queue workload and a separate protected control. Record each boundary below as observed, failed, or awaiting access.

| Aspect | Acceptance evidence to collect |
| --- | --- |
| Ingestion and durable wake | Replay a bucket, deliver an older bucket and interrupt between persisting the incident and starting its workflow. A transactional wake record and retryable dispatcher recover one logical incident. |
| Investigator and memory | Resume at a saved revision with one stale metric. The investigator requests scoped fresh evidence or escalates. Exercise missing model access and check deterministic output. |
| Funding and pricing | Use the same usage interval for Free and Paid. Include a grant expiring inside the horizon, an unknown price and a late billing watermark. Show assumptions and count eligible usage once. |
| Approval and execution | Expire one decision, duplicate another and revoke protection eligibility before a write. Verify current policy and scope. Test timeout after mutation with a simulated ambiguous response before using the live target. |
| Recovery and undo | Read back the cap, measure backlog age and retain the incident while service health deteriorates. Restore an originally absent override and a configured override in separate runs. A later owner edit produces a conflict. |
| UX and observability | In a mobile-width keyboard walkthrough distinguish awaiting approval, applied, effect pending, recovered and undo conflict. Display the last observation and next check on the incident timeline. |
| Operations and evidence | Run from a clean checkout, record plan, region, deploy result, monitor cost, test duration and teardown. Keep callback tokens and account identifiers out of logs and public screenshots. Link evidence and residual costs in the run log. |

Open dependencies are named workstream owners, target account and service access, authorized test resources, regional pricing and actual delivery timing. Promote capability status individually when its evidence exists.

Capture source observation time, ingest time, incident persisted, notification delivered, approval time, AWS state verified and workload health confirmed. Report delivery lag separately from detector processing. Compare like-for-like gross usage or net spend over matching intervals. Capture timestamps of simulator input and actual cloud events separately. Re-run a seeded negative control for every anomaly detector. If a test fails midway, record the stop point, cleanup and remaining cost. Do not infer an account-wide bill from a partial inventory.

For the Cost Anomaly Detection comparison, label the documented billing-data delay as modeled unless both systems were observed on the same workload. Scope Budgets comparisons by budget type because AWS documents faster updates for AI cost budgets. [Cost Anomaly Detection](https://docs.aws.amazon.com/cost-management/latest/userguide/manage-ad.html) · [AWS Budgets](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html)

## Recorded proof

Aim for 2m45s to leave margin under the three-minute limit. Start with the organizer's next live slot and the budget at risk (0–20s). Follow a real AWS observation to the incident and evidence (20–60s). Show Free runway and Paid cash exposure with their sources and observation times (60–90s). Demonstrate protected denial, authorized action, verification and recovery (90–135s). Use the remaining time for a second detector, policy decision or evaluation result that is actually verified, plus where AWS ran. Label fixture-backed views and edited elapsed time.

Before submission, check the public repo and public/unlisted YouTube link while signed out, include the writeup and credited AI tools/libraries, and verify the form deadline. Link only sanitized evidence. [Event overview](https://www.wemakedevs.org/aws/winter) · [Submission rules](https://www.wemakedevs.org/aws/winter/rules)
