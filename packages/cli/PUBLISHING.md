# Credit Guard releases

1. Open [GitHub environments](https://github.com/PushkarJaiswal06/aws-creditGuard/settings/environments). Create or edit `npm`. Under deployment branches and tags, use selected branches and tags. Allow branch `main` and tag `v*`. Restrict who can push to main and create release tags.
2. Open [npm package settings](https://www.npmjs.com/package/@pushkar06/credit-guard/access). Under Trusted Publisher choose GitHub Actions. Enter owner `PushkarJaiswal06`, repository `aws-creditGuard`, workflow filename `npm-publish.yml`, environment `npm`. Allow direct publishing. Keep 2FA enabled. No stored npm or AWS credentials are needed.
3. In [Credit Guard CLI](https://github.com/PushkarJaiswal06/aws-creditGuard/actions/workflows/npm-publish.yml), select Run workflow on main after setup. Check both jobs. If publishing previously failed because trust was missing, run it again from current main.

Branches and pull requests build, typecheck, test, synthesize, pack and exercise an isolated install with mocked AWS. The publish job only receives the checksum-verified archive. Main submissions use the base from release.json and a unique `-next.RUN.ATTEMPT` suffix. Push a fresh stable tag such as `v0.1.0` on a reviewed commit only when ready for `latest`. Never reuse a published version. Avoid rerunning old commits since this can move a tag backwards.

After npm finishes automated validation, verify with `npm view @pushkar06/credit-guard dist-tags`. Test with `npx --yes @pushkar06/credit-guard@next --help`. Publication leaves installed AWS stacks unchanged. Teammates with Node 22+, AWS CLI v2 and an authenticated deployment profile can preview setup and confirm interactively with

```sh
npx --yes @pushkar06/credit-guard@next setup --profile team --with-demo-workload
```

Replace team with the local profile. Paid accounts also require `--monthly-budget USD` with a numeric amount. Confirming creates billable infrastructure.
