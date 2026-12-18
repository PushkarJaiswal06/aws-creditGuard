# Credit Guard · Agentic Context Memory

> Maintained before and after each implementation turn to preserve exact verified state, commit history, active constraints, and next steps.

## 1. Current Git & Verification Baseline

- **Branch / Remote**: `main` -> `origin/main` (`https://github.com/PushkarJaiswal06/aws-creditGuard.git`)
- **Latest Pushed Commit**: `abc40ae` (`feat(estimator,docs): add 12-meter catalog, reconciliation, policy/brake tests, and R15 register updates`)
- **Prior Checkpoint Commits**: `fb8ace0` (AWS status), `c7301f7` (Project Bible), `4e16378` (S02 cloud workers & scheduled investigator), `15c9927` (Operator dashboard HTTP app)
- **Latest Verified Run (19/19 test files, 110/110 tests)**:
  - `pnpm build` (`tsc -b`, `bundle:lambda`, `bundle:workers`): **passed** (`0`)
  - `pnpm typecheck`: **passed** (`0`)
  - `pnpm test`: **19 test files, 110 tests passed** (`0`)
  - All 6 demos (`demo:json`, `demo:collector:json`, `demo:view:json`, `demo:ingest:json`, `demo:investigate`, `demo:response`): **passed** (`0`)
  - All 3 CDK synths (`pnpm synth:infra`, `node infra/dist/synth-cli.js --s02`, `node infra/dist/s02-deploy-app.js`): **passed** (`0`)

## 2. Live AWS & Environment Constraints

- **Free-plan credits**: USD 140 remaining, expires `2027-03-14T18:55:57Z` (USD 5 test ceiling).
- **Lambda concurrency**: Regional quota = 10 (`CASE_OPENED` for 1,001); keep `CREDIT_GUARD_MUTATIONS_ENABLED="false"`.
- **Bedrock Nova Micro**: `NOT_AUTHORIZED` / `Operation not allowed` in `us-east-1`; keep deterministic fallback enabled.
- **EC2 S01 pilot**: Live verified in `us-east-1` (`R14`, 4 redacted events, `USD 0.011276712329/hr`, cleaned up).

## 3. Active Implementation Plan

- **Plan 1 (`FR-01 / FR-25` · Complete)**: One-command install & reachable dashboard runner (`pnpm start:dashboard`, [services/dashboard/src/cli.ts](file:///d:/Code/credit-guard/services/dashboard/src/cli.ts), [scripts/install-and-verify.ps1](file:///d:/Code/credit-guard/scripts/install-and-verify.ps1)) wired to `runLocalReplay()`, `InMemoryDynamoDbResponseStore`, and `createS02WorkerHandlers` with `mutationsEnabled: false`, verified end-to-end over HTTP `fetch`.
- **Plan 2 (`EXT-05 / EXT-06` · Next)**: Multi-region collectors & S03 Bedrock/NAT/RDS scoped adapters behind `createSdkScopeExecutor`.
- **Plan 3 (Live AWS)**: Deploy `infra/src/s02-deploy-app.ts` after Codex/human authorization and AWS quota/Bedrock resolution.
