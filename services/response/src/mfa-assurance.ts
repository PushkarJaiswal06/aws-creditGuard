import {
  ContractValidationError,
  SCHEMA_VERSION_V1,
  UtcTimestampSchema,
  VerifiedSessionClaimsSchema,
  parseWithBoundary,
  type MfaAssurance,
  type VerifiedSessionClaims,
} from '@credit-guard/contracts';

/** Default auth_time recency limit for read-only viewing endpoints (15 minutes). */
export const DEFAULT_VIEW_MAX_AUTH_AGE_SECONDS = 15 * 60;

/** Stricter auth_time recency limit for approve, decline, and undo actions (5 minutes). */
export const DEFAULT_ACTION_MAX_AUTH_AGE_SECONDS = 5 * 60;

const MAX_FUTURE_CLOCK_SKEW_MS = 60 * 1000;

export interface CognitoAdminUserMfaStatus {
  readonly enabled: boolean;
  readonly preferredMfaSetting: string | null;
  readonly userMfaSettingList: readonly string[];
}

export interface CognitoAdminUserMfaClient {
  adminGetUserMfaStatus(input: {
    readonly userPoolId: string;
    readonly username: string;
  }): Promise<CognitoAdminUserMfaStatus>;
}

export interface UnresolvedSessionClaimsCandidate {
  readonly issuer: string;
  readonly subjectId: string;
  readonly username?: string;
  readonly accountAlias: string;
  readonly expectedAwsAccountId: string;
  readonly roles: readonly string[];
  readonly authTimeUtc: string;
  readonly expiresAtUtc: string;
  readonly amr: readonly string[];
  readonly tokenId: string;
}

export interface ResolvedMfaAssurance {
  readonly mfaAssurance: MfaAssurance;
  readonly claims: VerifiedSessionClaims;
}

export function hasClaimLevelMfaSignal(amr: readonly string[]): boolean {
  return amr.includes('mfa') || amr.includes('hwk') || amr.includes('otp');
}

/**
 * Shared fail-closed MFA assurance resolver used by BOTH the dashboard server
 * and the deployed approval Lambda worker.
 *
 * Rules:
 * 1. Always enforce `exp` and `auth_time` recency (`<= maxAuthAgeSeconds`, no future skew > 60s).
 * 2. If verified token claims carry a claim-level MFA signal (`mfa`, `hwk`, `otp`),
 *    return `mfaAssurance: 'claim-amr'` without altering `amr`.
 * 3. Otherwise, require read-only pool-scoped `AdminGetUser` using `username` taken ONLY
 *    from already-verified claims (never from request body). Require `enabled === true`
 *    AND `'SOFTWARE_TOKEN_MFA'` in `UserMFASettingList`. Fail closed on any error.
 * 4. Return `mfaAssurance: 'pool-required-totp'`. NEVER fabricate `amr: ['mfa']`.
 */
