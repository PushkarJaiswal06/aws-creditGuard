# Credit Guard

Credit Guard is a self-hosted AWS cost guard for Free-plan builders, Paid-plan developers and teams spending promotional credits. It watches for forgotten resources and runaway usage, explains what changed with cited evidence, forecasts what it will cost, and applies a scoped, reversible action only after an operator approves it.

It was built for AWS Winter Hacks 2026. The demo story follows a campus winter-fest tech lead whose overnight rehearsal clip processor starts burning through the credits reserved for tomorrow's livestream.

> **Status.** Every claim in this README carries an evidence status in the [claims ledger](docs/planning/claims-ledger.md). Verified live in the pilot account on December 20, 2026: the 5-minute schedule detected a real Lambda spike 4 min 15 s after it started and emailed a pause proposal; an MFA operator approved it; the executor re-checked Cedar, set reserved concurrency to 0, verified it by read-back, and Undo restored the exact prior state (unset) in 5 s. An idle opted-in EC2 instance was flagged at 31 minutes, stopped after MFA approval (verified in 28 s) and started again by Undo (verified in 11 s). Teammate installs on a second account and the Paid-plan path have not run live yet.

## What it does

1. **Observe.** Every 5 minutes, read-only sweeps cover every Lambda (up to 20) and every EC2 instance in the region; EC2 start/stop events arrive within seconds through EventBridge. The Free-plan credit balance is re-read on every sweep.
2. **Estimate.** A versioned price catalog turns usage into hourly burn. The forecaster tracks Free-plan runway, Paid-plan budget exposure and promotional-credit grants separately, and labels coverage gaps instead of guessing.
3. **Detect and investigate.** Deterministic detectors flag spikes and forgotten resources. A Strands agent with read-only tools writes the explanation, with a deterministic fallback when the model is unavailable or returns unsupported claims.
4. **Propose and approve.** The proposal (pause a Lambda by setting reserved concurrency to 0 or cap it, or stop an idle EC2 instance) is bound to an exact target and digest. A Cognito MFA operator approves it in the dashboard or from an SNS email link. Cedar policy is evaluated again before every write.
5. **Act, verify and undo.** A Step Functions workflow makes one effective change, reads it back, checks telemetry, and can restore the exact prior state (absent, zero or a positive value).

Safety defaults: Ask mode and dry-run are on, mutations are disabled, protected workloads and the Guard's own resources are refused, and arming is time-boxed (at most 60 minutes) to exact opted-in Lambda ARNs or to EC2 instances tagged `credit-guard:opt-in=true`. Every action still needs an MFA approval of the exact proposal. See [action safety](docs/action-safety.md).

## Repository layout

| Path | Contents |
| --- | --- |
| `packages/contracts` | Shared Zod contracts for observations, funding, incidents, proposals, approvals and audit |
| `services/collectors` | Read-only AWS SDK adapters (EC2, CloudWatch, Lambda, STS, Price List) |
| `services/estimator` | Price catalogs, detectors, Free/Paid forecaster, common incident view, demo CLI |
| `services/investigator` | Strands SDK investigator with Bedrock and deterministic fallback |
| `services/response` | Cedar policy, DynamoDB store, Step Functions workflow, nine Lambda workers, SNS notifications |
| `services/dashboard` | Authenticated operator console (Node server plus React UI in `web/`) |
| `infra` | CDK stacks: read-only EC2 ingestion and the S02 response stack |
| `scripts` | Demos, S02 preflight, live-config preparation, install-and-verify and teardown |
| `tests/scenarios` | Vitest scenario suites named after scenario and requirement IDs |

## Quick start (local, no AWS)

