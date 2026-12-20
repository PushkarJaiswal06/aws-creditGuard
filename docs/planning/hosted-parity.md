# Hosted operator console review · December 20

The hosted Lambda serves the dashboard and reads scoped data. Cognito authenticates the operator. The authenticated approval endpoint routes settings and guardrail changes to the operator worker. Hosting the page grants no permission to arm a worker.

| Capability | Hosted evidence | Remaining check |
| --- | --- | --- |
| Sign-in, incidents, evidence and audit | Owner confirmed MFA sign-in. Independent live checks returned 200 for the shell, 401 for unsigned incidents and 403 for a foreign origin. | Confirm sign-in again before recording. |
| Lambda Approve, Decline and Undo | Same approval API as local. Unsigned POST returned 401. Earlier live Lambda read-back is in R24. | Capture a fresh hosted decision. A removed opt-in tag must block automatic restoration. |
| EC2 Stop and Start | Same authenticated decisions, deterministic eligibility rules and read-back. Earlier live proof in R23. | Verify dry-run, brake, expiry and eligible state on the selected case. |
| Guardrails and settings | Hosted writes go through /v1/approvals. Only the approval worker had the operator function configured. Operator-write and guardrail scenario tests passed. | Save a conservative guardrail and a benign setting, reload, confirm persistence and restore the prior setting. |
| Guard cost and notifications | Telemetry configuration present on deployed console. Local cost tests passed. | Inspect a fresh measured window or the reason for missing coverage. Check the email links to the hosted incident. |
| CLI, arming and teardown | Administrative operations remain outside the dashboard. | Keep Ask mode, dry-run and workers disarmed outside an approved demonstration. |

Use the [recording run sheet](demo-script.md). A 200 on the page alone does not demonstrate authenticated operations. Do not publish tokens, account IDs or raw operator screenshots.
