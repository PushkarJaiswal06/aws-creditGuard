# Teammate install checklist (second-account test, claims row P6)

Goal: prove that Credit Guard installs on an account we did not build it in, with one command, and starts watching in real time. You run everything with **your own** AWS credentials on **your own** laptop. Do not share keys, account IDs or emails in chat or in the repo: send only the report at the bottom.

Time budget: about 30 minutes of your time. The install target is **under 15 minutes** from command to signed-in console.

## Recommended: npm only, about 30 minutes (Dec 20 R30)

Needs Node 22+, AWS CLI v2 and an authenticator app. No checkout, Git or pnpm. Everything runs in `us-east-1` with **your** credentials on **your** laptop; keys never leave it.

| Step | Command (PowerShell or bash) | What it does |
| --- | --- | --- |
| 1. Sign in once as root or an admin | `aws login --profile team --region us-east-1` | Uses your existing account login |
| 2. Create the deployer | `npx --yes @pushkar06/credit-guard@next iam --apply --with-demo-workload --profile team` | Creates 3 policies and user `credit-guard-deployer-guard`; saves its key only to local profile `credit-guard-guard`. Type `create ####` (last 4 of your account) to confirm |
| 3. Install | `npx --yes @pushkar06/credit-guard@next setup --profile credit-guard-guard --scoped-iam --with-demo-workload` | Preview, then type `install ####`. Enter your email when asked |
| 4. Finish sign-up | Confirm the SNS email; open the Cognito invite; set up MFA; open the printed Dashboard URL | Console shows your demo Lambda, credits and coverage |
| 5. Make a spike | `npx --yes @pushkar06/credit-guard@next demo burst --profile credit-guard-guard` | 60 messages to the demo queue over ~4 min. Incident + email in ~4–10 min |
| 6. Safety check | In the console, click **Approve** | Refused: dry-run is on. Nothing changes |
| 7. Go live (≤60 min) | `npx --yes @pushkar06/credit-guard@next demo live --minutes 30 --profile credit-guard-guard` | Dry-run off and the demo Lambda armed, read back. Type `arm ####` |
| 8. Act | Approve the proposal (MFA) → Lambda console shows reserved concurrency 0 → **Request Undo** | Pause verified by read-back; Undo restores the original setting |
| 9. Back to safe | `npx --yes @pushkar06/credit-guard@next demo safe --profile credit-guard-guard` | Disarmed and dry-run on, read back |
| Check any time | `npx --yes @pushkar06/credit-guard@next demo status --profile credit-guard-guard` | Read-only |
| After submission | `… uninstall --profile credit-guard-guard`, then `… iam --remove --profile team` | Removes stacks, then the user, keys and policies |

The generated boundary lets Credit Guard's own roles change only resources tagged `credit-guard:opt-in=true` (the demo Lambda), never `credit-guard:protected=true` resources or the Guard itself. Every action still needs your MFA approval, a Cedar allow and a fresh live check.

If step 7 reports a Lambda concurrency limit, your account's regional limit is too low to reserve concurrency; record it and stop there (steps 1–6 still prove the second-account install).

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