Requires Node 22 and pnpm 10. Everything below uses fixture prices and synthetic data, needs no AWS credentials, and makes no cloud calls.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test
node --test scripts/s02-preflight.test.mjs # 13 tests
```

On a clean Linux checkout on December 19, 2026, install took about 2 s with a warm store, build about 12 s, typecheck about 9 s and the test suite about 22 s. On Windows, `pnpm install:verify` runs the same steps plus the offline CDK synths in one command.

### Demos

| Command | Shows |
| --- | --- |
| `pnpm demo` | S02 replay: the protected live window is preserved, the identical spike after rehearsal gets a dry-run cap proposal, plus Free runway (S04) and Paid exposure (S05) |
| `pnpm demo:collector` | Lambda CloudWatch collection over fixtures |
| `pnpm demo:view` | Common incident view across EC2 and Lambda |
| `pnpm demo:ingest` | EC2 lifecycle ingestion and priced inventory |
| `pnpm demo:investigate` | Strands investigator with a scripted model and fallback |
| `pnpm demo:response` | Full simulated approve, cap, verify and undo workflow with audit chain check |

Add `--json` variants (`pnpm --silent demo:json`, `demo:view:json`, and so on) for machine-readable output. All dollar figures in demos are **modeled from synthetic usage**, not AWS bills.

### Operator dashboard

```sh
pnpm start:dashboard        # http://127.0.0.1:4173
```

The local server prints a demo operator token for the loopback session. API routes reject requests without a valid token. `pnpm start:dashboard:live` starts the console against a deployed stack and verifies real Cognito access tokens. Set `CREDIT_GUARD_GUARD_COST_RESOURCES_FILE` to a private stack-resource listing to enable the Guard Running Cost tab. In the live console, the guardrails drawer writes planned-work and protected windows to the trusted workload intent; these edits can only make the Guard more cautious.

### Offline infrastructure synth

```sh
pnpm synth:infra                         # EC2 ingestion stack
node infra/dist/synth-cli.js --s02       # S02 response stack
node infra/dist/s02-deploy-app.js        # S02 deploy app
```

## Install on your AWS account

For a new team account, [generate scoped deployment permissions](packages/cli/README.md#scoped-installation) first. Use `setup --scoped-iam` with those policies. This mode blocks Lambda pause and EC2 stop/start even if armed.

Use Node 22+, npm and AWS CLI v2 with your own authenticated deployment profile in us-east-1. Replace **team** with your profile name. This command previews the proposed install and asks before creating billable AWS resources.

~~~sh
npx --yes @pushkar06/credit-guard@next setup --profile team --with-demo-workload
~~~

For Paid accounts add **--monthly-budget 50** with your actual USD budget. Omit **--with-demo-workload** if you already have an eligible target. The [published CLI](https://www.npmjs.com/package/@pushkar06/credit-guard) includes the hosted dashboard. A second-account install is still pending verification. See the [teammate checklist](docs/planning/teammate-install-checklist.md) and [release workflow](packages/cli/PUBLISHING.md).

### Alternative installation from source

One command installs Credit Guard into an AWS account in `us-east-1` and starts watching it in Ask mode with dry-run on and every write disarmed. Run it with your own credentials. Nothing is shared with anyone else.

**You need:** Node 22, pnpm 10, AWS CLI v2, an email address for the operator, and credentials allowed to create CloudFormation stacks, IAM roles, Lambda, DynamoDB, Step Functions, API Gateway, Cognito, SNS, EventBridge and S3 (an administrator profile is simplest for the install; the Guard's own runtime roles are least-privilege). Bedrock access to `amazon.nova-micro-v1:0` is optional: without it the investigator uses its deterministic fallback.

```sh
git clone https://github.com/PushkarJaiswal06/aws-creditGuard.git && cd aws-creditGuard
pnpm install --frozen-lockfile && pnpm build

# 1. Plan (read-only): shows every Lambda and EC2 instance it will watch and the account mode.
node scripts/setup-guard.mjs --account <12-digit-id> --operator-email <you@example.com> \
     --with-demo-workload --profile <your-profile>

# 2. Install (about 4-5 minutes): add --apply to the same command.
node scripts/setup-guard.mjs --account <12-digit-id> --operator-email <you@example.com> \
     --with-demo-workload --profile <your-profile> --apply

