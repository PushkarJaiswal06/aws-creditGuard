import {
  AdminGetUserCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import {
  createSdkScopeExecutor,
  type StsCallerIdentityClientFactory,
} from '@credit-guard/collectors';
import type { CognitoAdminUserMfaClient } from './mfa-assurance.js';

/**
 * Read-only, pool-scoped Cognito AdminGetUser adapter for MFA enrollment verification.
 * - Scoped to one exact UserPoolId matching the configured AWS region.
 * - Bound to caller STS account identity with rotating credential pinning.
 * - Projects ONLY `{ enabled, preferredMfaSetting, userMfaSettingList }` so emails,
 *   phone numbers, and arbitrary user attributes never leave the adapter boundary.
 */
export function createAwsSdkCognitoAdminUserMfaClient(params: {
  readonly region: string;
  readonly expectedAwsAccountId: string;
  readonly userPoolId: string;
  readonly sdkClient?: CognitoIdentityProviderClient;
  readonly stsClientFactory?: StsCallerIdentityClientFactory;
}): CognitoAdminUserMfaClient {
  if (!/^\d{12}$/.test(params.expectedAwsAccountId)) {
    throw new Error('expectedAwsAccountId must be a 12-digit AWS account ID');
  }
  if (
    !params.userPoolId.startsWith(`${params.region}_`) ||
    !/^[a-z0-9-]+_[A-Za-z0-9]+$/.test(params.userPoolId)
  ) {
    throw new Error('Cognito userPoolId does not match the configured region');
  }

  const client =
    params.sdkClient ??
    new CognitoIdentityProviderClient({
      region: params.region,
      maxAttempts: 1,
    });
  const scoped = createSdkScopeExecutor({
    sdkClient: client as unknown as { readonly config: Record<string, unknown> },
    clientName: 'CognitoAdminUserMfaClient',
    expectedRegion: params.region,
    expectedAwsAccountId: params.expectedAwsAccountId,
    maxAttempts: 1,
    stsClientFactory: params.stsClientFactory,
  });

  return {
    async adminGetUserMfaStatus(input) {
      if (input.userPoolId !== params.userPoolId) {
        throw new Error('Cognito userPoolId scope mismatch');
      }
      if (!input.username.trim()) {
        throw new Error('Cognito username is required');
      }
      return scoped(async () => {
        const result = await client.send(
          new AdminGetUserCommand({
            UserPoolId: params.userPoolId,
            Username: input.username,
          }),
        );
        return {
          enabled: result.Enabled === true,
          preferredMfaSetting: result.PreferredMfaSetting ?? null,
          userMfaSettingList: Array.isArray(result.UserMFASettingList)
            ? result.UserMFASettingList.map(String)
            : [],
        };
      });
    },
  };
}
