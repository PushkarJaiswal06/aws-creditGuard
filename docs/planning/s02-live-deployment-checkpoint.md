# Live S02 deployment checkpoint

The account owner explicitly authorized a dedicated S02 Lambda/SQS pilot in us-east-1, including deployment, bounded load, Pause (reserved concurrency zero), verification, exact Undo and cleanup within the existing total USD 5 pilot ceiling. The operator email was provided privately. Keep it out of tracked files.

## Current status

- Last independently observed quota was 400 and Nova Micro Converse succeeded with 12 total tokens. The dedicated CLI profile subsequently returned a session-expired error on STS. Refresh the non-root pilot profile through AWS CLI login and MFA before any provisioning.
- A dedicated workload template, infra/s02-pilot-workload.json, is ready. It creates one 128 MiB Lambda with an SQS trigger limited to two concurrent executions, a timeout of 10 seconds, one record per invocation, encrypted queue and a one-day log group. No producer is provisioned. Generate a bounded message burst only after the read-only preflight confirms the scope and baseline.
- The latest R20 readiness test initially failed on an error-message assertion. Antigravity corrected the assertion to check the actual contract error schema. The three readiness tests passed on independent rerun. Build and typecheck passed, followed by all 131 tests across 23 files, S02 offline CDK synthesis and all 13 standalone preflight tests. AWS CDK CLI 2.1151.0 is available through pnpm dlx.
- Actual deployment and Strands-to-Step-Functions live proof remain pending. Do not include credentials or real identifiers in committed configurations.

## Antigravity integration feedback

The live dashboard launcher currently passes trustApiGatewayAuthorizer=true to a local HTTP server that receives direct browser Bearer tokens and has no API Gateway requestContext. In the verifier, that flag only trusts the gateway-provided claims. The local fallback expects HS256 with an explicitly configured secret, intentionally absent on the live server. Connect real Cognito RS256 validation with issuer, audience, signature, token use, expiry, and role checks. Test real gateway claims separately. Do not weaken MFA or substitute simulated claims.

The synthesized default Cognito user pool/client still needs a working managed login configuration or an implemented SRP sign-in flow. Provision the operator through the actual intended flow, verify the claim shape, and bind the trusted actor record to the actual subject. Record the chosen flow and correct the runbook's investigator-role negative proof to use a scoped runtime probe. The investigator role trusts Lambda; shell assumption will fail unless trust is weakened, which is outside the intended design.

The preflight script consumes AWS_PROFILE, CREDIT_GUARD_ALLOWED_MUTATION_ARN and CREDIT_GUARD_EXPECTED_QUEUE_ARN as environment variables. The runbook's positional switches are not implemented. Use the actual deployed workload outputs privately.

## Deployment sequence

1. Verify the dedicated caller, plan balance, account region and available stack permissions.
2. Validate the pilot workload template and inspect any existing resources of the same name. Deploy the workload stack with its scoped IAM role only when ownership is clear.
3. Inspect the exact workload with the standalone preflight, establish its baseline, review and deploy the S02 stack disarmed with the schedule disabled. Use the supplied email privately for SNS and operator setup as appropriate.
4. Bootstrap from actual account and pricing evidence, confirm read-back and then enable the scoped schedule. Verify the investigator, workflow and operator identity under deployed roles.
5. Use an approved proposal for the dedicated rehearsal only. Verify configuration before and after, capture metrics, Undo, verify restored state, disarm, and remove the stacks plus individually created artifacts.
