import { describe, expect, it } from 'vitest';
import { createCognitoBrowserTokenVerifier } from '../../services/dashboard/src/cognito-jwt.js';

const options = {
  issuer: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_ExamplePool',
  clientId: 'exampleclient',
  region: 'us-east-1',
};

describe('Cognito browser token verification', () => {
  it('rejects an untrusted issuer or a pool in the wrong region before network access', () => {
    for (const issuer of ['https://example.invalid/us-east-1_ExamplePool', options.issuer.replace('us-east-1_', 'us-west-2_')]) {
      expect(() => createCognitoBrowserTokenVerifier({ ...options, issuer })).toThrow('Cognito issuer');
    }
  });
  it('rejects a malformed bearer and an unsigned access token', async () => {
    const verify = createCognitoBrowserTokenVerifier(options);
    await expect(verify('invalid')).rejects.toThrow();
    const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({
      iss: options.issuer, client_id: options.clientId, token_use: 'access',
      exp: Math.floor(Date.now() / 1000) + 1800, sub: 'fixture-user',
      amr: ['mfa'], 'cognito:groups': ['credit-guard:approver'],
    })).toString('base64url');
    await expect(verify(`${header}.${claims}.`)).rejects.toThrow();
  });
});
