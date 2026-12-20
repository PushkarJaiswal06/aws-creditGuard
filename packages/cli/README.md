# Credit Guard CLI

## Scoped installation

Use an isolated AWS sandbox in us-east-1. With Node 22+ and npm, run this offline generator after replacing the sample account number. No AWS login is needed to generate the files. Use a fresh output folder each time.

```sh
npx --yes @pushkar06/credit-guard@next iam --account 111122223333 --with-demo-workload --out guard-iam
```

1. Have the account administrator review the three files. In IAM → Policies → Create policy → JSON replace the entire editor with one file. Choose Next, use the filename without .json and create it at the default path. Repeat for all three, starting with CreditGuard-guard-Boundary.
2. In IAM → Users create a dedicated console user, enable MFA and attach CreditGuard-guard-Deploy, CreditGuard-guard-Services and AWS managed SignInLocalDevelopmentAccess for browser login. Use Permissions → Add permissions → Attach policies directly. Never attach Boundary to the user. CloudFormation applies it as a ceiling on the generated roles. Do not grant administrator access.
3. Sign out of root in the browser. Use AWS CLI v2 with browser login support and sign in as this user. Verify the account and user ARN before confirming any billable resources.

```sh
aws login --profile team --region us-east-1
aws sts get-caller-identity --profile team --query Arn --output text
npx --yes @pushkar06/credit-guard@next setup --profile team --with-demo-workload --scoped-iam
npx --yes @pushkar06/credit-guard@next status --profile team
```

Match the alias and demo flags on both commands. Omit --with-demo-workload from both for an existing eligible function. The boundary denies Lambda concurrency changes and EC2 Stop/Start, including Undo. Use a fresh install only. No live remediation is available in this mode. Upgrade preserves the boundary. The generator never attaches policies.

Deployment grants are sensitive. Regional discovery reads, dynamic API Gateway and Cognito resources, mapping tags and log delivery permissions have broader scope than named stacks. Use a trusted deployer in an isolated account. Remove Deploy and Services after verification. Reattach temporarily for CLI maintenance or removal. Keep Boundary until all installation roles are gone. This profile has been tested with simulated AWS responses only.

## Existing deployment profiles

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
