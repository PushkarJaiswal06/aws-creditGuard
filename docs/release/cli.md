# Credit Guard CLI release candidate

The CLI installs the response stack and hosted console in a separate account in us-east-1. This is an unpublished npm tarball. The registry name is provisional. Do not use the live pilot account for a release test. Never share a profile, state directory or keys.

## Teammate test · FR-01 and P6

Use Node 22, npm, AWS CLI v2 and your own authenticated non-root deployment profile. The account needs the permissions in the [teammate checklist](../planning/teammate-install-checklist.md) plus permission to create the hosted console stack and its Lambda Function URL. Have an authenticator ready. A deployment can use AWS credits. The Paid monthly budget is an input to the forecast, not a spending cap.

Download the reviewed tarball into an empty directory. Confirm its SHA-256 against the release owner's copy. No Git, pnpm, TypeScript or local dashboard server is needed. npm downloads pinned CDK runtime dependencies on the first run.

```sh
npx --package=./credit-guard-cli-0.1.0-rc.1.tgz credit-guard setup --profile team --with-demo-workload
```

Omit the demo flag to use existing x86 Lambda functions. The installer currently needs at least one eligible Lambda. Use `--monthly-budget 20` for a Paid account with a USD 20 budget. Use `--no-ec2` to omit EC2 and `--no-schedule` to leave investigation disabled. The installer asks for an operator email and previews coverage. Confirm only if the profile, account suffix and target list match. The operator receives SNS and Cognito emails. Confirm the subscription and sign in with MFA at the printed HTTPS URL. A live sign-in and elapsed time on another account remain required for P6.

For repeated commands, install once in an empty folder instead of repeating the tarball path.

```sh
npm install --ignore-scripts ./credit-guard-cli-0.1.0-rc.1.tgz
npx credit-guard discover --profile team
npx credit-guard status --profile team
npx credit-guard dashboard --profile team
```

- Discovery previews the current eligible inventory. It does not update the installed fleet. Only already opted-in targets and the optional dedicated demo are candidates for intervention. Up to 20 x86 Lambdas and 20 EC2 instances per sweep are covered. No command arms workers.
- Dashboard prints the URL. Status reads the two stack states and investigation rule. These do not measure investigation success.
- `npx credit-guard upgrade --profile team` redeploys the installed CLI version's console and workers against the saved target list. Install the reviewed newer tarball first. Upgrade only when no remediation is active. It does not migrate trusted configuration or refresh discovery.
- `npx credit-guard uninstall --profile team` previews removal and asks for confirmation. It removes the CLI's recorded stacks, incident data, artifact bucket and any dedicated rehearsal stack created by setup. It checks stack IDs and refuses unknown bucket keys. Unrelated workloads are outside the uninstall path. Review retained resources and billing separately.
- Keep the original local receipt and private files in `~/.credit-guard/<account>/us-east-1/<alias>/`. The default alias is `guard`. Do not share that directory. A partial install can leave billable resources. Inspect status and CloudFormation events before retrying. Missing or mismatched ownership records require manual review. Never delete the receipt to bypass a check.
- Noninteractive setup, upgrade and removal require both `--apply` and `--confirm <full-account-number>`. Never put real identifiers in tracked examples or public evidence.

## Release preparation · maintainer only

Use a clean, verified checkout after the console and safety changes land. Do not build in a teammate's active checkout. From the repository root in PowerShell:

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test
$stage = node packages/cli/build.mjs
if ($LASTEXITCODE) { throw "Staging failed" }
$pkg = npm pack "$stage" --pack-destination packages/cli/dist --ignore-scripts --silent
if ($LASTEXITCODE) { throw "Packing failed" }
$archive = Join-Path "$PWD/packages/cli/dist" $pkg
tar -tf $archive
Get-FileHash $archive -Algorithm SHA256
$trial = Join-Path $env:TEMP ("cg-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory $trial | Out-Null
npm install --prefix "$trial" --ignore-scripts --no-audit --no-fund "$archive"
if ($LASTEXITCODE) { throw "Clean install failed" }
node packages/cli/test/smoke.mjs "$trial/node_modules/@credit-guard/cli"
```

Only the staged package is distributable. The repo root remains private. The staging adapter checks the script shapes it rewrites and fails when its integration points drift. It redirects build and CDK CLI steps to bundled artifacts and the CDK application. Review any script changes before rebuilding. The standalone CLI tests run independently from the root test suite.

The test preload substitutes AWS CLI responses, blocks network sockets and skips DynamoDB apply and verify calls. It runs real template synthesis, asset packaging, bootstrap dry-run validation and console template generation. It is excluded from the npm release. A test pass does not establish live AWS permissions, pricing availability, successful bootstrap, notifications or hosted login. Record real timings and cleanup separately. No registry publishing or production deployment is part of this procedure.
