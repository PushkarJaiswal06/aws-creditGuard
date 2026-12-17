# Test and AWS cost log

Use pseudonymous resource aliases in shared material. Keep raw telemetry private.

| Run ID / UTC window | Commit, detector and price versions | Scenario / FR | Live, replay or modeled | Mode / region / scope | Expected and observed | Estimated / billed USD, billing watermark | Cleanup state and owner | Redacted evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| R01 · Dec 17 2026 11:06 UTC | Working tree from 5d1a14d | S02 | Local | Synthetic Lambda | Failed early bucket rejection, corrected end-time validation | No AWS runs | Local only | tests/scenarios/completed-interval.test.ts |
| R02 · 11:07 UTC | Same base, lambda-rates-v1.0.0 | S02 | Replay | Protected and rehearsal | 14/16 passed during implementation. Corrected expected cents and missing-price status | No AWS runs | Local only | tests/scenarios/s02-rehearsal-replay.test.ts |
| R03 · 11:08 UTC | Same base and catalog | S05 | Replay | Paid | 17/18 passed. Moved cutoff fixture inside a bucket and checked prorating | No AWS runs | Local only | tests/scenarios/s04-s05-funding.test.ts |
| R04 · 11:09 UTC | Same base and catalog, winter-fest-2026-v1 | S02 S04 S05 A01 | Replay | Free and Paid, us-east-1 fixtures | 18/18 passed. Protected denial and post-rehearsal dry-run, funding and scope checks. JSON parsed | No AWS runs | Local only | [Replay commands](../../README.md) |

Before a live test record the authorized operator, allowed resources, maximum duration and owner-approved test budget. Afterward record start/stop times, whether tagged resources were released, lingering storage or address charges and a follow-up billing check. Include the Guard's own query, log and workflow costs. A budget alert can arrive after usage is incurred. [AWS Budgets](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html)

For aggregate results record attempts, sample size, successes, failures, observed latencies, data coverage and variance. For a modeled baseline, record the documented refresh assumption and link to it. For synthetic data, record the seed, scenario version and scale. An empty column is unknown. A verified zero is recorded as zero.
