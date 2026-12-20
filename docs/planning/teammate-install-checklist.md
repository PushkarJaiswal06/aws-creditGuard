# Teammate install checklist (second-account test, claims row P6)

Goal: prove that Credit Guard installs on an account we did not build it in, with one command, and starts watching in real time. You run everything with **your own** AWS credentials on **your own** laptop. Do not share keys, account IDs or emails in chat or in the repo: send only the report at the bottom.

Time budget: about 30 minutes of your time. The install target is **under 15 minutes** from command to signed-in console.

## Recommended npm install

Use Node 22+, npm, AWS CLI v2 and your own non-root profile with deployment permissions. No checkout, Git or pnpm required. Record the version from --help and pin that version in place of next if you repeat the trial. Replace team with your profile. Paid users must add --monthly-budget with their monthly USD amount.

~~~sh
npx --yes @pushkar06/credit-guard@next setup --profile team --with-demo-workload
~~~

Confirm only after reviewing the account, costs and resources. Confirm SNS, accept the Cognito invitation, enroll MFA and sign in at the printed hosted URL. Verify status with **npx --yes @pushkar06/credit-guard@next status --profile team**. Check that scheduled evidence refreshes. Keep the installation state on this machine. If removing the isolated trial, review **npx --yes @pushkar06/credit-guard@next uninstall --profile team** before confirming deletion of its stacks and history. Report command-to-console time in section 5. Label untested burst detection as pending. The commands in sections 1–4 are for a separate source install only.

## 1. Before you start (5 min)

| Need | Check |
| --- | --- |
| Node 22, pnpm 10, git | `node -v` (v22.x), `pnpm -v` (10.x) |
| AWS CLI v2 | `aws --version` |
| An AWS profile that can create CloudFormation stacks, IAM roles, Lambda, DynamoDB, Step Functions, API Gateway, Cognito, SNS, EventBridge and S3 | An administrator profile is simplest. `aws sts get-caller-identity --profile <p>` works |
| Region | Everything runs in `us-east-1` |
| An authenticator app (TOTP) | For the console MFA sign-in |
| Optional: Bedrock model access to `amazon.nova-micro-v1:0` in `us-east-1` | Without it, the investigator uses its deterministic explanation |

Know your plan type: **Free plan** (credits) or **Paid**. On a Paid account, pick a monthly budget in USD (for example 20).

## 2. Install (target under 15 min, write down each time)

```sh
git clone https://github.com/PushkarJaiswal06/aws-creditGuard.git && cd aws-creditGuard
pnpm install --frozen-lockfile && pnpm build                                   # T1 = build done

# Plan only: changes nothing, prints what will be watched
node scripts/setup-guard.mjs --account <your-12-digit-id> --operator-email <your-email> \
     --with-demo-workload --profile <p>                                          # add --monthly-budget 20 on a Paid account

# Install: same command plus --apply (about 4-5 minutes)
node scripts/setup-guard.mjs --account <your-12-digit-id> --operator-email <your-email> \
     --with-demo-workload --profile <p> --apply                                  # T2 = "Credit Guard is installed"
```

- Setup prints the alias it used. If it is not `s02-pilot`, add `--alias <name>` to every command below.
- Two emails arrive: **AWS Notification - Subscription Confirmation** (click *Confirm subscription*) and the **Cognito invite** with a temporary password.

```sh
node scripts/start-live-dashboard.mjs --profile <p>                             # then open http://localhost:4174
```

Sign in with the temporary password, set a new one, scan the TOTP QR code and enter the code. **T3 = console shows your account.**

## 3. Real-time detection test (about 15 min, mostly waiting)

```sh
node scripts/send-demo-burst.mjs --profile <p>        # 60 messages over about 4 minutes to Credit Guard's own demo queue
```

Within about **4–10 minutes** of the burst starting you should get an **incident email**. The console should then show a Lambda incident proposing reserved concurrency 0, with evidence and an explanation. Write down the burst start time and the email time.

**Optional safety check, no write happens:** click **Approve**. The install is dry-run and disarmed, so the executor must **refuse** and the function must stay unchanged. Do **not** run `arm-s02.mjs` on your account for this test.

## 4. Uninstall (5 min)

```sh
node scripts/uninstall-guard.mjs --account <your-12-digit-id> --include-demo-workload --profile <p>          # plan
node scripts/uninstall-guard.mjs --account <your-12-digit-id> --include-demo-workload --profile <p> --apply  # delete
```

Check that CloudFormation has no `CreditGuard*` stacks left, and that the S3 bucket `credit-guard-<alias>-...` is gone. Your own Lambda functions and EC2 instances are never changed by install or uninstall.

## 5. Report template (paste back, no identifiers)

```text
Credit Guard teammate install report
Date/time (IST):
OS / Node / pnpm / AWS CLI versions:
Account plan: Free (credits left: USD __) | Paid (budget USD __)
Bedrock Nova Micro access: yes | no | unknown

Timing
  clone -> build done (T1):            __ min
  build -> "installed" (T2):           __ min
  installed -> signed in with MFA (T3): __ min
  TOTAL clone -> console:              __ min   (target < 15)

Discovery (copy the setup summary lines, names are fine if not sensitive)
  Lambda monitored / skipped arm64 / over cap: __ / __ / __
  EC2 instances discovered: __
  Anything PROTECTED or opt-in: __

Real-time test
  burst start (UTC):         __
  incident email (UTC):      __   -> latency __ min
  console showed incident:   yes | no
  explanation source shown:  strands | deterministic
  Approve in dry-run refused, function unchanged: yes | no | skipped

Uninstall
  stacks deleted: yes | no      bucket deleted: yes | no

Errors or confusing steps (exact message, which step):
```

Send the report to the team. We record it as claims row P6 with the measured times.
