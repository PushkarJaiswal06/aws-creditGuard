# Live AWS pilot

Owner authorization recorded on December 18, 2026 IST. Region us-east-1, Free-plan account, maximum authorized test expenditure USD 5, dedicated test resources and teardown after proof. This covers the read-only collector pilot and necessary provisioning. Live response mutations require the separately approved target and response safety checks.

## Current state

### Observed AWS preflight · December 18 IST

The verified AWS CLI 2.44.3 is installed. Temporary console login to profile `credit-guard-pilot` succeeded as root; it was used only for initial account and region reads. The human selected a dedicated IAM deployment user with MFA for provisioning.

Observed from actual AWS APIs:

| Check | Result |
| --- | --- |
| Account plan | FREE, ACTIVE |
| Remaining eligible credits | USD 100 observed |
| Plan expiry | 2027-03-14 UTC |
| Regional Lambda account concurrency | 10 total, 10 unreserved, adjustable |
| Regional EC2 instances | 0 before deployment |
| Regional nondeleted CloudFormation stacks | 0 before deployment |
| t3.micro | Eligible, x86_64 |
| Default VPC | Present |
| AL2023 public image parameter | Available |
| EC2 public price query | Returned a matching product |

The account cannot presently reserve a positive function concurrency cap because AWS retains 100 unreserved units. Do not attempt S02 cap with the current quota. S01 read-only ingestion does not reserve concurrency in the scoped deployment assembly. Request a quota increase or design an explicitly authorized, safely reversible alternative supported by the Free plan. See [Lambda reserved concurrency](https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html).

The MFA-authenticated dedicated deployment identity and separate read-only ingestion role were provisioned. The scoped collector stack reached CREATE_COMPLETE on December 18 and actually ingested EC2 lifecycle events.

- Antigravity is publishing the reviewed local checkpoint and implementing response workers in parallel.
- AWS CLI authentication now works as the dedicated non-root deployment identity.
- Measure remaining balance and account plan when accessible. Record region and service capabilities, account concurrency quota, available supported instance types, prices, prerequisites and approved resource scope. Never upgrade the account plan or create long-lived root access keys.
- Synthesize and review the read-only infrastructure using the actual account and dedicated instance allowlist. Publish the asset and provision only within the authorized spending envelope. The USD 5 ceiling is an authorization limit, not an AWS service-side guarantee. Use bounded durations and conservative cost estimates, and stop on unexpected resource creation or pricing.
- Generate a real bounded EC2 state change and capture receipt/inventory timing and redacted evidence. Record cleanup of the collector, instance, volumes, queues/logs and any test-specific asset storage. Account for delayed charges.
- Continue S02 only when the authenticated callback, action worker, policy checks, durable recovery and operator-approved undo are ready. Use a bounded actual Lambda workload, current CloudWatch measurements, and independently verified AWS state.

## Observed live evidence · December 18 UTC

Four redacted records were independently read from the actual CloudWatch log stream. The scoped test instance was a Linux shared-tenancy t3.micro with 8 GiB gp3 and no public IP. AWS Price List rates were fetched at 15:35:04 UTC with catalog version `ec2-price-list-20261218T153504Z`.

| Transition | Emission UTC | Total event-to-inventory seconds | Estimated hourly USD | Coverage |
| --- | --- | ---: | ---: | --- |
| pending | 15:39:41 | 4 | 0.000876712329 | complete |
| running | 15:39:44 | 1 | 0.011276712329 | complete |
| shutting-down | 15:39:59 | 0 | 0.000876712329 | complete |
| terminated | 15:40:19 | 0 | 0.00 | unknown |

All four records passed redaction. The first record reports real observations, no synthetic baseline, one real incident and no pending action. The running estimate is a price-based estimate, with billing still unmeasured. The terminated event correctly reports unknown inventory coverage after the resource disappears. This proves actual lifecycle observation and pricing for one test instance, with broader sample sizes and sustained monitoring still needed.

## Pilot result and teardown

Run window 15:34:59–15:42:58 UTC, exit 0. The script reports observedLive=true, passed=true, cleanupComplete=true and no cleanup errors. The EC2 instance was terminated, the collector CloudFormation stack deleted, and the private artifact bucket removed. Independent checks found zero nonterminated tagged instances, zero tagged volumes, zero pilot log groups, DELETE_COMPLETE for the stack, and an inaccessible removed asset bucket. Dedicated IAM deployment and ingestion roles remain for subsequent authorized pilots. The hourly compute plus storage estimate was USD 0.011276712329; actual billed cost is pending billing refresh. No response action, credits forecast or Bedrock invocation was part of this pilot.

## Follow-up account checks · December 18

- Lambda quota remains 10. A request for 120 was rejected because the Service Quotas API requires a value above the default 1,000. The minimum valid request, 1,001 concurrent executions, was submitted using account-administration authentication, with status PENDING. Keep dedicated workload bounds and the $5 pilot ceiling independent of the quota. Recheck the applied quota before attempting a positive concurrency cap.
- Account administration successfully listed the Bedrock catalog in us-east-1. Amazon Nova Micro and Lite have on-demand entries. GetFoundationModelAvailability reported region, agreement and entitlement available, but authorization NOT_AUTHORIZED for both. No inference request was made. The live investigator requires a separate least-privilege runtime identity and verified model access. Use explicit fallback if unavailable.

## Cost and resource inventory · December 20, 10:30 UTC

Spend is read from the Free Tier API because Cost Explorer is not enabled on this Free-plan account (`GetCostAndUsage` returns "User not enabled for cost explorer access").

| Measure | Value |
| --- | --- |
| Credits earned | USD 180 (USD 100 at sign-up + four completed USD 20 activities: Bedrock playground, DynamoDB table, EC2 launch, Lambda web app) |
| Credits remaining | USD 179.995 (`freetier get-account-plan-state`) |
| Billed since the account opened | about USD 0.0045 |
| Not yet billed (estimate) | under USD 0.05: about 2.5 t3.micro instance-hours on Dec 20 (USD 0.0104/h) plus Guard Lambda, Step Functions, DynamoDB, CloudWatch and Bedrock calls. Billing lags up to about 24 h |
| Owner cap | USD 5 total for the pilot: well inside it |

Credit Guard-owned resources in `us-east-1` (no identifiers):

| Resource | State |
| --- | --- |
| `CreditGuardS02ResponseStack-s02-pilot` | UPDATE_COMPLETE: 9 worker Lambdas, Step Functions Standard, DynamoDB table, API Gateway JWT route, Cognito pool, SNS topic, two EventBridge rules (5-minute schedule enabled, EC2 state changes) |
| `CreditGuardS02PilotWorkload` | CREATE_COMPLETE: demo Lambda + SQS queue |
| `CreditGuardConsole-s02-pilot` | CREATE_COMPLETE (10:43 UTC): hosted read-only console Lambda + Function URL + log group |
| Private bundle bucket `credit-guard-s02-pilot-<account>` | Present |
| EC2 instances | None running. The Dec 20 demo t3.micro was terminated at 10:18 UTC. A fresh tagged demo instance is planned for the recording session |
| CloudWatch log groups | 11 Credit Guard log groups |
| Temporary IAM managed policies | `CreditGuardS02PilotProvisioning`, `CreditGuardS02PilotServices`, `CreditGuardScopedPilotDeployment` (each attached once, to the deployer). Remove after teardown |

Teardown after submission: `node scripts/uninstall-guard.mjs --account <id> --include-demo-workload --apply`, then delete the log groups and the three temporary policies.
