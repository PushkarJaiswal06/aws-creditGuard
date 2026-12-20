import { readFileSync } from 'node:fs';
import {
  AuthenticatedActorSchema,
  AwsRegionSchema,
  ContractValidationError,
  NonEmptyIdSchema,
  parseFunding,
  parsePriceCatalog,
  parseResponseControlState,
  parseWithBoundary,
  parseWorkloadIntent,
} from '@credit-guard/contracts';
import { createAwsSdkDynamoDbResponseStore } from './aws-dynamodb-store.js';
import {
  bootstrapLiveConfigurationSnapshot,
  evaluateLiveReadiness,
  validateBootstrapConfiguration,
  type BootstrapConfigDocument,
} from './config-bootstrap.js';
import type { DynamoDbResponseStore } from './dynamodb-store.js';

export interface BootstrapCliOptions {
  readonly configPath: string;
  readonly dryRun?: boolean;
  readonly verifyOnly?: boolean;
  readonly storeFactory?: (doc: BootstrapConfigDocument) => DynamoDbResponseStore;
}

export interface BootstrapCliSummary {
  readonly mode: 'dry-run' | 'verify-only' | 'applied-verified';
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly priceVersion: string;
  readonly actorCount: number;
  readonly dryRunEnforced: boolean;
  readonly ready: boolean;
  readonly missing: readonly string[];
}

function parseBootstrapConfigDocument(raw: unknown): BootstrapConfigDocument {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'BootstrapConfigDocument',
      'Bootstrap config must be a JSON object',
      [{ path: 'root', message: 'Expected JSON object' }],
    );
  }
  const obj = raw as Record<string, unknown>;
  const tableName = parseWithBoundary('tableName', NonEmptyIdSchema, obj['tableName']);
  const region = parseWithBoundary('region', AwsRegionSchema, obj['region']);
  const expectedAwsAccountId = String(obj['expectedAwsAccountId'] ?? '');
  if (!/^\d{12}$/.test(expectedAwsAccountId)) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'BootstrapConfigDocument',
      'expectedAwsAccountId must be a 12-digit AWS account ID',
      [{ path: 'expectedAwsAccountId', message: 'Expected 12-digit AWS account ID' }],
    );
  }
  const controlState = parseResponseControlState(obj['controlState']);
  const intent = parseWorkloadIntent(obj['intent']);
  const priceCatalog = parsePriceCatalog(obj['priceCatalog']);
  const funding = parseFunding(obj['funding']);
  const actors = Array.isArray(obj['actors'])
    ? obj['actors'].map((a) => AuthenticatedActorSchema.parse(a))
    : undefined;

  if (
    controlState.region !== region ||
    controlState.expectedAwsAccountId !== expectedAwsAccountId
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'BootstrapConfigScopeMismatch',
      'Bootstrap document region/accountId disagrees with controlState scope',
      [{ path: 'controlState', message: 'Scope mismatch against top-level config' }],
    );
  }

  const fleetTargets = Array.isArray(obj['fleetTargets'])
    ? obj['fleetTargets'].map((t: unknown) => {
        const r = (t ?? {}) as Record<string, unknown>;
        return { intent: parseWorkloadIntent(r['intent']), controlState: parseResponseControlState(r['controlState']) };
      })
    : undefined;

  return {
    tableName,
    region,
    expectedAwsAccountId,
    controlState,
    intent,
    priceCatalog,
    funding,
    ...(actors ? { actors } : {}),
    ...(fleetTargets ? { fleetTargets } : {}),
  };
}

/**
 * Executable scoped admin bootstrap runner for Credit Guard live stacks.
 * Supports `--dry-run` (validate only, zero AWS calls) and `--verify-only`
 * (readiness gate check, zero writes). Full execution verifies every written
 * record via read-back before returning ready.
 */
export async function runBootstrapCli(options: BootstrapCliOptions): Promise<BootstrapCliSummary> {
  const raw = JSON.parse(readFileSync(options.configPath, 'utf8')) as unknown;
  const doc = parseBootstrapConfigDocument(raw);

  if (options.dryRun) {
    // Run full cross-record scope & actor claim validation even in --dry-run!
    validateBootstrapConfiguration({
      controlState: doc.controlState,
      intent: doc.intent,
      priceCatalog: doc.priceCatalog,
      funding: doc.funding,
      actors: doc.actors,
      fleetTargets: doc.fleetTargets,
    });
    return {
      mode: 'dry-run',
      accountAlias: doc.controlState.accountAlias,
      region: doc.region,
      resourceId: doc.controlState.resourceId,
      priceVersion: doc.priceCatalog.priceVersion,
      actorCount: doc.actors?.length ?? 0,
      dryRunEnforced: doc.controlState.dryRun,
      ready: false,
      missing: ['dry-run-not-written'],
    };
  }

  const store = options.storeFactory
    ? options.storeFactory(doc)
    : createAwsSdkDynamoDbResponseStore({
        tableName: doc.tableName,
        region: doc.region,
        expectedAwsAccountId: doc.expectedAwsAccountId,
      });

  if (options.verifyOnly) {
    const readiness = await evaluateLiveReadiness({
      store,
      accountAlias: doc.controlState.accountAlias,
      region: doc.region,
      resourceId: doc.controlState.resourceId,
      priceVersion: doc.priceCatalog.priceVersion,
    });
    return {
      mode: 'verify-only',
      accountAlias: doc.controlState.accountAlias,
      region: doc.region,
      resourceId: doc.controlState.resourceId,
      priceVersion: doc.priceCatalog.priceVersion,
      actorCount: doc.actors?.length ?? 0,
      dryRunEnforced: doc.controlState.dryRun,
      ready: readiness.ready,
      missing: readiness.missing,
    };
  }

  const applied = await bootstrapLiveConfigurationSnapshot({
    store,
    controlState: doc.controlState,
    intent: doc.intent,
    priceCatalog: doc.priceCatalog,
    funding: doc.funding,
    actors: doc.actors,
    fleetTargets: doc.fleetTargets,
  });
  const readiness = await evaluateLiveReadiness({
    store,
    accountAlias: applied.accountAlias,
    region: applied.region,
    resourceId: applied.resourceId,
    priceVersion: applied.priceVersion,
  });
  if (!readiness.ready) {
    throw new Error(`Bootstrap readiness check failed after write: missing ${readiness.missing.join(', ')}`);
  }

  return {
    mode: 'applied-verified',
    accountAlias: applied.accountAlias,
    region: applied.region,
    resourceId: applied.resourceId,
    priceVersion: applied.priceVersion,
    actorCount: applied.actorCount,
    dryRunEnforced: applied.dryRunEnforced,
    ready: true,
    missing: [],
  };
}

function parseArgs(argv: readonly string[]): BootstrapCliOptions {
  let configPath = '';
  let dryRun = false;
  let verifyOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--config' && argv[i + 1]) {
      configPath = argv[i + 1]!;
      i += 1;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--verify-only') {
      verifyOnly = true;
    }
  }
  if (!configPath) {
    throw new Error('Usage: node services/response/dist/bootstrap-cli.js --config <path> [--dry-run | --verify-only]');
  }
  return { configPath, dryRun, verifyOnly };
}

const entryArg = process.argv[1]?.replace(/\\/g, '/') ?? '';
if (entryArg.endsWith('/bootstrap-cli.js') || entryArg.endsWith('/bootstrap-cli.ts')) {
  const summary = await runBootstrapCli(parseArgs(process.argv.slice(2)));
  console.log(JSON.stringify(summary, null, 2));
  if (summary.mode === 'verify-only' && !summary.ready) {
    process.exitCode = 1;
  }
}
