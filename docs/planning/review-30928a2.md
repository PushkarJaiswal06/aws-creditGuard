# Credit Guard engineering review through 30928a2

**Decision — continue offline development. Hold S02 deployment and mutation.** The team can demonstrate a local rehearsal and show historical evidence from the separate read-only EC2 pilot. A fresh installation cannot yet take a real Lambda incident through authenticated approval, action, verification and recovery.

## Scope and evidence

Reviewed the nine commits after fb8ace0 through 30928a2 on main, spanning 61 changed files. The remote-tracking branch already contained these commits. No new deployment, quota change, model invocation or AWS write was performed. The earlier S01 pilot and account observations come from aws-pilot.md and claims-ledger.md. Recheck access, quota, credit balance and dates before reusing them.

The supplied 109-test summary is an earlier checkpoint. R16 and R17 report 110 tests. R18 reports 111 and still calls the UI uncommitted, now superseded by 30928a2. The saved summaries and implementation were available for review. No separate attributable Claude or Gemini conversation export was found. The conclusions below assess the recorded claims regardless of author.

Independent checks on the current checkout passed

- pnpm build, pnpm typecheck and pnpm test, 111 tests across 19 files.
- Four estimator CLI JSON modes parsed successfully, including collector, view and EC2 ingestion. Both response and investigation demo scripts exited successfully.
- Offline EC2 and S02 template synthesis and S02 deployment app synthesis succeeded. Git diff whitespace check passed for the nine commits.
- A separate loopback HTTP probe used an ephemeral in-memory demo server. Both state routes returned 200 without authentication. A POST to onboarding changed the account mode to paid without authentication. All three returned wildcard origin headers. The server was closed after testing.

These checks used the existing dependency installation. A fresh checkout, browser interaction, mobile layout, AWS permissions and deployed workflow were outside this run. This is a source and contract review, not a certification of every execution path.

## Release blockers in execution order

1. **Fresh stack has no complete incident-to-execution path.** The timer in infra/src/s02-response-stack.ts:663–670 invokes services/response/src/scheduled-investigation.ts:109–141, which requires intent, prices and funding. The admin write list at stack line 257 omits PRICE and FUNDING. No deployed bootstrap writer was found for those snapshots. The investigator saves a result and audit at lines 268–317. No production StartExecution caller was found. Add a scoped configuration writer, readiness gate and durable, deduplicated handoff from an eligible revision to a Standard execution. Keep model output advisory. Test an empty table, then bootstrap, repeat the same sweep, crash between persistence and start, and prove exactly one approval wait. Protected, stale and incomplete observations must never open a write path.

