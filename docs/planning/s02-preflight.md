# S02 rehearsal inventory

Codex owns scripts/s02-preflight.mjs and scripts/s02-preflight.test.mjs. This standalone V7 and FR-16 check complements the account-wide integration checker. It has no deployment, invocation, reservation change, or deletion command. It does not import the worker bundle or change Antigravity's build.

## Offline verification

Run from the repository root with Node 22.

```powershell
node --test scripts/s02-preflight.test.mjs
```

The initial 13 tests passed with injected responses. They exercise scope and identity rejection, redaction, absent versus zero versus positive reservations, partial or mismatched mappings, missing data, provisioned concurrency and changes during collection. No live target was inspected during implementation.

## Read-only AWS inspection

Use the existing dedicated pilot deployer profile with a current MFA session. Set these process environment variables privately in the calling terminal. Keep identifiers out of Git, screenshots and shared logs.

| Variable | Input |
|---|---|
| AWS_PROFILE | Dedicated AWS CLI v2 profile for the pilot deployer |
| CREDIT_GUARD_ALLOWED_MUTATION_ARN | Exact unqualified ARN of the dedicated rehearsal function in us-east-1 |
| CREDIT_GUARD_EXPECTED_QUEUE_ARN | Exact ARN of its same-account SQS queue in us-east-1 |

Run only for the dedicated SQS rehearsal. The target must have the existing pilot ownership tags Project=CreditGuard and Purpose=Pilot. This tool does not add tags. Do not retag another workload to pass this check.

```powershell
node scripts/s02-preflight.mjs
if ($LASTEXITCODE -ne 0) { throw 'S02 inventory incomplete. Keep mutations disabled.' }
```

The tool uses STS GetCallerIdentity and Lambda GetFunctionConfiguration, ListTags, GetAccountSettings, GetFunctionConcurrency, ListProvisionedConcurrencyConfigs and ListEventSourceMappings. It makes no IAM changes. A blocked read reports a stage and sanitized reason. Preserve denial and investigate the prerequisite before proceeding.

## Interpreting the result

- Exit 0 means inventory-confirmed. The report always sets mutationAuthorized to false. The unreserved pool is a configuration value, not current idle capacity or proof AWS accepts a zero reservation.
- Exit 1 means blocked. Missing or unreadable reservation data cannot be assumed absent. A known zero means already paused. A positive reservation must be preserved exactly. An explicit null represents an absent reservation.
- The two reads detect some changes during collection. They provide no lock. Other invocation paths such as direct callers may exist even with one SQS mapping. Independently verify queue ownership, retry policy, workload intent, protected windows, regional capacity, human approval, Cedar, and fresh executor state. Never use this report as an undo record.
- The scheduled investigator, callbacks, operator authentication, SNS delivery and verified rollback still require separate end-to-end evidence. This check does not resolve those release gates.
