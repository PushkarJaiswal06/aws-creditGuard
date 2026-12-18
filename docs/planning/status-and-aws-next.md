# December 18 implementation and AWS checkpoint

## Status for the team

The first live EC2 lifecycle pilot ran in us-east-1, with four redacted real EventBridge observations and live regional pricing. All dedicated test resources were removed. The local response workflow supports scoped approval, Cedar authorization, conditional DynamoDB state, verification and undo. The latest Antigravity report documents 106 tests across 18 files, both synth paths and six demos. Codex independently ran build, typecheck, tests and diff checks successfully against the working tree.

The new code includes a timer-driven pending outbox, Cognito claim mapping, a scheduled investigator entry point with wake leases, and a dashboard state model and HTML renderer. The UI still needs a running browser application, real sign-in, trusted API reads and writes, and a deployment entry point.

## AWS account and user actions

- Free-plan credit balance last verified at USD 140, expiration March 14 UTC (March 15 IST). Retain the agreed USD 5 testing ceiling.
- Regional Lambda quota remains 10. The request for 1,001 is CASE_OPENED. AWS controls approval timing; no guaranteed date. Check Service Quotas and the AWS Support case. Do not assume a positive cap until the applied quota confirms capacity.
- The dedicated pilot identity has Nova Micro InvokeModel and InvokeModelWithResponseStream scoped to the model in us-east-1. Both an eight-output-token Converse request and a native InvokeModel request returned ValidationException: Operation not allowed. Availability shows NOT_AUTHORIZED despite region, entitlement and agreement being available. No successful inference or usage claim. Ask AWS Support to confirm model access and Free-plan eligibility for this account and region; use [AWS Bedrock model access documentation](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html). Keep the existing Free plan and declared fallback. Request an event-provided sandbox or credit help if needed.
- CloudWatch dashboard listing, alarm listing, Auto Scaling group listing and load balancer listing now succeeded as the dedicated login. Returned zero resources. Refresh the respective console pages. AWS Health and account-color display are separate access checks; the product does not depend on them.
- Check student verification and hackathon check-in, and prepare the repo, writeup and under-three-minute demo video by December 20 midnight IST. [Winter Hacks event](https://www.wemakedevs.org/aws/winter) and [official rules](https://www.wemakedevs.org/aws/winter/rules).

## Livestream scenario

A livestream is a video broadcast watched by viewers as an event happens. Our scenario is a winter festival broadcast where the registration and broadcast workloads must retain enough credits to operate tomorrow. A separate rehearsal clip processor unexpectedly consumes compute overnight. Credit Guard detects the rising burn, preserves the protected broadcast resources, asks the operator to approve a safe intervention on the rehearsal workload, checks both spend and workload health, and supports undo. The livestream is an illustrative customer workload and can be represented by dedicated Lambda targets in a bounded demo.

## Next Antigravity assignment

1. Fix the deployed ScheduledInvestigationRule event contract. It currently sends the ordinary EventBridge schedule envelope while scheduledInvestigatorHandler requires resourceId, functionName and funding. Resolve trusted configured workload targets inside the handler, retrieve current funding and versioned live price rates, and use settled telemetry intervals. Do not feed fixture funding into production. Exercise the package with the actual timer payload and synthesized rule.
2. Fix outbox delivery recovery for the crash after AWS accepts SendTaskSuccess/Failure and before local consumed state. The current consumed branch only proves that the local marker was written. Use execution history or another authoritative reconciliation, persist a dispatch claim and independently verify concurrent delivery, invalid/expired token recovery and bounded retries so one poison item cannot block the queue.
3. Verify actual default Cognito MFA token claims and trusted role registration. Test deployed sign-in using an authorized account before marking it complete. Persist investigation result including validated evidence and recommendation before completing leases; ensure crash between audit and lease completion does not falsely create multiple completed investigations.
4. Turn dashboard renderer into the usable authenticated browser application and connect onboarding, evidence, incident timeline, previews, approvals and undo through authenticated endpoints. Use real funding, incident revisions and explicit coverage. Add working browser-level interaction tests.
5. Prepare a reproducible scoped deploy-and-teardown path for the integrated AWS stack, with mutation disabled by default and optional model access. Continue the capability register, S03 and remaining integrations. Codex owns live verification.

The Project Bible copy is byte-identical to the provided source. It contains sections 0–6, ending at open questions, although the introduction anticipates sections 7–22. The architecture, notebook, capability register and additional planning docs preserve the subsequent design. Treat targets in the Bible as goals and use the actual evidence log for results.
