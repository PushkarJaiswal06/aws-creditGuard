# Teammate install checklist (second-account test, claims row P6)

Goal: prove that Credit Guard installs on an account we did not build it in, with one command, and starts watching in real time. You run everything with **your own** AWS credentials on **your own** laptop. Do not share keys, account IDs or emails in chat or in the repo: send only the report at the bottom.

Time budget: about 30 minutes of your time for the install and detection test, plus about 45 minutes, mostly waiting, for the live Pause and Undo. The install target is **under 15 minutes** from command to signed-in console.

## Recommended: npm only, about 75 minutes including waits (Dec 20 R30)

Needs Node 22+, AWS CLI v2 (2.32+ for `aws login`) and an authenticator app. No checkout, Git or pnpm. Everything runs in `us-east-1` with **your** credentials on **your** laptop; keys never leave it.

Pin the version that matches commit 3299a28 (CLI from ce3f721 plus the Bedrock spend detector), so a cached older `@next` cannot be used (older builds lack `iam --apply`, `demo` and Bedrock):

```powershell
$V = "@pushkar06/credit-guard@0.1.0-next.10.1"     # bash: V=@pushkar06/credit-guard@0.1.0-next.10.1
```

**Order matters.** A proposal keeps the dry-run state it was created with: a dry-run proposal is always refused, even after you arm. Only one proposal per function is open at a time, and it lasts about 30 minutes. So the live Pause needs a **fresh burst after** `demo live`, once the dry-run proposal has expired.

| Step | Command (PowerShell; in bash use `$V` the same way) | What it does and what to check |
| --- | --- | --- |
| 1. Sign in once as root or an admin | `aws login --profile team --region us-east-1` | Uses your existing account login. Check: `aws sts get-caller-identity --profile team` |
| 2. Create the deployer | `npx --yes $V iam --apply --with-demo-workload --profile team` | Creates 3 policies and user `credit-guard-deployer-guard`; saves its key only to local profile `credit-guard-guard`. Type `create ####` (last 4 of your account) |
| 3. Install (time it) | `npx --yes $V setup --profile credit-guard-guard --scoped-iam --with-demo-workload` | Preview, then enter your email and type `install ####`. A Paid account is asked for a monthly budget |
| 4. Finish sign-up | Confirm the SNS email; open the Cognito invite; set a password and MFA; open the printed Dashboard URL | Console shows your demo Lambda, credits and coverage. Check: `npx --yes $V status --profile credit-guard-guard` (both stacks complete, schedule ENABLED) and `npx --yes $V demo status --profile credit-guard-guard` (`lambda=false`) |
| 5. Baseline | `aws lambda get-function-concurrency --function-name credit-guard-s02-pilot-rehearsal --profile team` | Returns `{}` (not set). Reuse this command as the read-back below |
| 6. Detection, dry-run | `npx --yes $V demo burst --profile credit-guard-guard` | Type `send ####`. 60 messages over ~4 min. Incident email and console proposal (reserved concurrency 0) in ~4–10 min. Note burst start and email time |
| 7. Safety check | In the console, click **Approve** (MFA) | Refused: dry-run is on. Read-back still `{}` |
| 8. Wait ~30 min | `npx --yes $V demo status --profile credit-guard-guard` | Let the dry-run proposal expire before step 9. To save time you may skip steps 6–8 and go straight to step 9 |
| 9. Go live (≤60 min) | `npx --yes $V demo live --minutes 45 --profile credit-guard-guard` | Type `arm ####`. Must print `ARMED (read back)`: dry-run off, the demo Lambda armed |
| 10. Fresh spike | `npx --yes $V demo burst --profile credit-guard-guard` | New proposal created with dry-run off. Incident email in ~4–10 min |
| 11. Act | Approve the new proposal (MFA) → read-back shows `"ReservedConcurrentExecutions": 0` → **Request Undo** (MFA) → read-back `{}` | Pause and Undo each verified by read-back |
| 12. Back to safe (always, also after any failure) | `npx --yes $V demo safe --profile credit-guard-guard` | Must print `DISARMED and dry-run ON (read back)` |
| After submission | `npx --yes $V uninstall --profile credit-guard-guard`, then `npx --yes $V iam --remove --profile team` | Type `remove ####` each time. Removes stacks, then the user, keys and policies. Check: no `CreditGuard*` stacks left and `aws iam get-user --user-name credit-guard-deployer-guard --profile team` returns NoSuchEntity |

