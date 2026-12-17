# Product and goals

Credit Guard gives a small AWS team enough time and evidence to act on expensive infrastructure changes. Free-plan learners are the first audience. Paid developers and startups spending promotional credits use the same detection and response system from the first release. Installation is per account, with no dependency on AWS Organizations.

## The decision on screen

### Walkthrough for an account owner

1. Deploy Credit Guard into your account and open the dashboard. Choose Free runway or Paid budget exposure, enter any grant restrictions, and identify protected workloads. Start in Ask mode and dry-run.
2. After rehearsal, a clip-processing Lambda keeps running. The agent opens one incident with measured invocation volume, duration and source timestamps.
3. It investigates the trigger, expected work window and queue health. An extended rehearsal changes the decision. If intent is unclear, the agent asks the owner.
4. The incident card shows eligible responses, estimated cost through the next live slot, and the effect of a cap on waiting clips. Free mode shows runway at risk. Paid mode shows projected cash exposure after eligible credits.
5. In execution mode the owner approves an exact proposal. The executor rechecks current state and protections, captures the original configuration and verifies the new setting.
6. The timeline follows the workload after the change. Growing queue age keeps the incident open even when the cap succeeds. The owner can see the next check and request restoration if the target still matches the Guard's change.

The high-level flow is **observe → investigate → decide → authorize → act → verify**. New evidence can send the agent back to investigation. A protected decision ends the action attempt and monitoring continues. The technical components and their owners are described in the [architecture](architecture.md) and [system design notebook](system-design.ipynb).

A winter festival has finished its rehearsal. The lead needs to keep registration and tomorrow’s livestream available. Show the next protected slot, the team's reserve for that slot, the rehearsal workload consuming it and the estimated effect of leaving it on overnight. The lead can inspect evidence, decline, approve a scoped pause or declare planned work. Keep the essential production workload protected. Use this as the first demonstration and exercise the same workflow for ordinary development accounts.

| Account or funding source | User question | Required behavior |
| --- | --- | --- |
| Free | Will credits last until my next session? | Show reported credit balance and observation time, modeled depletion date and plan expiry. Highlight the earlier limit. |
| Paid with a budget | Where will my month end if this continues? | Show billed-to-date, estimated uncovered usage since the billing watermark, projection to period end and budget headroom. Support a zero-credit account. |
| Paid with a grant | When will I need cash, and how much? | Track amount, expiry and eligible services per grant. Show projected eligible use, estimated out-of-pocket exposure and uncovered services. Mark unknown eligibility explicitly. |

## Capabilities to build

Follow forgotten hourly resources, runaway usage and unexpected data movement from first signal to owner decision. Price each supported configuration by region, meter and effective date. Add EC2 compute, EBS storage, public IPv4, NAT hours and processing, RDS, load balancers, Lambda requests and duration, provisioned concurrency, Bedrock input/output tokens and CloudWatch Logs ingestion. Maintain a coverage list. An unpriced meter contributes unknown exposure.

Start with EC2 and Lambda as complementary integration tests. Extend the same catalog to Bedrock caller attribution, NAT and egress, RDS pause eligibility, API Gateway throttling and log floods. Include maintenance windows, alert deduplication, rate thresholds, attribution confidence and a visible cost for the monitor itself. Support email first, then optional chat notifications with authenticated approval links.

Give users an evidence-backed explanation even with model access disabled. Develop grounded Bedrock investigation, a human-accepted narrow Cedar policy after repeated approvals, a revocable emergency brake, a hash-chained action history and a replayable scenario library. Keep destructive recommendations informational. Add cross-region collection once inventory identity and price coverage survive tagged regional scenarios.

## Extensions to the Bible

| Capability | Why a user would care | Acceptance check |
| --- | --- | --- |
| Reserve for an event | A team can protect tomorrow's live slot while ending rehearsal work | Change the slot time and reserve independently. Projected shortfall responds to both. A protected live resource stays outside the action catalog. |
| Compare decisions | The owner sees the effect of waiting, stopping or capping | Show projected spend through a chosen horizon for each valid option, with residual charges and assumptions. |
| Coverage and freshness | Missing telemetry can make runway look artificially long | Remove a regional price or delay a metric. Mark the estimate incomplete and suppress action proposals that depend on it. |
| Grant expiry and cash forecast | Startups can exhaust time before they use their grant | Exercise a grant expiring mid-period with eligible and excluded charges. Charge remaining usage to the modeled cash forecast once. |
| Incident replay and calibration | A teammate can reproduce an alert and investigate forecast errors | Re-run a redacted fixture under the same prices and detector version. Compare with a later billing window and preserve the original forecast. |

## Targets and reporting

Aim for median end-to-end detection within five minutes for creation and fifteen for usage, p95 notification within sixty seconds of incident creation, and a fresh install in fifteen minutes. Aim for at most one false incident per synthetic account-week and monitor cost within one percent per month of a stated reference balance. For Paid accounts without credits, report dollars per monitored account-month. Publish sample size, coverage and time window. Verify every executed action and each attempted rollback. Retain failures in the denominator.

The [capability register](planning/capabilities.md) tracks all 26 Bible requirements and the extensions. Its acceptance checks drive work assignment and evidence collection. [Verification plan](verification.md)

The supplied Bible ends at §6.10. Scenario definitions and contract proposals in this workspace are team planning material. The seasonal brief and the event rules govern submission. [Winter Hacks](https://www.wemakedevs.org/aws/winter) · [Rules](https://www.wemakedevs.org/aws/winter/rules)
