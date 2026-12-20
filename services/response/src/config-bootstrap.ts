import {
  AuthenticatedActorSchema,
  ContractValidationError,
  FleetRegistrySchema,
  SCHEMA_VERSION_V1,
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
  /**
   * Additional monitored Lambda targets (intent + control each). When present,
   * a FLEET# registry listing the primary and these targets is written too.
   */
  readonly fleetTargets?: readonly FleetTargetConfig[];
}

export interface FleetTargetConfig {
  readonly intent: WorkloadIntent;
  readonly controlState: ResponseControlState;
}

export interface LiveConfigurationBootstrapResult {
  readonly accountAlias: string;
  readonly region: string;
  readonly resourceId: string;
  readonly priceVersion: string;
  readonly actorCount: number;
  readonly fleetTargetCount: number;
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

  const fleetTargets = (input.fleetTargets ?? []).map((t) => {
    const fIntent = parseWorkloadIntent(t.intent);
    const fControl = parseResponseControlState(t.controlState);
    if (
      fIntent.accountAlias !== controlState.accountAlias ||
      fIntent.region !== controlState.region ||
      fControl.accountAlias !== controlState.accountAlias ||
      fControl.region !== controlState.region ||
      fControl.expectedAwsAccountId !== controlState.expectedAwsAccountId ||
      fControl.resourceId !== fIntent.resourceId ||
      fIntent.resourceId === intent.resourceId
    ) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'BootstrapFleetScopeMismatch',
        `Fleet target '${fIntent.resourceId}' must share the primary account scope and differ from it.`,
        [{ path: 'fleetTargets', message: 'Fleet target scope mismatch' }],
      );
    }
    return { intent: fIntent, controlState: fControl };
  });
  const fleet = input.fleetTargets
    ? FleetRegistrySchema.parse({
        schemaVersion: SCHEMA_VERSION_V1,
        accountAlias: controlState.accountAlias,
        region: controlState.region,
        targets: [intent, ...fleetTargets.map((t) => t.intent)].map((i) => ({
          resourceId: i.resourceId,
          functionName: i.resourceId.replace(/^lambda:/, ''),
        })),
        updatedAtUtc: controlState.updatedAtUtc,
      })
    : null;

  return { controlState, intent, priceCatalog, funding, parsedActors, fleetTargets, fleet };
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
  const { controlState, intent, priceCatalog, funding, parsedActors, fleetTargets, fleet } =
    validateBootstrapConfiguration(input);
  if (fleet && !input.store.putTrustedFleetRegistry) {
    throw new Error('Store does not support fleet registries');
  }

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

  for (const t of fleetTargets) {
    await input.store.putTrustedWorkloadIntent(t.intent);
    await input.store.putTrustedControlState(t.controlState);
    const [ri, rc] = await Promise.all([
      input.store.getTrustedWorkloadIntent(t.intent.accountAlias, t.intent.region, t.intent.resourceId),
      input.store.getTrustedControlState(t.controlState.accountAlias, t.controlState.region, t.controlState.resourceId),
    ]);
    assertReadBackMatches(`INTENT#${t.intent.resourceId}`, t.intent, ri);
    assertReadBackMatches(`CONTROL#${t.controlState.resourceId}`, t.controlState, rc);
  }
  if (fleet) {
    await input.store.putTrustedFleetRegistry!(fleet);
    const readFleet = await input.store.getTrustedFleetRegistry!(fleet.accountAlias, fleet.region);
    assertReadBackMatches(`FLEET#${fleet.accountAlias}`, fleet, readFleet);
  }

  return {
    accountAlias: controlState.accountAlias,
    region: controlState.region,
    resourceId: controlState.resourceId,
    priceVersion: priceCatalog.priceVersion,
    actorCount: parsedActors.length,
    fleetTargetCount: fleet ? fleet.targets.length : 1,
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
  readonly fleetTargets?: readonly FleetTargetConfig[];
}