2. **Approval callbacks lack a matching IAM grant.** infra/src/s02-response-stack.ts:330–338 groups SendTaskSuccess and SendTaskFailure with history reads on specific ARNs. The [AWS action table](https://docs.aws.amazon.com/service-authorization/latest/reference/list_stepfunctions.html) lists no resource type for those callback actions. Separate them into a dedicated callback-only statement with Resource set to the wildcard required by AWS. Restrict the role, token access and invocation path. Keep execution history reads scoped to this workflow. Test success and decline with disposable callback tasks and prove the investigator cannot read callback records.

3. **Recovery can silently drop an undo.** services/response/src/s02-lambda-workers.ts:138–154 treats any non-running execution or any TaskSucceeded event in the latest 50 as acceptance. Lines 935–956 then consume the callback and mark delivery. An earlier cap success can satisfy this check while the workflow is waiting for undo. Correlate the exact wait attempt, phase and outcome using linked, paginated history and a durable decision identifier. Distinguish timeout, rejection, aborted, unknown and delivered. Do not report reconciliation until conditional persistence succeeds. Test unrelated task success, expired waits, history read failure and concurrent retries.

4. **Retry loses the undo payload.** The initial call at s02-lambda-workers.ts:796–803 includes undoRequest. The retry at 990–1001 sends IDs and digest instead. services/response/src/workflow.ts:262–264 and 314 require the nested request and actor. Persist the validated, bound request privately and use one callback serializer for both delivery paths. Reject missing actor or mismatched digest. Test first send failing, process restart, retry, ASL input resolution and exact restoration of null, zero and positive prior limits.

5. **The advertised one-hour arming boundary is incomplete.** s02-lambda-workers.ts:1090–1109 and 1237–1250 allow the arming check when both fields are absent and accept any future expiry on an ARN match. The synthesized defaults disable mutation. Require a matching target, valid issue time and expiry, maximum 60-minute lifetime, fresh control checks at the write and explicit handling of expired rollback authority. Test missing fields, wrong ARN, future issue time, 61 minutes and expiry between approval and write. Never bypass global pause for undo.

6. **Verification lacks reliable before-and-after evidence.** s02-lambda-workers.ts:1161–1190 reads the latest sample without binding it to the action time. The production sample writer is in production-telemetry.ts:278 during follow-up. A first run may lack a baseline and a retry may see its own previous post-action sample. The resolver at 1386 needs CREDIT_GUARD_SQS_BASE_URL, absent from the stack environment. Persist a scoped pre-action sample keyed by operation, resolve a trusted queue, and compare settled non-overlapping windows. Missing queue data must remain unknown. Test delayed metrics, backlog growth, missing permissions, retry and post-undo recovery.

7. **The local console cannot be exposed as a multi-user service.** services/dashboard/src/server.ts:33–36,112,146–223 uses wildcard CORS, shared mutable state, unauthenticated reads, onboarding and sign-out. The approval route has separate identity checks. Keep the simulator loopback-only. Authenticate and authorize every sensitive route, restrict origins, isolate users and accounts, persist settings and test two independent sessions. Verify actual API Gateway claims against s02-lambda-workers.ts:385–481, including MFA assurance, roles and trusted actor mapping. Pool MFA alone is insufficient evidence that these fields reach the worker. Preserve fail-closed behavior.

8. **The UI reports restoration before proof.** services/dashboard/src/cli.ts:305–394 creates the undo path and advances earned approvals on acceptance, then sets undone on accepted undo. The handler at s02-lambda-workers.ts:815–820 can accept registration following a failed send. IncidentWorkspace.tsx:166–171,247 presents verification. Drive state from durable workflow outcomes, distinguish registration, dispatch, application, read-back, measured effect and rollback. Test accepted with delivery pending, failed action, human drift, missing data and an unverified undo. Only verified eligible operations count toward standing permission.

## Evidence and product accuracy

- HeroStrip.tsx:16–65 substitutes 140, 72%, 28%, a default paid budget and a protected reserve of 45. Missing burn can become zero. Keep fixtures in demo inputs. Render unknown with a reason, handle zero distinctly, and compute the ring from a stated denominator. Test a different grant, exhausted credits, missing prices, no protected workload and a Paid account without a budget.
- services/estimator/src/catalog-and-reconciliation.ts:44–73 fixes both modeled and reference costs in the test data. A broken pricing engine can still pass all ten comparisons. Feed versioned usage through the estimator, archive independent reference inputs and verify a rate perturbation fails the benchmark. Lines 207–259 give protected workloads zero spend and apply inline prices across regions. Price usage independently of protection, match region, unit and model, and return unsupported coverage for unknown rates.
- services/response/src/policy-and-notifications.ts:26–57 trusts a supplied count. The offer and timed brake helpers lack a demonstrated production lifecycle. Derive eligibility from scoped, consecutive verified audit outcomes. Require explicit acceptance, expiry and revocation checks. Keep automation disabled until exercised.
- The optional SNS topic at infra/src/s02-response-stack.ts:746–753 has no operatorEmail input in s02-deploy-app.ts and no production publish caller was found. The timer in policy-and-notifications.ts:245–266 measures publish latency. Measure receipt separately, correlate the incident and deduplicate retries. Keep private tokens out of messages.
- scripts/install-and-verify.ps1 installs, builds, tests and synthesizes. It does not provision an account or host the console. scripts/teardown.ps1 uses forced destroy and relative cleanup paths. Pin the project root and identity, verify ownership, preview resources, inventory retained data and measure a clean install through first usable dashboard and teardown.

## Traceability against the design

Read product.md, walkthrough.md, architecture.md, system-design.ipynb and the Project Bible as the goal. Use action-safety.md and verification.md for acceptance. Compare ec2-ingestion.md with aws-pilot.md. Use team-workspace.md, antigravity-handoff.md and handoff.md for ownership. The planning register, full-status-matrix, agentic-context-memory, team brief, remaining-work, integration-resume and status-and-aws-next describe different checkpoints. Prefer evidence-log and claims-ledger for provenance and this review for unresolved gaps. The team-defined scenarios supplement the supplied Bible.

| Scope | Evidence and remaining acceptance |
|---|---|
| S01, FR-03/07, V2 | Historical live read-only lifecycle evidence. Idle classification and safe proposal tests are local. No live stop and restore proof. |
| S02, FR-05/06/10/12/14–19/22, V7/9/10 | Local detection, proposal, Cedar, executor and state machine components. Blockers 1–8 prevent end-to-end sign-off. Test benign traffic, duplicate delivery and protected livestream under a real schedule. |
| S03, FR-04/09/24, EXT-04/05, V5/6/8 | Extended service examples and drift arithmetic only. Require independent calibration, ambiguous caller handling, frozen forecast replay and comparable billed data. RDS action remains deferred. |
| S04/S05, FR-08, EXT-01/02/03, V4 | Local Free expiry and Paid grant/cash calculations. A historical Free balance read exists. Verify refresh, stale coverage and actual account switching through persistence. |
| FR-01/02/25, V1 | Local React console and tooling. Fresh deployment, authentication, reload persistence, keyboard and 390px browser checks open. |
| FR-11, V3/11 | Single Strands investigator and deterministic fallback fit the architecture. Scripted tests do not prove live Bedrock. Last recorded model access was blocked. |
| FR-13, EXT-06 | Dashboard examples and notification helpers. Delivery, cross-region isolation and optional chat still open. |
| FR-20/21/23 | Policy helpers and local audit checks. Require durable opt-in, revocation, timeout, independent checkpoint and tamper evidence across restart. |
| FR-26, V16 | Monitor cost is modeled. Capture actual request counts, interval, price versions and cost against the target. |
| A01–A04 | Rerun protection, pause, authentication and replay denials through deployed boundaries. Verify no writes and correlated audit. |
| A05–A07 | Add the recovery tests above, untrusted metadata cases and human changes before action and rollback. |
| A08–A09 | Demonstrate expired and broadened permission refusal, rollback conflict and audit break detection from retained evidence. |
| V12/14 | Team owns eligibility, rules, dated build evidence and submission. V13 and V15 are absent from verification.md. Do not infer a pass. |

## Next assignment for Antigravity

Start with failing tests for findings 3–5 and 8. Fix callback correlation, replay payload, arming and UI truthfulness in separate reviewable diffs. Next address IAM, bootstrap, workflow start, telemetry and authenticated persistence. Then replace UI constants and calibration data, wire notifications and prove installation and cleanup. Keep Ask and dry-run defaults. Leave implementation uncommitted for review. Return changed files, requirement IDs, before/after test output and remaining assumptions. Do not deploy or mutate AWS as part of this handoff.
