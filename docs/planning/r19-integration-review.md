# R19 integration review

The scheduled Lambda investigator now constructs a Standard Step Functions execution from a persisted eligible incident revision. The runtime builds a real SFN SDK starter when the stack provides CREDIT_GUARD_STATE_MACHINE_ARN. The regression suite covers repeated scheduled sweeps and protected-workload suppression. The existing packaged-worker ASL test separately exercises the approval, Cedar, action, verification and undo path with injected AWS dependencies.

## Next integration gates

- Connect the bootstrap helper to an executable, scoped admin entry point. Validate actual funding, prices, workload intent, control state and operator claims before enabling the schedule. The helper and readiness report currently exist as library functions. Verify all writes succeeded and read them back. The scheduled handler currently defaults to a dry-run proposal. Derive its execution mode from fresh trusted controls, keeping arming independently enforced in the executor.
- Connect the scheduled result and execution history to an authenticated operator UI using the durable incident and proposal records. The local demo UI has a separate in-memory scenario. Confirm real Cognito sign-in, trusted actor provisioning, and an operator-facing notification link that can actually open the incident. A GET navigation to a POST-only approval API cannot approve an action.
- Strengthen handoff recovery in scheduled-investigation.ts. A failure to record the handoff is currently swallowed; a successful StartExecution followed by a crash can repeat the notification. Persist the handoff before notification dispatch with a separately retryable delivery record. Verify a recovered execution matches the exact intended input before accepting ExecutionAlreadyExists. Test crash after send and before persistence. Do not mark investigation itself as executed-verified when no resource operation has occurred.
- Confirm SQS queue-age telemetry is collected via CloudWatch's ApproximateAgeOfOldestMessage metric. SQS GetQueueAttributes cannot provide this metric. Keep gaps visible and compare settled, operation-bound windows.
- Review the actual dedicated pilot target with the read-only preflight. Validate the quota, model authorization and cost envelope. Live action is subject to separately authorized mutation as required by AGENTS.md.

## Codex implementation

Added the matching @aws-sdk/client-sns dependency and a scoped SNS adapter in services/response/src/sns-client.ts. The scheduled worker creates the adapter when the deployment provides the topic and approval URL. The standard topic uses a fixed subject and preserves the incident payload. SNS publish latency and receipt latency remain separate. Delivery deduplication still requires durable recovery as described above.

## Workstream ownership

Antigravity should prioritize the bootstrap, scheduled handoff recovery and real authenticated operator data path. Codex owns the SNS SDK adapter and the earlier standalone pilot preflight. Keep the live S02 acceptance open until the actual AWS proof. Run all demos and synth paths against the final combined tree before committing.
