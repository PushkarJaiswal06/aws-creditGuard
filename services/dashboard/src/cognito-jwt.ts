import { CognitoJwtVerifier } from 'aws-jwt-verify';

/** Verify browser bearer access tokens against the configured Cognito pool. */
export function createCognitoBrowserTokenVerifier(options: {
  readonly issuer: string;
  readonly clientId: string;
  readonly region: string;
}): (token: string) => Promise<Record<string, unknown>> {
  const prefix = `https://cognito-idp.${options.region}.amazonaws.com/`;
  const userPoolId = options.issuer.startsWith(prefix) ? options.issuer.slice(prefix.length) : '';
  if (!userPoolId.startsWith(`${options.region}_`) ||
      !/^[a-z0-9-]+_[A-Za-z0-9]+$/.test(userPoolId) ||
      !/^[A-Za-z0-9]+$/.test(options.clientId)) {
    throw new Error('Cognito issuer or client does not match the configured region');
  }
  const verifier = CognitoJwtVerifier.create({
    userPoolId,
    tokenUse: 'access',
    clientId: options.clientId,
  });
  return async (token) => ({ ...(await verifier.verify(token)) });
}