export async function resolveVerifiedMfaAssurance(params: {
  readonly candidate: UnresolvedSessionClaimsCandidate;
  readonly serviceClock: () => string;
  readonly maxAuthAgeSeconds?: number;
  readonly cognitoUserPoolId?: string;
  readonly cognitoMfaClient?: CognitoAdminUserMfaClient;
}): Promise<ResolvedMfaAssurance> {
  const nowUtc = parseWithBoundary('nowUtc', UtcTimestampSchema, params.serviceClock());
  const nowMs = Date.parse(nowUtc);
  const authTimeMs = Date.parse(params.candidate.authTimeUtc);
  const expiresAtMs = Date.parse(params.candidate.expiresAtUtc);
  const maxAuthAgeSeconds = params.maxAuthAgeSeconds ?? DEFAULT_VIEW_MAX_AUTH_AGE_SECONDS;

  if (!Number.isFinite(authTimeMs) || !Number.isFinite(expiresAtMs)) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'InvalidTokenTimestamps',
      'JWT requires valid auth_time and exp timestamps',
      [{ path: 'authTimeUtc', message: 'Invalid auth_time or exp' }],
    );
  }
  if (nowMs >= expiresAtMs) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'SessionExpired',
      'Verified session token has expired',
      [{ path: 'expiresAtUtc', message: 'Session expired' }],
    );
  }
  if (
    authTimeMs > nowMs + MAX_FUTURE_CLOCK_SKEW_MS ||
    nowMs - authTimeMs > maxAuthAgeSeconds * 1000
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'AuthTimeStale',
      `Session auth_time exceeds allowed recency window (${maxAuthAgeSeconds}s)`,
      [{ path: 'authTimeUtc', message: 'auth_time is stale or in the future' }],
    );
  }

  let mfaAssurance: MfaAssurance;
  if (hasClaimLevelMfaSignal(params.candidate.amr)) {
    mfaAssurance = 'claim-amr';
  } else if (params.candidate.amr.length > 0) {
    // Explicit non-MFA amr (e.g. ['pwd']) must deny rather than falling back to AdminGetUser.
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'MfaRequired',
      'Token amr claim is present but lacks MFA assurance (mfa/hwk/otp)',
      [{ path: 'amr', message: 'MFA assurance required' }],
    );
  } else {
    const userPoolId = params.cognitoUserPoolId?.trim() ?? '';
    const client = params.cognitoMfaClient;
    if (!client || !userPoolId) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'MfaRequired',
        'Token lacks MFA claim (amr) and server-side Cognito AdminGetUser MFA verification is not configured',
        [{ path: 'amr', message: 'MFA assurance required' }],
      );
    }
    const verifiedUsername = (params.candidate.username ?? params.candidate.subjectId).trim();
    if (!verifiedUsername) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'MfaRequired',
        'Verified claims lack username/sub required for Cognito AdminGetUser lookup',
        [{ path: 'username', message: 'Missing verified username' }],
      );
    }

    let status: CognitoAdminUserMfaStatus;
    try {
      status = await client.adminGetUserMfaStatus({
        userPoolId,
        username: verifiedUsername,
      });
    } catch {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'MfaLookupFailed',
        'Server-side Cognito AdminGetUser MFA verification failed closed',
        [{ path: 'mfaAssurance', message: 'AdminGetUser lookup failed' }],
      );
    }

    if (!status.enabled) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'MfaRequired',
        'Cognito operator account is disabled',
        [{ path: 'mfaAssurance', message: 'Operator user is not enabled' }],
      );
    }
    if (!status.userMfaSettingList.includes('SOFTWARE_TOKEN_MFA')) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'MfaRequired',
        'Cognito operator does not have SOFTWARE_TOKEN_MFA enrolled in UserMFASettingList',
        [{ path: 'mfaAssurance', message: 'SOFTWARE_TOKEN_MFA not enabled' }],
      );
    }
    mfaAssurance = 'pool-required-totp';
  }

  const claims = parseWithBoundary('VerifiedSessionClaims', VerifiedSessionClaimsSchema, {
    schemaVersion: SCHEMA_VERSION_V1,
    issuer: params.candidate.issuer,
    subjectId: params.candidate.subjectId,
    ...(params.candidate.username !== undefined ? { username: params.candidate.username } : {}),
    accountAlias: params.candidate.accountAlias,
    expectedAwsAccountId: params.candidate.expectedAwsAccountId,
    roles: [...params.candidate.roles],
    authTimeUtc: params.candidate.authTimeUtc,
    expiresAtUtc: params.candidate.expiresAtUtc,
    // Keep token's original amr array untouched; never fabricate amr:['mfa'].
    amr: [...params.candidate.amr],
    mfaAssurance,
    tokenId: params.candidate.tokenId,
  });

  return { mfaAssurance, claims };
}

/**
 * Extracts a Cognito User Pool ID from a verified regional issuer URL
 * (`https://cognito-idp.<region>.amazonaws.com/<region>_<id>`).
 */
export function extractCognitoUserPoolIdFromIssuer(
  issuer: string,
  region: string,
): string | null {
  const prefix = `https://cognito-idp.${region}.amazonaws.com/`;
  if (!issuer.startsWith(prefix)) return null;
  const userPoolId = issuer.slice(prefix.length);
  if (
    !userPoolId.startsWith(`${region}_`) ||
    !/^[a-z0-9-]+_[A-Za-z0-9]+$/.test(userPoolId)
  ) {
    return null;
  }
  return userPoolId;
}
