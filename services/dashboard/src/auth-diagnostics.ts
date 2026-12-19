import { ContractValidationError } from '@credit-guard/contracts';

export type AuthRejectionReasonCode =
  | 'missing-token'
  | 'issuer-mismatch'
  | 'audience-mismatch'
  | 'token-use-mismatch'
  | 'expired'
  | 'auth-time-stale'
  | 'missing-mfa-signal'
  | 'mfa-lookup-failed'
  | 'missing-role'
  | 'jwks-error'
  | 'signature-or-format-error'
  | 'session-revoked'
  | 'account-scope-denied'
  | 'invalid-token';

export interface SafeAuthDiagnostic {
  readonly reasonCode: AuthRejectionReasonCode;
  readonly tokenUse: 'access' | 'id' | 'absent' | 'other';
  readonly claimNames: readonly string[];
}

/**
 * Dev-only diagnostics gate. Hard-disabled inside deployed AWS Lambda runtimes
 * and when NODE_ENV === 'production', even if explicitly requested.
 */
export function isAuthDiagnosticsEnabled(devDiagnostics?: boolean): boolean {
  if (devDiagnostics !== true) return false;
  if (process.env['AWS_LAMBDA_FUNCTION_NAME']) return false;
  if (process.env['NODE_ENV'] === 'production') return false;
  return true;
}

function normalizeTokenUse(value: unknown): SafeAuthDiagnostic['tokenUse'] {
  if (value === undefined || value === null || value === '') return 'absent';
  if (value === 'access') return 'access';
  if (value === 'id') return 'id';
  return 'other';
}

/**
 * Extracts ONLY sorted payload claim key names and an allow-listed `token_use` enum.
 * Never returns claim values, headers, signatures, or raw tokens.
 */
export function extractSafeTokenMetadata(
  source: { readonly rawToken?: string; readonly claims?: Record<string, unknown> },
): Pick<SafeAuthDiagnostic, 'tokenUse' | 'claimNames'> {
  let payload: Record<string, unknown> | null = source.claims ?? null;
  if (!payload && source.rawToken) {
    const parts = source.rawToken.trim().split('.');
    if (parts.length === 3 && parts[1]) {
      try {
        const padded = parts[1]
          .replace(/-/g, '+')
          .replace(/_/g, '/')
          .padEnd(Math.ceil(parts[1].length / 4) * 4, '=');
        const parsed: unknown = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = null;
      }
    }
  }
  if (!payload) {
    return { tokenUse: 'absent', claimNames: [] };
  }
  return {
    tokenUse: normalizeTokenUse(payload['token_use']),
    claimNames: Object.keys(payload).sort(),
  };
}

export function classifyAuthError(err: unknown): AuthRejectionReasonCode {
  if (err instanceof ContractValidationError) {
    switch (err.schemaName) {
      case 'InvalidIssuer':
        return 'issuer-mismatch';
      case 'InvalidAudience':
        return 'audience-mismatch';
      case 'InvalidTokenTimestamps':
      case 'AuthTimeStale':
        return 'auth-time-stale';
      case 'SessionExpired':
        return 'expired';
      case 'MfaRequired':
        return 'missing-mfa-signal';
      case 'MfaLookupFailed':
        return 'mfa-lookup-failed';
      case 'UnauthenticatedRequest':
        return 'missing-token';
      case 'InvalidJwtFormat':
      case 'InvalidJwtSignature':
      case 'UnsupportedOrMissingVerifier':
        return 'signature-or-format-error';
      case 'VerifiedSessionClaims': {
        const paths = err.issues.map((issue) => issue.path);
        if (paths.some((p) => p === 'amr' || p.startsWith('amr.'))) return 'missing-mfa-signal';
        if (paths.some((p) => p === 'authTimeUtc' || p.startsWith('authTimeUtc.'))) return 'auth-time-stale';
        if (paths.some((p) => p === 'expiresAtUtc' || p.startsWith('expiresAtUtc.'))) return 'expired';
        if (paths.some((p) => p === 'roles' || p.startsWith('roles.'))) return 'missing-role';
        return 'invalid-token';
      }
      default:
        break;
    }
  }

  const errObj = err && typeof err === 'object' ? (err as { name?: unknown; constructor?: { name?: unknown }; message?: unknown }) : null;
  const names = [
    typeof errObj?.name === 'string' ? errObj.name : '',
    typeof errObj?.constructor?.name === 'string' ? errObj.constructor.name : '',
  ];

  for (const name of names) {
    switch (name) {
      case 'JwtInvalidIssuerError':
        return 'issuer-mismatch';
      case 'JwtInvalidAudienceError':
      case 'CognitoJwtInvalidClientIdError':
        return 'audience-mismatch';
      case 'CognitoJwtInvalidTokenUseError':
        return 'token-use-mismatch';
      case 'JwtExpiredError':
        return 'expired';
      case 'JwtNotBeforeError':
        return 'auth-time-stale';
      case 'CognitoJwtInvalidGroupError':
        return 'missing-role';
      case 'FetchError':
      case 'NonRetryableFetchError':
      case 'JwksValidationError':
      case 'JwksNotAvailableInCacheError':
      case 'JwkValidationError':
      case 'JwkInvalidKtyError':
      case 'JwkInvalidUseError':
      case 'KidNotFoundInJwksError':
      case 'WaitPeriodNotYetEndedJwkError':
      case 'AlbJwksNotExposedError':
        return 'jwks-error';
      case 'JwtInvalidSignatureError':
      case 'JwtInvalidSignatureAlgorithmError':
      case 'JwtParseError':
      case 'JwtWithoutValidKidError':
        return 'signature-or-format-error';
      default:
        break;
    }
  }

  const message = typeof errObj?.message === 'string' ? errObj.message : '';
  if (/issuer|\biss\b/i.test(message)) return 'issuer-mismatch';
  if (/audience|\baud\b|client_id/i.test(message)) return 'audience-mismatch';
  if (/token_use/i.test(message)) return 'token-use-mismatch';
  if (/expired/i.test(message)) return 'expired';
  if (/auth_time|not before|\bnbf\b/i.test(message)) return 'auth-time-stale';
  if (/\bjwks\b|\bjwk\b|\bkid\b|fetch/i.test(message)) return 'jwks-error';
  if (/\bamr\b|\bmfa\b|\bacr\b/i.test(message)) return 'missing-mfa-signal';
  return 'invalid-token';
}

export function buildSafeAuthDiagnostic(params: {
  readonly reasonCode: AuthRejectionReasonCode;
  readonly rawToken?: string;
  readonly claims?: Record<string, unknown>;
}): SafeAuthDiagnostic {
  const meta = extractSafeTokenMetadata({
    ...(params.rawToken !== undefined ? { rawToken: params.rawToken } : {}),
    ...(params.claims !== undefined ? { claims: params.claims } : {}),
  });
  return {
    reasonCode: params.reasonCode,
    tokenUse: meta.tokenUse,
    claimNames: meta.claimNames,
  };
}
