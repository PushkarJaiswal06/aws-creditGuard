# Test and AWS cost log

No runtime runs have been recorded. Add a row per attempt, including failures. Use pseudonymous resource aliases in shared material. Keep raw telemetry private.

| Run ID / UTC window | Commit, detector and price versions | Scenario / FR | Live, replay or modeled | Mode / region / scope | Expected and observed | Estimated / billed USD, billing watermark | Cleanup state and owner | Redacted evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |

Before a live test record the authorized operator, allowed resources, maximum duration and owner-approved test budget. Afterward record start/stop times, whether tagged resources were released, lingering storage or address charges and a follow-up billing check. Include the Guard's own query, log and workflow costs. A budget alert can arrive after usage is incurred. [AWS Budgets](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html)

For aggregate results record attempts, sample size, successes, failures, observed latencies, data coverage and variance. For a modeled baseline, record the documented refresh assumption and link to it. For synthetic data, record the seed, scenario version and scale. An empty column is unknown. A verified zero is recorded as zero.
