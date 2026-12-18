# Credit Guard · Claims & Evidence Ledger

Every metric, latency, cost, and behavior shown in the demo video and writeup must carry one of these tags:
- **`LIVE-MEASURED`**: Observed directly from real AWS API/event execution.
- **`FIXTURE`**: Produced from deterministic synthetic fixtures in `tests/` or local replay.
- **`MODELED`**: Calculated from versioned rates and observed/fixture inputs (not an AWS invoice).

| Claim | Tag | Source / Evidence |
|---|---|---|
| EC2 S01 real lifecycle events (`pending`, `running`, `shutting-down`, `terminated`) in `us-east-1` | `LIVE-MEASURED` | `R14` (`07d6a15` / `aws-pilot.md`) |
| EC2 event-to-arrival / processing latencies (`4s, 1s, 0s, 0s` across 4 events) | `LIVE-MEASURED` | `R14` (`aws-pilot.md`) |
| EC2 `t3.micro` + `8 GiB gp3` hourly burn `USD 0.011276712329/hr` | `MODELED` | `R14` using live AWS Price List (`ec2-price-list-20261218T153504Z`) |
| Free-plan credit balance `USD 140` remaining (up from `USD 100` initial in `aws-pilot.md` after `+USD 40` Free-plan activity credit), expiry `2027-03-14T18:55:57Z` | `LIVE-MEASURED` | Live Free Tier API (`integration-resume.md`, `status-and-aws-next.md`) |
| Regional Lambda concurrency quota `10` (`1,001` `CASE_OPENED`) | `LIVE-MEASURED` | Service Quotas API (`status-and-aws-next.md`) |
| Bedrock Nova Micro `Operation not allowed` / `NOT_AUTHORIZED` | `LIVE-MEASURED` | Live `Converse` & `InvokeModel` probes (`status-and-aws-next.md`) |
| S02 rehearsal spike (`$30.12/hr`, `$359.99` 12h avoidable), livestream preservation, Pause (`0`) / Cap (`2`) & Undo (`null`) | `FIXTURE` / `MODELED` | `runLocalReplay()`, `s02-approval-verification-undo.test.ts`, `s02-cloud-workers-cedar-telemetry.test.ts` |
| S03 Bedrock token attribution & extended 12-meter calibration (`<=15%` error) | `FIXTURE` / `MODELED` | `catalog-and-reconciliation.ts`, `extended-catalog-reconciliation-policy.test.ts` |
| One-command local install & verification (`pnpm install:verify`) in `71.9s` (`19` files, `110` tests) | `LIVE-MEASURED` (local) | `R16` (`scripts/install-and-verify.ps1 -Offline`) |