# 3. Open the console on http://localhost:4174 (Cognito sign-in with password + TOTP MFA).
node scripts/start-live-dashboard.mjs --profile <your-profile>
```

- **Account mode** is read from the Free Tier API. Free-plan accounts track credit runway automatically. On a Paid account add `--monthly-budget <USD>`; setup refuses to continue without it.
- **What it watches (coverage limits):** `us-east-1` only; up to 20 x86 Lambda functions (opted-in ones first; arm64 functions are listed but not priced yet, so they are skipped); up to 20 EC2 instances per sweep. Setup prints exactly what is monitored and what was skipped. It does not claim account-wide coverage beyond these caps. `--with-demo-workload` adds Credit Guard's own demo Lambda + SQS queue so you can trigger a spike safely.
- **Automatic monitoring vs automatic remediation:** the 5-minute investigation schedule is **on** after install (it only reads; `--no-schedule` leaves it off). Detection, investigation, pricing, incident memory and email alerts run unattended. **No write runs unattended:** pausing a Lambda, stopping an EC2 instance and every Undo need a time-boxed arming window (at most 60 minutes) plus your MFA approval of the exact proposal, and the executor re-checks live state, live tags and Cedar policy right before writing.
- **What it may act on:** only resources you opt in. `--opt-in fn1,fn2` and `--opt-in-ec2 i-...` tag them `credit-guard:opt-in=true`. Anything tagged `credit-guard:protected=true` (checked again live just before every write, and also denied by IAM), ASG/Spot members and the Guard's own resources are never acted on. Tagging a function or instance `credit-guard:protected=true` at any time, even after a proposal was approved, stops the Guard from writing to it.
- **After install:** confirm the SNS subscription email (incident alerts), then sign in with the temporary password from the Cognito invite and set up TOTP.
- **Arming a live action** is a separate, time-boxed step (at most 60 minutes): `node scripts/arm-s02.mjs --account <id> --arm --minutes 30 --ec2 --confirm-ec2 opted-in-only` for EC2 Stop/Start, or `--confirm-arn <exact Lambda ARN>` for a Lambda pause. Each action still needs your MFA approval of the exact proposal in the console. `--disarm` ends it early.
- **Hosted console (optional):** `node scripts/deploy-console.mjs --account <id> --profile <p> --apply`, then `node scripts/deploy-s02.mjs --account <id> --apply` once (adds the hosted origin to the Cognito callbacks). It runs the same console in one Lambda behind an HTTPS Function URL, so you can open incidents from the alert email on any device. Sign-in is the same Cognito password + TOTP MFA. Its role can only read the response table (never the callback-token vault) and look up your MFA setting; every AWS write is explicitly denied. Approve and Undo still go through the JWT-protected API and the armed executor. The URL is written to the private `cdk.out` folder.
- **Remove it:** `node scripts/uninstall-guard.mjs --account <id> --include-demo-workload --apply` deletes the stacks and the private bucket (including the hosted console stack, if deployed). Your own workloads are not changed. Use `--alias <name>` with `arm-s02`, `start-live-dashboard` and `uninstall-guard` if setup printed a non-default alias.

## Deploying the pilot

Live deployment is a gated, human-authorized step. One command deploys the pilot disarmed (no CDK bootstrap needed): `node scripts/deploy-s02.mjs --account <12-digit> --profile <profile>` prints the plan, and adding `--apply` builds, publishes a content-addressed worker bundle to a private bucket, creates or updates the stack with mutations off and the schedule disabled, adds the API stage and email subscription, and checks bootstrap readiness (about two minutes). `node services/response/dist/guard-cost-cli.js` measures the Guard's own cost over a window. Follow the [S02 live pilot runbook](docs/planning/s02-live-pilot-runbook.md) and the [preflight guide](docs/planning/s02-preflight.md): read-only preflight, deploy disarmed with the schedule disabled, bootstrap configuration with `pnpm bootstrap:s02 --dry-run` then `--verify-only`, arm one ARN for one bounded run, verify, undo, disarm and tear down with `scripts/teardown.ps1`. Keep account IDs, emails, ARNs and raw logs out of tracked files.

## Documentation

| Document | Use it to |
| --- | --- |
| [Claims ledger](docs/planning/claims-ledger.md) | Check the evidence status of every product claim |
| [Product walkthrough](docs/walkthrough.md) | Follow the operator experience and account modes |
| [Product and goals](docs/product.md) | Understand scope, account journeys and success criteria |
| [Architecture and contracts](docs/architecture.md) | Build compatible components |
| [Action safety](docs/action-safety.md) | See what investigation, approval, execution and undo may do |
| [Verification and demo](docs/verification.md) | Find scenario IDs (S01–S05, A01–A09) and evidence standards |
| [Status matrix](docs/planning/full-status-matrix.md) | See done and pending work per requirement |
| [Evidence log](docs/planning/evidence-log.md) | Read every local and live run with its cost and cleanup |
| [System design notebook](docs/system-design.ipynb) | Trace the rehearsal incident through verified undo |
| [Agent instructions](AGENTS.md) | Apply the working rules for coding agents |

## Build window

Built during AWS Winter Hacks 2026, December 17 08:00 IST through December 20 midnight IST. [Schedule](https://www.wemakedevs.org/aws/winter#schedule) · [Rules](https://www.wemakedevs.org/aws/winter/rules)
