# Live S02 deployment checkpoint

The account owner explicitly authorized a dedicated S02 Lambda/SQS pilot in us-east-1, including deployment, bounded load, Pause (reserved concurrency zero), verification, exact Undo and cleanup within the existing total USD 5 pilot ceiling. The operator email was provided privately. Keep it out of tracked files.

## Current status

Subsequent pilot status: after the administrator attached the first policies, both CloudFormation creations began. Two missing permissions (event-source mapping tagging and Cognito MFA configuration) caused rollback; the administrator updated both policies and the retry created the dedicated rehearsal stack successfully. Live preflight confirmed one scoped SQS trigger, 400 regional and unreserved concurrency, and absent prior reserved concurrency (null). Three bounded SQS smoke messages produced three actual Lambda REPORT records and the queue returned to zero visible and in-flight messages. No concurrency mutation was attempted.

The second response attempt failed on API Gateway stage tag-on-create authorization. The prepared private template now omits only the default stage; the stage will be created through the API after CloudFormation provisions the JWT-protected route. Response rollback also left the dedicated SNS topic and a failed pending-subscription deletion. The Services policy generator now includes Unsubscribe on the topic resource; the administrator is updating it. Clear the failed stack and confirm SNS cleanup before retry.

The validated bootstrap file contains live Free-plan credits, actual x86 Lambda public rates and the deployed resource configuration. Its default remains dry-run and it has no enrolled actor yet. The managed-login deployment now supports Cognito authorization code with PKCE and the two scoped operator groups. Build, typecheck and nine targeted tests passed. No live signed operator token or complete Strands/Step Functions cycle has yet been observed.

December 19, later checkpoint: the dedicated IAM profile refreshed successfully. Free-plan balance was approximately USD 139.999539. CloudFormation validated the rehearsal template, but rejected CreateStack for CreditGuardS02PilotWorkload because the identity lacks that action on the specific stack. No resources were created. The owner authorized preparing temporary scoped deployment permissions. scripts/prepare-s02-deployer-policy.mjs generates two account-specific managed policies in ignored cdk.out/s02-private. The administrator must attach them to the dedicated deployer and remove them after cleanup. Some create/list and API Gateway management calls have service or regional scope, and scoped role creation/policy writes are privileged, so do not use these as permanent permissions.

The two requested commits were created as faf4b95 and b4f36e9. The privately synthesized response template has nine disarmed workers and is staged for an account-specific private asset bucket; scripts/prepare-s02-stack-template.mjs resolves the asset reference without general-purpose CDK bootstrap. Actual AWS Price List GetProducts matched US East x86 first-tier duration USD 0.0000166667 per GB-second and request USD 0.0000002000 per request. scripts/prepare-s02-live-rates.mjs validates the cached API data into the catalog contract. These are gross public rates, not billed amounts or a measured savings claim.

- Last independently observed quota was 400 and Nova Micro Converse succeeded with 12 total tokens. The dedicated CLI profile subsequently returned a session-expired error on STS. Refresh the non-root pilot profile through AWS CLI login and MFA before any provisioning.
- A dedicated workload template, infra/s02-pilot-workload.json, is ready. It creates one 128 MiB Lambda with an SQS trigger limited to two concurrent executions, a timeout of 10 seconds, one record per invocation, encrypted queue and a one-day log group. No producer is provisioned. Generate a bounded message burst only after the read-only preflight confirms the scope and baseline.
- The latest R20 readiness test initially failed on an error-message assertion. Antigravity corrected the assertion to check the actual contract error schema. The three readiness tests passed on independent rerun. Build and typecheck passed, followed by all 131 tests across 23 files, S02 offline CDK synthesis and all 13 standalone preflight tests. AWS CDK CLI 2.1151.0 is available through pnpm dlx.
- Actual deployment and Strands-to-Step-Functions live proof remain pending. Do not include credentials or real identifiers in committed configurations.

## Antigravity integration feedback

The live dashboard launcher originally passed trustApiGatewayAuthorizer=true to a local HTTP server that receives direct browser Bearer tokens and has no API Gateway requestContext. Codex has now connected aws-jwt-verify to the live launcher and asynchronous server authentication. It verifies access-token signature, pool, client and expiry before passing validated claims through the existing MFA and operator-role checks. Test the actual Cognito token shape and gateway claims separately. Do not weaken MFA or substitute simulated claims.

The synthesized default Cognito user pool/client still needs a working managed login configuration or an implemented SRP sign-in flow. Provision the operator through the actual intended flow, verify the claim shape, and bind the trusted actor record to the actual subject. Record the chosen flow and correct the runbook's investigator-role negative proof to use a scoped runtime probe. The investigator role trusts Lambda; shell assumption will fail unless trust is weakened, which is outside the intended design.

The preflight script consumes AWS_PROFILE, CREDIT_GUARD_ALLOWED_MUTATION_ARN and CREDIT_GUARD_EXPECTED_QUEUE_ARN as environment variables. The runbook's positional switches are not implemented. Use the actual deployed workload outputs privately.

## Deployment sequence

1. Verify the dedicated caller, plan balance, account region and available stack permissions.
2. Validate the pilot workload template and inspect any existing resources of the same name. Deploy the workload stack with its scoped IAM role only when ownership is clear.
3. Inspect the exact workload with the standalone preflight, establish its baseline, review and deploy the S02 stack disarmed with the schedule disabled. Use the supplied email privately for SNS and operator setup as appropriate.
4. Bootstrap from actual account and pricing evidence, confirm read-back and then enable the scoped schedule. Verify the investigator, workflow and operator identity under deployed roles.
5. Use an approved proposal for the dedicated rehearsal only. Verify configuration before and after, capture metrics, Undo, verify restored state, disarm, and remove the stacks plus individually created artifacts.
