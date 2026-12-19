import {
  AuthenticatedActorSchema,
  ContractValidationError,
  canonicalJson,
  parseFunding,
  parsePriceCatalog,
  parseResponseControlState,
  parseWorkloadIntent,
  type AuthenticatedActor,
  type Funding,
  type PriceCatalog,
  type ResponseControlState,
  type WorkloadIntent,
} from '@credit-guard/contracts';
import type { DynamoDbResponseStore } from './dynamodb-store.js';

export interface LiveConfigurationBootstrapInput {
  readonly store: DynamoDbResponseStore;
  readonly controlState: ResponseControlState;
  readonly intent: WorkloadIntent;
  readonly priceCatalog: PriceCatalog;
  readonly funding: Funding;
  readonly actors?: readonly AuthenticatedActor[];
}

export interface LiveConfigurationBootstrapResult {
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly priceVersion: string;
  readonly actorCount: number;
  readonly dryRunEnforced: boolean;
  readonly verifiedReadBack: true;
}

function assertReadBackMatches<T>(label: string, expected: T, actual: T | null): void {
  if (!actual) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'BootstrapReadBackMismatch',
      `Bootstrap read-back failed: '${label}' missing after write`,
      [{ path: label, message: 'Record missing on read-back verification' }],
    );
  }
  if (canonicalJson(expected) !== canonicalJson(actual)) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'BootstrapReadBackMismatch',
      `Bootstrap read-back mismatch: '${label}' differs from validated payload`,
      [{ path: label, message: 'Read-back payload mismatch' }],
    );
  }
}

export function validateBootstrapConfiguration(input: Omit<LiveConfigurationBootstrapInput, 'store'>) {
  const controlState = parseResponseControlState(input.controlState);
  const intent = parseWorkloadIntent(input.intent);
  const priceCatalog = parsePriceCatalog(input.priceCatalog);
  const funding = parseFunding(input.funding);

  if (
    controlState.accountAlias !== intent.accountAlias ||
    controlState.region !== intent.region ||
    controlState.resourceId !== intent.resourceId ||
    funding.accountAlias !== controlState.accountAlias
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'BootstrapScopeMismatch',
      'Bootstrap records must share the same accountAlias, region, and resourceId scope.',
      [{ path: 'accountAlias', message: 'Cross-record scope mismatch during bootstrap' }],
    );
  }

  const parsedActors = (input.actors ?? []).map((actor) => {
    const parsed = AuthenticatedActorSchema.parse(actor);
    if (
      parsed.accountAlias !== controlState.accountAlias ||
      parsed.expectedAwsAccountId !== controlState.expectedAwsAccountId
    ) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'BootstrapActorScopeMismatch',
        `Actor '${parsed.actorId}' scope does not match control state account scope.`,
        [{ path: 'actors', message: 'Actor scope mismatch' }],
      );
    }
    if (!parsed.roles.some((r) => r.startsWith('credit-guard:'))) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'BootstrapActorRoleInvalid',
        `Actor '${parsed.actorId}' must declare at least one credit-guard:* role.`,
        [{ path: 'actors', message: 'Missing credit-guard:* role' }],
      );
    }
    if (Date.parse(parsed.sessionExpiresAtUtc) <= Date.parse(parsed.authenticatedAtUtc)) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'BootstrapActorWindowInvalid',
        `Actor '${parsed.actorId}' sessionExpiresAtUtc must follow authenticatedAtUtc.`,
        [{ path: 'actors', message: 'Invalid session timestamp window' }],
      );
    }
    return parsed;
  });

  return { controlState, intent, priceCatalog, funding, parsedActors };
}

/**
 * Scoped control-plane bootstrap writer for live stacks. Validates every trusted
 * record at the contract boundary, checks cross-record scope and operator claims,
 * persists PRICE#, FUNDING#, INTENT#, CONTROL#, and optional ACTOR# snapshots,
 * then reads every written record back and confirms canonical equality.
 */
export async function bootstrapLiveConfigurationSnapshot(
  input: LiveConfigurationBootstrapInput,
): Promise<LiveConfigurationBootstrapResult> {
  const { controlState, intent, priceCatalog, funding, parsedActors } =
    validateBootstrapConfiguration(input);

  await input.store.putTrustedPriceCatalog(priceCatalog);
  await input.store.putTrustedFundingSnapshot(funding);
  await input.store.putTrustedWorkloadIntent(intent);
  await input.store.putTrustedControlState(controlState);
  for (const actor of parsedActors) {
    await input.store.putTrustedActorIdentity(actor);
  }

  // Read back every record and verify canonical equality before reporting ready.
  const [readCatalog, readFunding, readIntent, readControls] = await Promise.all([
    input.store.getTrustedPriceCatalog(priceCatalog.priceVersion),
    input.store.getTrustedFundingSnapshot(funding.accountAlias),
    input.store.getTrustedWorkloadIntent(
      intent.accountAlias,
      intent.region,
      intent.resourceId,
    ),
    input.store.getTrustedControlState(
      controlState.accountAlias,
      controlState.region,
      controlState.resourceId,
    ),
  ]);
  assertReadBackMatches(`PRICE#${priceCatalog.priceVersion}`, priceCatalog, readCatalog);
  assertReadBackMatches(`FUNDING#${funding.accountAlias}`, funding, readFunding);
  assertReadBackMatches(`INTENT#${intent.resourceId}`, intent, readIntent);
  assertReadBackMatches(`CONTROL#${controlState.resourceId}`, controlState, readControls);

  for (const actor of parsedActors) {
    const readActor = await input.store.getTrustedActorIdentity(actor.actorId);
    assertReadBackMatches(`ACTOR#${actor.actorId}`, actor, readActor);
  }

  return {
    accountAlias: controlState.accountAlias,
    region: controlState.region,
    resourceId: controlState.resourceId,
    priceVersion: priceCatalog.priceVersion,
    actorCount: parsedActors.length,
    dryRunEnforced: controlState.dryRun,
    verifiedReadBack: true,
  };
}

export interface LiveReadinessReport {
  readonly ready: boolean;
  readonly missing: readonly string[];
}

/**
 * Checks whether a fresh table has all trusted configuration snapshots required
 * before the scheduled investigator can evaluate observations or start a workflow.
 */
export async function evaluateLiveReadiness(params: {
  readonly store: DynamoDbResponseStore;
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly priceVersion: string;
}): Promise<LiveReadinessReport> {
  const missing: string[] = [];
  const [controls, intent, catalog, funding] = await Promise.all([
    params.store.getTrustedControlState(params.accountAlias, params.region, params.resourceId),
    params.store.getTrustedWorkloadIntent(params.accountAlias, params.region, params.resourceId),
    params.store.getTrustedPriceCatalog(params.priceVersion),
    params.store.getTrustedFundingSnapshot(params.accountAlias),
  ]);
  if (!controls) missing.push('CONTROL#');
  if (!intent) missing.push('INTENT#');
  if (!catalog) missing.push(`PRICE#${params.priceVersion}`);
  if (!funding) missing.push(`FUNDING#${params.accountAlias}`);
  return {
    ready: missing.length === 0,
    missing,
  };
}

export interface BootstrapConfigDocument {
  readonly tableName: string;
  readonly region: string;
  readonly expectedAwsAccountId: string;
  readonly controlState: ResponseControlState;
  readonly intent: WorkloadIntent;
  readonly priceCatalog: PriceCatalog;
  readonly funding: Funding;
  readonly actors?: readonly AuthenticatedActor[];
}
