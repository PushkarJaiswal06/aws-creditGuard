# Credit Guard CLI

Requires Node 22+, AWS CLI v2 and an authenticated, non-root AWS profile in us-east-1. Use a dedicated profile with deployment permissions. Run `credit-guard --help` for options.

```sh
credit-guard discover --profile team --with-demo-workload
credit-guard setup --profile team --with-demo-workload
credit-guard status --profile team
credit-guard dashboard --profile team
```

Paid accounts need `--monthly-budget USD`. Setup previews first. Approve the plan interactively to create billable AWS resources. A demo workload is optional when an eligible Lambda already exists. The installer deploys a hosted console and sends an SNS confirmation and Cognito invitation. Confirm the subscription and configure MFA. Ask mode and disarmed workers are the default. No command arms remediation.

The installer keeps private state under ~/.credit-guard. Keep it on the same computer for upgrades and removal. The five-minute sweep covers the installed fleet, up to 20 x86 Lambda functions and 20 EC2 instances per sweep. Rerunning discovery only previews coverage. Use `--no-schedule` to skip the investigation schedule on install.

This is a release candidate. Validate in an isolated AWS account before production use.