The generated boundary lets Credit Guard's own roles change only resources tagged `credit-guard:opt-in=true` (the demo Lambda), never `credit-guard:protected=true` resources or the Guard itself. Every action still needs your MFA approval, a Cedar allow and a fresh live check.

If step 11 reports a Lambda concurrency limit, your account's regional limit is too low to reserve concurrency; run step 12, record it and stop there (steps 1–7 still prove the second-account install).

### Optional: EC2 Stop/Undo (start this before step 2, it needs 30+ idle minutes)

Credit Guard proposes stopping an EC2 instance only when it is tagged `credit-guard:opt-in=true`, has run at least 30 minutes, and stays idle (CPU under 5%, little network) across three 5-minute samples. Launch one small idle instance with your admin profile (default VPC, about USD 0.01/hour, Free-plan eligible):

```powershell
$ami = aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64 --query Parameter.Value --output text --region us-east-1 --profile team
aws ec2 run-instances --image-id $ami --instance-type t3.micro --count 1 --region us-east-1 --profile team --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=credit-guard-demo},{Key=credit-guard:opt-in,Value=true}]" --query "Instances[0].InstanceId" --output text
```

- About 35–40 minutes after launch, an EC2 incident ("idle opted-in instance, stop proposed") and email appear. The proposal lasts 30 minutes. Approving it while dry-run is on is refused with zero writes; after a refusal or expiry a fresh proposal appears about 15 minutes later.
- At step 9 run `npx --yes $V demo live --minutes 45 --ec2 --profile credit-guard-guard` instead; it arms the demo Lambda **and** opted-in EC2. EC2 re-reads dry-run at execution, so an open, unrefused EC2 proposal can be approved once armed.
- Approve (MFA) → read-back `aws ec2 describe-instances --instance-ids <id> --query "Reservations[0].Instances[0].State.Name" --profile team` shows `stopped` → **Undo** (MFA) → `running`.
- Finish with step 12, then terminate it: `aws ec2 terminate-instances --instance-ids <id> --profile team`.

### Optional: Bedrock AI-spend alert (alert only, Credit Guard never changes Bedrock)

Each sweep compares Bedrock token use in the last 15 settled minutes with the previous 24 hours and emails at most one alert per model per hour. Needs Amazon Nova Micro model access in us-east-1 (Bedrock console → Model access, if the first call is denied). Trigger a bounded spike, at most 100 calls, about USD 0.006:

```powershell
curl.exe -sLO https://raw.githubusercontent.com/PushkarJaiswal06/aws-creditGuard/main/scripts/send-bedrock-burst.mjs
node send-bedrock-burst.mjs --profile team --calls 80
```

- Within about 5–15 minutes: a Bedrock alert email and a red "Spike" row for Nova Micro in the console's AI-spend panel. No Approve button: this path never writes.
- With Nova Micro access, the Lambda incident in step 6 also shows explanation source `strands` (Bedrock); without it, `deterministic`.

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
  demo live read back ARMED:                       yes | no | skipped
  fresh burst -> live proposal email (UTC):        __
  Pause read back ReservedConcurrentExecutions=0:  yes | no | concurrency-limit error
  Undo read back {} (not set):                     yes | no
  demo safe read back DISARMED and dry-run ON:     yes | no

Uninstall
  stacks deleted: yes | no      bucket deleted: yes | no

Errors or confusing steps (exact message, which step):
```

Send the report to the team. We record it as claims row P6 with the measured times.
