import {
  ContractValidationError,
  parseFunding,
  parsePriceCatalog,
  parseResponseControlState,
  parseWorkloadIntent,
  AuthenticatedActorSchema,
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
}

/**
 * Scoped control-plane bootstrap writer for live stacks. Validates every trusted
 * record at the contract boundary, checks cross-record scope consistency, and
 * persists CONTROL#, INTENT#, PRICE#, FUNDING#, and optional ACTOR# snapshots.
 * Defaults remain safe (Ask mode / dry-run controlled externally by stack arming).
 */
export async function bootstrapLiveConfigurationSnapshot(
  input: LiveConfigurationBootstrapInput,
): Promise<LiveConfigurationBootstrapResult> {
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
    return parsed;
  });

  await input.store.putTrustedPriceCatalog(priceCatalog);
  await input.store.putTrustedFundingSnapshot(funding);
  await input.store.putTrustedWorkloadIntent(intent);
  await input.store.putTrustedControlState(controlState);
  for (const actor of parsedActors) {
    await input.store.putTrustedActorIdentity(actor);
  }

  return {
    accountAlias: controlState.accountAlias,
    region: controlState.region,
    resourceId: controlState.resourceId,
    priceVersion: priceCatalog.priceVersion,
    actorCount: parsedActors.length,
    dryRunEnforced: controlState.dryRun,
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
