#!/usr/bin/env node
// Start the live operator dashboard against an installed Credit Guard stack.
//
//   node scripts/start-live-dashboard.mjs [--alias <name>] [--profile p] [--port 4174]
//
// Reads the git-ignored outputs that setup-guard / deploy-s02 wrote under
// cdk.out/ (stack outputs, bootstrap config, resource listing) and starts
// services/dashboard/dist/live-cli.js on http://localhost:4174. Sign-in goes
// through the stack's Cognito hosted UI (password + TOTP MFA); the Cognito app
// client only allows the http://localhost:4174/ callback. Prints no identifiers.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const opt = (n) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};

function pickAlias() {
  const explicit = opt('alias');
  if (explicit) return explicit;
  if (existsSync(resolve('cdk.out/s02-private/response-outputs.json'))) return 's02-pilot';
  if (existsSync(resolve('cdk.out/private-guard/response-outputs.json'))) return 'guard';
  return 's02-pilot';
}
const alias = pickAlias();
if (!/^[a-z0-9-]{3,32}$/.test(alias)) throw new Error('--alias must be 3-32 lowercase letters, digits or hyphens');
const PRIV = resolve(alias === 's02-pilot' ? 'cdk.out/s02-private' : `cdk.out/private-${alias}`);
const PORT = '4174'; // The Cognito app client allows only this callback.
const need = (file) => {
  const p = resolve(PRIV, file);
  if (!existsSync(p)) {
    console.error(`Missing ${p}. Run node scripts/setup-guard.mjs ... --apply first (same --alias).`);
    process.exit(2);
  }
  return p;
};

const outputs = JSON.parse(readFileSync(need('response-outputs.json'), 'utf8'));
const bootstrap = JSON.parse(readFileSync(need('bootstrap.json'), 'utf8'));
const primary = bootstrap.intent?.resourceId ?? bootstrap.controlState?.resourceId;
if (!primary) throw new Error('bootstrap.json has no primary target');
if (!existsSync(resolve('services/dashboard/dist/live-cli.js'))) {
  console.error('Dashboard is not built. Run pnpm build first.');
  process.exit(2);
}

const profile = opt('profile') ?? process.env.AWS_PROFILE;
const env = {
  ...process.env,
  ...(profile ? { AWS_PROFILE: profile } : {}),
  AWS_REGION: 'us-east-1',
  CREDIT_GUARD_ACCOUNT_ALIAS: alias,
  CREDIT_GUARD_REGION: 'us-east-1',
  CREDIT_GUARD_EXPECTED_ACCOUNT_ID: bootstrap.expectedAwsAccountId,
  CREDIT_GUARD_RESPONSE_TABLE: outputs.ResponseTableName,
  CREDIT_GUARD_TARGET_RESOURCE_ID: primary,
  CREDIT_GUARD_AUTH_ISSUER: outputs.OperatorIssuer,
  CREDIT_GUARD_AUTH_AUDIENCE: outputs.OperatorClientId,
  CREDIT_GUARD_APPROVAL_API_URL: outputs.ApprovalApiUrl,
  CREDIT_GUARD_COGNITO_DOMAIN: outputs.OperatorLoginDomainUrl,
  CREDIT_GUARD_COGNITO_REDIRECT_URI: `http://localhost:${PORT}/`,
  CREDIT_GUARD_ALLOWED_ORIGINS: `http://localhost:${PORT},http://127.0.0.1:${PORT}`,
};
const resources = resolve(PRIV, 'response-resources.json');
if (existsSync(resources)) env.CREDIT_GUARD_GUARD_COST_RESOURCES_FILE = resources;
delete env.CREDIT_GUARD_AUTH_DIAGNOSTICS;
for (const [k, v] of Object.entries(env)) {
  if (k.startsWith('CREDIT_GUARD_') && (v === undefined || v === 'undefined')) {
    console.error(`Missing stack output for ${k}; redeploy with scripts/deploy-s02.mjs --apply.`);
    process.exit(2);
  }
}

console.log(`Credit Guard dashboard (${alias}) on http://localhost:${PORT}/ — sign in with your Cognito operator account and TOTP MFA.`);
const child = spawn(process.execPath, ['services/dashboard/dist/live-cli.js'], { stdio: 'inherit', env });
child.on('exit', (code) => process.exit(code ?? 0));
