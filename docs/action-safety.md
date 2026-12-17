# Approval, execution and recovery

Setup defaults to Ask mode and dry-run. Show the human the target, requested change, estimated avoidable spend, charges that continue, operational impact and recovery limits. A restart restores eligible configuration or service state. It cannot restore a lost session or erase interruption.

| Catalog entry | Eligible targets and checks | Verify and undo |
| --- | --- | --- |
| Stop standalone EC2 | Opted-in EBS-backed test instance, expected state running. Exclude instance-store workloads, managed groups, protected tags and active protected slots. Check stop protection and scope. | Verify stopped. Show residual EBS/address cost. On explicit undo check the state/version again, start and verify running plus workload health when available. Public IP or RAM may change. |
| Set Lambda concurrency cap | Opted-in function, known trigger type, reserved/provisioned state and retry behavior. Show queuing, throttling and possible dropped work. | Verify exact configured cap and subsequent metrics. Restore prior value, including the distinction between absent and zero. Never promise replay of lost requests. |
| Pause eligible RDS | Check engine, topology, maintenance and supported stop behavior. Show restart deadline and ongoing storage. | Verify stopped and record restart deadline. Restart on authorized undo and verify available. |
| API throttling | Explicit stage/route opt-in, known settings, effect on other users and recoverable pre-state. | Verify settings and restore only if they still match the Guard's change. |
| NAT, egress, log spikes, ambiguous Bedrock caller | Investigate and recommend. Require high-confidence attribution to a separately eligible caller for a cap. | Informational actions need no AWS write. Resource deletion stays outside the executor. |

AWS service details must be checked for the selected configuration. [EC2 stop/start](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/Stop_Start.html) · [Lambda concurrency](https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html) · [RDS stop](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_StopInstance.html)

## Action lifecycle

1. Validate the immutable proposal. Derive its digest from canonical account, region, target, action, parameters, pre-state version, policy version and expiry. Treat model output, resource names, tags and messages as untrusted data.
2. Authenticate approval, bind it to that digest, and consume it once with a conditional write. Authorize the operator for the account and action. Decline, expiration or a changed proposal requires a new decision.
3. Immediately before mutation reload current state, protect tags, maintenance window, self-protection, global pause, mode, policy and scope. Evaluate Cedar default deny. Fail closed on policy errors or stale state. Keep read permissions and narrowly scoped write roles separate. Use resource wildcards only where AWS APIs require them for explicitly named operations. [IAM examples](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ExamplePolicies_EC2.html)
4. Save pre-state and an operation record before invoking the catalog handler. Bind each attempt to one idempotency key. Following timeouts read the observed state before deciding to retry. Acknowledge ambiguous outcomes, hold further mutations and preserve evidence for the operator.
5. Verify observed state, then assess burn over an appropriate observation window. A configuration change and a measured reduction are distinct outcomes. Compensate a known partial change only when safe and still authorized. Conflict with an operator change ends automatic recovery.
6. Append decision and result to an ordered audit stream. Hash chaining can reveal inconsistent history relative to a trusted checkpoint. Track independently anchored checkpoints as an extension. Redact account IDs, raw events and secrets from exported evidence.

## Standing permission

After three clean approvals for the same action class and scope, propose a narrow versioned policy with targets, limits and expiry. A human accepts it explicitly. Revocation, policy expiry, global pause and protected resources take precedence on every attempt. Emergency braking needs separate opt-in, timeout and an allowlisted reversible action. Model access confers no execution permission. See A01–A09 in the [verification plan](verification.md).
