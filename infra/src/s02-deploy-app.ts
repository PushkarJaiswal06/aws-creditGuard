import { App } from 'aws-cdk-lib';
import { CreditGuardS02ResponseStack } from './s02-response-stack.js';

/**
 * Parameterized, reproducible CDK app entry point for deploying and tearing down
 * the scoped Credit Guard S02 response & scheduled investigation stack.
 *
 * Defaults:
 * - CREDIT_GUARD_MUTATIONS_ENABLED="false"
 * - Optional BEDROCK_MODEL_ID (if omitted, deterministic fallback is used)
 *
 * Deploy:
 *   npx cdk --app "node infra/dist/s02-deploy-app.js" deploy -c accountAlias=winter-fest -c expectedAwsAccountId=111122223333 -c region=us-east-1
 *
 * Teardown:
 *   npx cdk --app "node infra/dist/s02-deploy-app.js" destroy -c accountAlias=winter-fest -c expectedAwsAccountId=111122223333 -c region=us-east-1 --force
 */
export function buildS02DeployApp(overrides?: {
  readonly accountAlias?: string;
  readonly expectedAwsAccountId?: string;
  readonly region?: string;
  readonly targetFunctionName?: string;
  readonly actionableFunctionNames?: readonly string[];
  readonly bedrockModelId?: string;
  readonly operatorEmail?: string;
  readonly dashboardBaseUrl?: string;
  readonly investigationScheduleEnabled?: boolean;
  readonly enableManagedLogin?: boolean;
  readonly enableEc2Response?: boolean;
  readonly ec2MinRunningAgeSeconds?: number;
}): App {
  const app = new App({ analyticsReporting: false });
  const accountAlias =
    overrides?.accountAlias ??
    (app.node.tryGetContext('accountAlias') as string | undefined) ??
    process.env['CREDIT_GUARD_ACCOUNT_ALIAS'] ??
    'winter-fest';
  const expectedAwsAccountId =
    overrides?.expectedAwsAccountId ??
    (app.node.tryGetContext('expectedAwsAccountId') as string | undefined) ??
    process.env['CREDIT_GUARD_EXPECTED_ACCOUNT_ID'] ??
    '111122223333';
  const region =
    overrides?.region ??
    (app.node.tryGetContext('region') as string | undefined) ??
    process.env['CREDIT_GUARD_REGION'] ??
    'us-east-1';
  const targetFunctionName =
    overrides?.targetFunctionName ??
    (app.node.tryGetContext('targetFunctionName') as string | undefined) ??
    process.env['CREDIT_GUARD_TARGET_FUNCTION_NAME'] ??
    'winter-fest-rehearsal-clip-processor';
  const bedrockModelId =
    overrides?.bedrockModelId ??
    (app.node.tryGetContext('bedrockModelId') as string | undefined) ??
    process.env['CREDIT_GUARD_BEDROCK_MODEL_ID'];
  const operatorEmail =
    overrides?.operatorEmail ??
    (app.node.tryGetContext('operatorEmail') as string | undefined) ??
    process.env['CREDIT_GUARD_OPERATOR_EMAIL'];
  const dashboardBaseUrl =
    overrides?.dashboardBaseUrl ??
    (app.node.tryGetContext('dashboardBaseUrl') as string | undefined) ??
    process.env['CREDIT_GUARD_DASHBOARD_URL'];
  const investigationScheduleEnabledRaw =
    overrides?.investigationScheduleEnabled ??
    app.node.tryGetContext('investigationScheduleEnabled') ??
    process.env['CREDIT_GUARD_INVESTIGATION_SCHEDULE_ENABLED'];
  const investigationScheduleEnabled =
    investigationScheduleEnabledRaw === true || investigationScheduleEnabledRaw === 'true';

  new CreditGuardS02ResponseStack(app, `CreditGuardS02ResponseStack-${accountAlias}`, {
    accountAlias,
    expectedAwsAccountId,
    region,
    targetFunctionName,
    actionableFunctionNames:
      overrides?.actionableFunctionNames ??
      (process.env['CREDIT_GUARD_ACTIONABLE_FUNCTION_NAMES'] ?? '')
        .split(',')
        .map((n) => n.trim())
        .filter(Boolean),
    ...(bedrockModelId ? { bedrockModelId } : {}),
    ...(operatorEmail ? { operatorEmail } : {}),
    ...(dashboardBaseUrl ? { dashboardBaseUrl } : {}),
    investigationScheduleEnabled,
    enableManagedLogin: overrides?.enableManagedLogin ??
      (process.env['CREDIT_GUARD_MANAGED_LOGIN_ENABLED'] === 'true'),
    consoleUrls: (process.env['CREDIT_GUARD_CONSOLE_URLS'] ?? '')
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean),
    enableEc2Response: overrides?.enableEc2Response ??
      (process.env['CREDIT_GUARD_EC2_RESPONSE_ENABLED'] === 'true'),
    ...((overrides?.ec2MinRunningAgeSeconds ?? process.env['CREDIT_GUARD_EC2_MIN_RUNNING_AGE_SECONDS'])
      ? { ec2MinRunningAgeSeconds: Number(overrides?.ec2MinRunningAgeSeconds ?? process.env['CREDIT_GUARD_EC2_MIN_RUNNING_AGE_SECONDS']) }
      : {}),
  });
  return app;
}

const entryArg = process.argv[1]?.replace(/\\/g, '/') ?? '';
if (entryArg.endsWith('/s02-deploy-app.js') || entryArg.endsWith('/s02-deploy-app.ts')) {
  buildS02DeployApp().synth();
}
