# Midnight review follow-up for Antigravity

Applies to 30928a2. The supplied material contains two Gemini responses, including a summary of Claude's recommendations. Claude's original review was unavailable. This evaluates those recommendations against the checkout and supplements [the engineering review](review-30928a2.md). No AWS operations were performed.

## Keep the current regression work first

The new review-30928a2-regressions.test.ts covers the intended areas by inspection. Its presence does not establish a passing run. Keep findings 3, 4, 5 and 8 first. Also test an aborted execution, a timed-out undo, a second attempt at the same wait, and a failed conditional delivery update. Require a distinct outcome for each. Confirm the UI stays pending on callback acceptance until durable read-back arrives.

## Decisions on the midnight recommendations

| Recommendation | Review and acceptance check |
|---|---|
| Keep the control path available during a spike | Adopt. The last recorded regional quota was 10. Use three concurrent synthetic invocations as a combined load-generator ceiling across both workloads. Other clients, retries and workers can still consume capacity. Measure throttles and approval latency, stop generating traffic on degradation and prove recovery. Keep the protected workload outside every write allowlist. |
| Use Step Functions direct SDK calls to avoid starvation | Defer. A direct mutation still needs independently enforced policy, target validation, locking, read-back and audit. Approval and verification workers can still starve. Test the complete control path under simulated throttling first. |
| Assume a zero reservation works | Unproven for this account. [AWS Lambda concurrency guidance](https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html) describes both the unreserved pool and throttling. Verify the current quota and exact prior state before any separately authorized scratch test. Stop on an unexpected state or error. Delete a reservation only to restore a previously absent one. Use a dedicated variable such as AwsProfileName instead of overwriting PowerShell's automatic PROFILE variable. |
| Switch immediately to SQS disable | Defer until implemented. The current executor changes function concurrency. Disabling one event source mapping needs its own mapping UUID and queue/function binding, policy, permissions, state checks, handling for in-flight messages, backlog monitoring and conflict-aware restore. Other triggers continue. A denied API call alone does not identify a quota issue. |
| Try a US Bedrock inference profile | Conditional. The stack at infra/src/s02-response-stack.ts:203–209 constructs a regional foundation-model ARN. A profile ID substituted there cannot represent the profile and destination model resources. Confirm permitted processing regions and [profile permissions](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-prereq.html). A CLI success proves only that caller. Require a worker invocation through Strands, validated evidence and measured timing. Preserve model-disabled versus model-unavailable. |
| Assume the investigator role from a shell | Replace. Its trust principal is Lambda at stack line 145. Exercise an isolated probe under that execution role against a synthetic key. Prove a permitted read succeeds and a private callback read is denied. Never export task tokens or expand trust for a test. |
| Use Cognito hosted sign-in and confirm SNS email immediately | Blocked. The default pool/client at lines 579–591 lacks a [managed login domain](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-assign-domain.html). Configure the intended sign-in flow and validate actual MFA and role claims. The deploy app omits operatorEmail and the SNS helper lacks a production caller. Measure incident-to-receipt separately from publish latency. |
| Arm and wait for completion before undo | Wrong sequence. The workflow waits in AwaitingExplicitUndo before completion. Prove action read-back, settled telemetry, explicit undo, restoration read-back and subsequent queue health before claiming success. Rehearse timeout and manual recovery while disarmed. |
| Show a larger protected livestream | Adopt only with measured or clearly labeled fixture data. A second target outside the collector's scope proves nothing about protection. Demonstrate a real policy refusal with reason, no attempted write and unchanged state. Keep the rehearsal as the only writable target. |
| Present R14 as native EC2 timing | Adopt. Four events on one instance took 4, 1, 0 and 0 whole seconds from event timestamp to inventory. The terminal record had unknown coverage. Avoid general latency guarantees, CloudTrail attribution or billing comparisons from this sample. |
| Tear down all resources and update claims | Inventory the run's owned resources only, including scratch assets outside the stack. Confirm account, stack and region before destruction. FR-14/15/18 already reference the local implementations. Upgrade evidence only after independent live proof. |

## Release order

1. Finish offline regression fixes, bootstrap and workflow start. Test the full disarmed path with a decision that cannot write.
2. Validate runtime identity, role separation, notification receipt, queue baseline and protective denial. Record missing evidence without inventing timings.
3. Recheck authorization and remaining spend before any live mutation. The historical read-only pilot does not authorize arming S02. A deadline or a pasted command is not a deployment instruction.
4. If any gate fails, show the historical S01 evidence and the labeled S02 rehearsal separately. Keep recorded or scripted model output clearly labeled.
