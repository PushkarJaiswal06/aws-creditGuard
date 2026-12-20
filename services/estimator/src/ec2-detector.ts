import { createHash } from 'node:crypto';
import {
  ContractValidationError,
  SCHEMA_VERSION_V1,
  UtcTimestampSchema,
  canonicalJson,
  canonicalizeEc2ProposalForDigest,
  evaluateFreshness,
  parseEc2ActivitySnapshot,
  parseEc2IncidentAssessment,
  parseEc2InventoryItem,
  parseEc2LifecycleObservation,
  parseEc2PriceCatalog,
  parseEc2WorkloadIntent,
  parseEvidence,
  parseWithBoundary,
  type CoverageStatus,
  type CreatorAttribution,
  type Ec2ActivitySnapshot,
  type Ec2IncidentAssessment,
  type Ec2InventoryItem,
  type Ec2LifecycleObservation,
  type Ec2PriceCatalog,
  type Ec2PriceRate,
  type Ec2StopProposal,
  type Ec2WorkloadIntent,
  type Evidence,
  type IncidentStatus,
} from '@credit-guard/contracts';
import {
  ZERO_USD,
  addRational,
  divRational,
  formatExactDecimal,
  maxRational,
  mulRational,
  rationalFromDecimal,
  rationalFromNumber,
  subRational,
  toMoney,
  type RationalUsd,
} from './money.js';
import { DEFAULT_POLICY_VERSION, defaultSha256Hex } from './detector.js';

export const EC2_DETECTOR_VERSION_V1 = 'ec2-creation-detector-v1.0.0';

export const EC2_PRICE_CATALOG_V1: Ec2PriceCatalog = parseEc2PriceCatalog({
  schemaVersion: SCHEMA_VERSION_V1,
  priceVersion: 'ec2-rates-v1.0.0',
  publishedAtUtc: '2026-12-17T00:00:00Z',
  currency: 'USD',
  rates: [
    {
      schemaVersion: SCHEMA_VERSION_V1,
      priceVersion: 'ec2-rates-v1.0.0',
      rateId: 'us-east-1-ec2-t3-medium-linux',
      service: 'aws-ec2',
      region: 'us-east-1',
      sku: 'EC2-USE1-T3MEDIUM-LINUX',
      meter: 'ec2-compute',
      unit: 'instance-hours',
      dimensions: { instanceType: 't3.medium', operatingSystem: 'Linux', tenancy: 'shared' },
      currency: 'USD',
      ratePerUnitUsd: '0.0416',
      effectiveInterval: { startUtc: '2026-01-01T00:00:00Z', endUtc: '2028-01-01T00:00:00Z' },
      source: 'synthetic-aws-reference-catalog',
      roundingMode: 'HALF_UP',
    },
    {
      schemaVersion: SCHEMA_VERSION_V1,
      priceVersion: 'ec2-rates-v1.0.0',
      rateId: 'us-east-1-ec2-t3-small-linux',
      service: 'aws-ec2',
      region: 'us-east-1',
      sku: 'EC2-USE1-T3SMALL-LINUX',
      meter: 'ec2-compute',
      unit: 'instance-hours',
      dimensions: { instanceType: 't3.small', operatingSystem: 'Linux', tenancy: 'shared' },
      currency: 'USD',
      ratePerUnitUsd: '0.0208',
      effectiveInterval: { startUtc: '2026-01-01T00:00:00Z', endUtc: '2028-01-01T00:00:00Z' },
      source: 'synthetic-aws-reference-catalog',
      roundingMode: 'HALF_UP',
    },
    {
      schemaVersion: SCHEMA_VERSION_V1,
      priceVersion: 'ec2-rates-v1.0.0',
      rateId: 'us-east-1-ec2-m6i-large-linux',
      service: 'aws-ec2',
      region: 'us-east-1',
      sku: 'EC2-USE1-M6ILARGE-LINUX',
      meter: 'ec2-compute',
      unit: 'instance-hours',
      dimensions: { instanceType: 'm6i.large', operatingSystem: 'Linux', tenancy: 'shared' },
      currency: 'USD',
      ratePerUnitUsd: '0.0960',
      effectiveInterval: { startUtc: '2026-01-01T00:00:00Z', endUtc: '2028-01-01T00:00:00Z' },
      source: 'synthetic-aws-reference-catalog',
      roundingMode: 'HALF_UP',
    },
    {
      schemaVersion: SCHEMA_VERSION_V1,
      priceVersion: 'ec2-rates-v1.0.0',
      rateId: 'us-east-1-ebs-gp3',
      service: 'aws-ec2',
      region: 'us-east-1',
      sku: 'EBS-USE1-GP3',
      meter: 'ebs-storage',
      unit: 'gb-months',
      dimensions: { ebsVolumeType: 'gp3' },
      currency: 'USD',
      ratePerUnitUsd: '0.08',
      effectiveInterval: { startUtc: '2026-01-01T00:00:00Z', endUtc: '2028-01-01T00:00:00Z' },
      source: 'synthetic-aws-reference-catalog',
      roundingMode: 'HALF_UP',
    },
    {
      schemaVersion: SCHEMA_VERSION_V1,
      priceVersion: 'ec2-rates-v1.0.0',
      rateId: 'us-east-1-ebs-gp2',
      service: 'aws-ec2',
      region: 'us-east-1',
      sku: 'EBS-USE1-GP2',
      meter: 'ebs-storage',
      unit: 'gb-months',
      dimensions: { ebsVolumeType: 'gp2' },
      currency: 'USD',
      ratePerUnitUsd: '0.10',
      effectiveInterval: { startUtc: '2026-01-01T00:00:00Z', endUtc: '2028-01-01T00:00:00Z' },
      source: 'synthetic-aws-reference-catalog',
      roundingMode: 'HALF_UP',
    },
    {
      schemaVersion: SCHEMA_VERSION_V1,
      priceVersion: 'ec2-rates-v1.0.0',
      rateId: 'us-east-1-public-ipv4',
      service: 'aws-ec2',
      region: 'us-east-1',
      sku: 'VPC-USE1-PUBLIC-IPV4',
      meter: 'public-ipv4',
      unit: 'address-hours',
      dimensions: {},
      currency: 'USD',
      ratePerUnitUsd: '0.005',
      effectiveInterval: { startUtc: '2026-01-01T00:00:00Z', endUtc: '2028-01-01T00:00:00Z' },
      source: 'synthetic-aws-reference-catalog',
      roundingMode: 'HALF_UP',
    },
  ],
});

function deterministicId(prefix: string, payload: unknown, sha256: (s: string) => string): string {
  return `${prefix}-${sha256(canonicalJson(payload)).slice(0, 16)}`;
}

const EC2_STATE_ORDER: Record<Ec2LifecycleObservation['state'], number> = {
  pending: 0,
  running: 1,
  stopping: 2,
  stopped: 3,
  'shutting-down': 4,
  terminated: 5,
};

function ec2Fingerprint(obs: Ec2LifecycleObservation): string {
  return canonicalJson({
    accountAlias: obs.accountAlias,
    region: obs.region,
    resourceId: obs.resourceId,
    state: obs.state,
    eventAtUtc: obs.eventAtUtc,
    instanceSpecs: obs.instanceSpecs,
    creatorAttribution: obs.creatorAttribution,
  });
}

function findEc2Rate(
  catalog: Ec2PriceCatalog,
  region: string,
  meter: Ec2PriceRate['meter'],
  atUtc: string,
  matcher: (rate: Ec2PriceRate) => boolean,
): Ec2PriceRate | null {
  const atMs = Date.parse(atUtc);
  for (const rate of catalog.rates) {
    if (
      rate.region === region &&
      rate.meter === meter &&
      atMs >= Date.parse(rate.effectiveInterval.startUtc) &&
      atMs < Date.parse(rate.effectiveInterval.endUtc) &&
      matcher(rate)
    ) {
      return rate;
    }
  }
  return null;
}

interface BuiltEc2InventoryWithRationals {
  readonly item: Ec2InventoryItem;
  readonly latestEventAtUtc: string;
  readonly runningSinceUtc: string | null;
  readonly totalRunningRational: RationalUsd;
  readonly residualStoppedRational: RationalUsd;
}

function buildPricedEc2InventoryWithRationals(params: {
  readonly observations: readonly unknown[];
  readonly catalog?: unknown;
  readonly inventoryRecordedAtUtc: string;
  readonly priorDuplicatesCollapsed?: number;
}): BuiltEc2InventoryWithRationals {
  const catalog = parseEc2PriceCatalog(params.catalog ?? EC2_PRICE_CATALOG_V1);
  const inventoryRecordedAtUtc = parseWithBoundary(
    'inventoryRecordedAtUtc',
    UtcTimestampSchema,
    params.inventoryRecordedAtUtc,
  );
  if (params.observations.length === 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'Ec2InventoryItem',
      'At least one EC2 lifecycle observation is required to build priced inventory',
      [{ path: 'observations', message: 'Expected non-empty observations array' }],
    );
  }

  const parsed = params.observations.map((o) => parseEc2LifecycleObservation(o));
  const byTransitionKey = new Map<string, string>();
  const deduped: Ec2LifecycleObservation[] = [];
  const priorDuplicates = params.priorDuplicatesCollapsed ?? 0;
  if (!Number.isInteger(priorDuplicates) || priorDuplicates < 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'Ec2InventoryItem',
      'priorDuplicatesCollapsed must be a non-negative integer',
      [{ path: 'priorDuplicatesCollapsed', message: 'Expected non-negative integer' }],
    );
  }
  let duplicateEventsCollapsed = priorDuplicates;

  for (const obs of parsed) {
    if (
      obs.accountAlias !== parsed[0]!.accountAlias ||
      obs.region !== parsed[0]!.region ||
      obs.resourceId !== parsed[0]!.resourceId
    ) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        'All EC2 lifecycle observations for one inventory item must share accountAlias, region, and resourceId',
        [{ path: 'resourceId', message: 'Scope mismatch across EC2 observations' }],
      );
    }

    const fp = ec2Fingerprint(obs);
    const transitionKey = `${obs.accountAlias}::${obs.region}::${obs.resourceId}::${obs.state}::${obs.eventAtUtc}`;
    const existing = byTransitionKey.get(transitionKey);
    if (existing !== undefined) {
      if (existing !== fp) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'Ec2LifecycleObservation',
          `Conflicting EC2 lifecycle transition for ${transitionKey}`,
          [{ path: 'instanceSpecs', message: 'Conflicting specs for duplicate lifecycle transition' }],
        );
      }
      duplicateEventsCollapsed += 1;
      continue;
    }
    byTransitionKey.set(transitionKey, fp);
    deduped.push(obs);
  }

  deduped.sort((a, b) => {
    const timeDiff = Date.parse(a.eventAtUtc) - Date.parse(b.eventAtUtc);
    if (timeDiff !== 0) {
      return timeDiff;
    }
    const stateDiff = EC2_STATE_ORDER[a.state] - EC2_STATE_ORDER[b.state];
    if (stateDiff !== 0) {
      return stateDiff;
    }
    return a.observationId.localeCompare(b.observationId);
  });
  const first = deduped[0]!;
  const latest = deduped[deduped.length - 1]!;
  const specs = latest.instanceSpecs;

  let runningSinceUtc: string | null = null;
  for (const obs of deduped) {
    if (obs.state === 'running') {
      if (runningSinceUtc === null) {
        runningSinceUtc = obs.eventAtUtc;
      }
    } else {
      runningSinceUtc = null;
    }
  }

  const eventMs = Date.parse(first.eventAtUtc);
  const receivedMs = Date.parse(first.receivedAtUtc);
  const inventoryMs = Date.parse(inventoryRecordedAtUtc);

  for (const obs of deduped) {
    const obsEventMs = Date.parse(obs.eventAtUtc);
    const obsReceivedMs = Date.parse(obs.receivedAtUtc);
    if (obsReceivedMs < obsEventMs) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'TemporalInconsistency',
        `EC2 observation '${obs.observationId}' receivedAtUtc (${obs.receivedAtUtc}) precedes eventAtUtc (${obs.eventAtUtc})`,
        [{ path: 'receivedAtUtc', message: 'receivedAtUtc must not precede eventAtUtc' }],
      );
    }
    if (inventoryMs < obsReceivedMs) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'TemporalInconsistency',
        `inventoryRecordedAtUtc (${inventoryRecordedAtUtc}) precedes EC2 observation '${obs.observationId}' receivedAtUtc (${obs.receivedAtUtc})`,
        [{ path: 'inventoryRecordedAtUtc', message: 'inventoryRecordedAtUtc must not precede receivedAtUtc' }],
      );
    }
  }

  const eventToArrivalSeconds = Math.floor((receivedMs - eventMs) / 1000);
  const arrivalToInventorySeconds = Math.floor((inventoryMs - receivedMs) / 1000);
  const totalProcessingSeconds = eventToArrivalSeconds + arrivalToInventorySeconds;

  const verifiedAttributions = deduped
    .map((o) => o.creatorAttribution)
    .filter((attr) => attr.status === 'verified');
  let creatorAttribution: CreatorAttribution = latest.creatorAttribution;
  if (verifiedAttributions.length > 0) {
    const primaryVerified = verifiedAttributions[0]!;
    for (const candidate of verifiedAttributions.slice(1)) {
      if (candidate.principalAlias !== primaryVerified.principalAlias) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'CreatorAttribution',
          `Conflicting verified creatorAttribution principals ('${String(primaryVerified.principalAlias)}' vs '${String(candidate.principalAlias)}')`,
          [{ path: 'creatorAttribution', message: 'Conflicting verified creator principals' }],
        );
      }
    }
    creatorAttribution = primaryVerified;
  }

  const missingPrices: string[] = [];
  const computeRequired = latest.state === 'running';
  const computeRate = computeRequired
    ? findEc2Rate(
        catalog,
        latest.region,
        'ec2-compute',
        latest.eventAtUtc,
        (r) =>
          r.dimensions.instanceType === specs.instanceType &&
          r.dimensions.operatingSystem === specs.operatingSystem &&
          r.dimensions.tenancy === specs.tenancy,
      )
    : null;
  let computeHourly = ZERO_USD;
  if (computeRequired) {
    if (computeRate === null) {
      missingPrices.push(
        `${latest.region}:aws-ec2:ec2-compute:${specs.instanceType}:${specs.operatingSystem}:${specs.tenancy}`,
      );
    } else {
      computeHourly = rationalFromDecimal(computeRate.ratePerUnitUsd);
    }
  }

  let storageHourly = ZERO_USD;
  let storageApplicable = false;
  let storageMissing = false;
  const pushMissingPrice = (key: string) => {
    if (!missingPrices.includes(key)) {
      missingPrices.push(key);
    }
  };

  if (specs.attachedEbsVolumes && specs.attachedEbsVolumes.length > 0) {
    storageApplicable = true;
    for (const vol of specs.attachedEbsVolumes) {
      const ebsRate = findEc2Rate(
        catalog,
        latest.region,
        'ebs-storage',
        latest.eventAtUtc,
        (r) => r.dimensions.ebsVolumeType === vol.volumeType,
      );
      if (ebsRate === null) {
        storageMissing = true;
        pushMissingPrice(`${latest.region}:aws-ec2:ebs-storage:${vol.volumeType}`);
      } else {
        storageHourly = addRational(
          storageHourly,
          divRational(
            mulRational(rationalFromNumber(vol.sizeGb), rationalFromDecimal(ebsRate.ratePerUnitUsd)),
            rationalFromNumber(730),
          ),
        );
      }
    }
  } else if (specs.attachedEbsGb > 0) {
    storageApplicable = true;
    const ebsRate = findEc2Rate(
      catalog,
      latest.region,
      'ebs-storage',
      latest.eventAtUtc,
      (r) => r.dimensions.ebsVolumeType === specs.ebsVolumeType,
    );
    if (ebsRate === null) {
      storageMissing = true;
      pushMissingPrice(`${latest.region}:aws-ec2:ebs-storage:${specs.ebsVolumeType}`);
    } else {
      storageHourly = divRational(
        mulRational(rationalFromNumber(specs.attachedEbsGb), rationalFromDecimal(ebsRate.ratePerUnitUsd)),
        rationalFromNumber(730),
      );
    }
  }

  if (specs.ebsDetailsComplete === false) {
    storageApplicable = true;
    storageMissing = true;
    pushMissingPrice(`${latest.region}:aws-ec2:ebs-storage:missing-details`);
  }

  let addressHourly = ZERO_USD;
  if (specs.elasticIpCount > 0) {
    const ipRate = findEc2Rate(
      catalog,
      latest.region,
      'public-ipv4',
      latest.eventAtUtc,
      () => true,
    );
    if (ipRate === null) {
      pushMissingPrice(`${latest.region}:aws-ec2:public-ipv4`);
    } else {
      addressHourly = mulRational(
        rationalFromNumber(specs.elasticIpCount),
        rationalFromDecimal(ipRate.ratePerUnitUsd),
      );
    }
  }

  const residualStoppedHourly = addRational(storageHourly, addressHourly);
  const totalRunningHourly = addRational(computeHourly, residualStoppedHourly);

  const applicableMeterCount =
    (computeRequired ? 1 : 0) + (storageApplicable ? 1 : 0) + (specs.elasticIpCount > 0 ? 1 : 0);

  let coverageStatus: CoverageStatus = 'complete';
  if (missingPrices.length > 0 || specs.ebsDetailsComplete === false) {
    const missingBucketCount =
      (computeRequired && computeRate === null ? 1 : 0) +
      (storageMissing ? 1 : 0) +
      (specs.elasticIpCount > 0 && missingPrices.includes(`${latest.region}:aws-ec2:public-ipv4`)
        ? 1
        : 0);
    coverageStatus =
      (computeRequired && computeRate === null) ||
      (applicableMeterCount > 0 && missingBucketCount >= applicableMeterCount)
        ? 'unknown'
        : 'partial';
  }

  // Anchor inventory identity on scope rather than first.eventAtUtc so delayed
  // 'pending' arrivals do not flip inventoryId after 'running' arrives.
  const inventoryId = createHash('sha256')
    .update(
      canonicalJson({
        accountAlias: latest.accountAlias,
        region: latest.region,
        resourceId: latest.resourceId,
      }),
    )
    .digest('hex')
    .slice(0, 16);

  return {
    item: parseEc2InventoryItem({
      schemaVersion: SCHEMA_VERSION_V1,
      inventoryId: `inv-ec2-${inventoryId}`,
      accountAlias: latest.accountAlias,
      region: latest.region,
      service: 'aws-ec2',
      resourceId: latest.resourceId,
      currentState: latest.state,
      launchAtUtc: first.eventAtUtc,
      firstEventAtUtc: first.eventAtUtc,
      firstReceivedAtUtc: first.receivedAtUtc,
      inventoryRecordedAtUtc,
      timing: {
        eventToArrivalSeconds,
        arrivalToInventorySeconds,
        totalProcessingSeconds,
      },
      instanceSpecs: specs,
      creatorAttribution,
      priceVersion: catalog.priceVersion,
      computeHourlyUsd: toMoney(computeHourly),
      residualStorageHourlyUsd: toMoney(storageHourly),
      residualAddressHourlyUsd: toMoney(addressHourly),
      totalHourlyRunningUsd: toMoney(totalRunningHourly),
      residualHourlyStoppedUsd: toMoney(residualStoppedHourly),
      coverageStatus,
      missingPrices,
      duplicateEventsCollapsed,
      sourceObservationIds: deduped.map((o) => o.observationId),
      isSynthetic: deduped.some((o) => o.isSynthetic),
    }),
    totalRunningRational: totalRunningHourly,
    residualStoppedRational: residualStoppedHourly,
    latestEventAtUtc: latest.eventAtUtc,
    runningSinceUtc,
  };
}

export function buildPricedEc2InventoryItem(params: {
  readonly observations: readonly unknown[];
  readonly catalog?: unknown;
  readonly inventoryRecordedAtUtc: string;
  readonly priorDuplicatesCollapsed?: number;
}): Ec2InventoryItem {
  return buildPricedEc2InventoryWithRationals(params).item;
}

function findProtectedTagMatches(
  tags: Readonly<Record<string, string>> | undefined,
  protectedTagKeys: readonly string[] | undefined,
): string[] {
  if (!tags) {
    return [];
  }
  const matched = new Set<string>();
  const isTruthyTag = (value: string | undefined): boolean => {
    if (value === undefined) {
      return false;
    }
    const norm = value.trim().toLowerCase();
    return norm.length > 0 && norm !== 'false' && norm !== '0' && norm !== 'no';
  };
  if (isTruthyTag(tags['credit-guard:protected'])) {
    matched.add('credit-guard:protected');
  }
  const protectionVal = tags['credit-guard:protection']?.trim().toLowerCase();
  if (
    protectionVal === 'protected' ||
    protectionVal === 'guard-infrastructure' ||
    protectionVal === 'true'
  ) {
    matched.add('credit-guard:protection');
  }
  for (const key of protectedTagKeys ?? []) {
    if (isTruthyTag(tags[key])) {
      matched.add(key);
    }
  }
  return [...matched].sort();
}

export const DEFAULT_EC2_MIN_RUNNING_AGE_SECONDS = 1800;
export const DEFAULT_EC2_MAX_IDLE_CPU_PERCENT = 5;
export const DEFAULT_EC2_MAX_IDLE_NETWORK_BYTES_PER_HOUR = 1_048_576;
export const DEFAULT_EC2_MIN_ACTIVITY_SAMPLES = 3;
export const DEFAULT_EC2_MAX_ACTIVITY_AGE_SECONDS = 900;

export interface EvaluateEc2IncidentParams {
  readonly observations: readonly unknown[];
  readonly intent: unknown;
  readonly referenceUtc: string;
  readonly inventoryRecordedAtUtc?: string;
  readonly catalog?: unknown;
  readonly priorDuplicatesCollapsed?: number;
  readonly additionalEvidence?: readonly unknown[];
  readonly activitySnapshot?: unknown;
  readonly minRunningAgeSeconds?: number;
  readonly maxCpuPercentForIdle?: number;
  readonly maxNetworkBytesPerHourForIdle?: number;
  readonly minActivitySamples?: number;
  readonly maxActivityAgeSeconds?: number;
  readonly horizonHours?: number;
  readonly policyVersion?: string;
  readonly proposalTtlSeconds?: number;
  readonly maxObservationAgeSeconds?: number;
  readonly detectorVersion?: string;
  readonly sha256?: (input: string) => string;
}

export function evaluateEc2CreationIncident(
  params: EvaluateEc2IncidentParams,
): Ec2IncidentAssessment {
  const intent: Ec2WorkloadIntent = parseEc2WorkloadIntent(params.intent);
  const referenceUtc = parseWithBoundary('referenceUtc', UtcTimestampSchema, params.referenceUtc);
  const inventoryRecordedAtUtc = parseWithBoundary(
    'inventoryRecordedAtUtc',
    UtcTimestampSchema,
    params.inventoryRecordedAtUtc ?? referenceUtc,
  );
  const catalog = parseEc2PriceCatalog(params.catalog ?? EC2_PRICE_CATALOG_V1);
  const horizonHours = params.horizonHours ?? 18;
  const policyVersion = params.policyVersion ?? DEFAULT_POLICY_VERSION;
  const proposalTtlSeconds = params.proposalTtlSeconds ?? 1800;
  const maxObservationAgeSeconds = params.maxObservationAgeSeconds ?? 86_400;

  // Reject invalid caller numeric overrides explicitly even if intent.idlePolicy is present.
  if (
    params.priorDuplicatesCollapsed !== undefined &&
    (!Number.isInteger(params.priorDuplicatesCollapsed) || params.priorDuplicatesCollapsed < 0)
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'EvaluateEc2IncidentParams',
      'priorDuplicatesCollapsed must be a non-negative integer',
      [{ path: 'priorDuplicatesCollapsed', message: 'Expected non-negative integer' }],
    );
  }
  if (
    params.minRunningAgeSeconds !== undefined &&
    (!Number.isInteger(params.minRunningAgeSeconds) || params.minRunningAgeSeconds < 0)
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'EvaluateEc2IncidentParams',
      'minRunningAgeSeconds must be a non-negative integer',
      [{ path: 'minRunningAgeSeconds', message: 'Expected non-negative integer' }],
    );
  }
  if (
    params.maxCpuPercentForIdle !== undefined &&
    (!Number.isFinite(params.maxCpuPercentForIdle) ||
      params.maxCpuPercentForIdle < 0 ||
      params.maxCpuPercentForIdle > 100)
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'EvaluateEc2IncidentParams',
      'maxCpuPercentForIdle must be a finite percentage in [0, 100]',
      [{ path: 'maxCpuPercentForIdle', message: 'Expected finite number in [0, 100]' }],
    );
  }
  if (
    params.maxNetworkBytesPerHourForIdle !== undefined &&
    (!Number.isFinite(params.maxNetworkBytesPerHourForIdle) ||
      params.maxNetworkBytesPerHourForIdle < 0)
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'EvaluateEc2IncidentParams',
      'maxNetworkBytesPerHourForIdle must be a finite non-negative number',
      [{ path: 'maxNetworkBytesPerHourForIdle', message: 'Expected finite non-negative number' }],
    );
  }
  if (
    params.minActivitySamples !== undefined &&
    (!Number.isInteger(params.minActivitySamples) || params.minActivitySamples < 1)
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'EvaluateEc2IncidentParams',
      'minActivitySamples must be a positive integer',
      [{ path: 'minActivitySamples', message: 'Expected positive integer' }],
    );
  }
  if (
    params.maxActivityAgeSeconds !== undefined &&
    (!Number.isInteger(params.maxActivityAgeSeconds) || params.maxActivityAgeSeconds < 1)
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'EvaluateEc2IncidentParams',
      'maxActivityAgeSeconds must be a positive integer',
      [{ path: 'maxActivityAgeSeconds', message: 'Expected positive integer' }],
    );
  }

  const minRunningAgeSeconds =
    intent.idlePolicy?.minRunningAgeSeconds ??
    params.minRunningAgeSeconds ??
    DEFAULT_EC2_MIN_RUNNING_AGE_SECONDS;
  const maxCpuPercentForIdle =
    intent.idlePolicy?.maxCpuPercentForIdle ??
    params.maxCpuPercentForIdle ??
    DEFAULT_EC2_MAX_IDLE_CPU_PERCENT;
  const maxNetworkBytesPerHourForIdle =
    intent.idlePolicy?.maxNetworkBytesPerHourForIdle ??
    params.maxNetworkBytesPerHourForIdle ??
    DEFAULT_EC2_MAX_IDLE_NETWORK_BYTES_PER_HOUR;
  const minActivitySamples =
    intent.idlePolicy?.minActivitySamples ??
    params.minActivitySamples ??
    DEFAULT_EC2_MIN_ACTIVITY_SAMPLES;
  const trustedActivityAgeSeconds =
    intent.idlePolicy?.maxActivityAgeSeconds ??
    params.maxActivityAgeSeconds ??
    DEFAULT_EC2_MAX_ACTIVITY_AGE_SECONDS;
  const detectorVersion = params.detectorVersion ?? EC2_DETECTOR_VERSION_V1;
  const sha256 = params.sha256 ?? defaultSha256Hex;

  if (!Number.isInteger(minRunningAgeSeconds) || minRunningAgeSeconds < 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'EvaluateEc2IncidentParams',
      'minRunningAgeSeconds must be a non-negative integer',
      [{ path: 'minRunningAgeSeconds', message: 'Expected non-negative integer' }],
    );
  }
  if (
    !Number.isFinite(maxCpuPercentForIdle) ||
    maxCpuPercentForIdle < 0 ||
    maxCpuPercentForIdle > 100
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'EvaluateEc2IncidentParams',
      'maxCpuPercentForIdle must be a finite percentage in [0, 100]',
      [{ path: 'maxCpuPercentForIdle', message: 'Expected finite number in [0, 100]' }],
    );
  }
  if (!Number.isFinite(maxNetworkBytesPerHourForIdle) || maxNetworkBytesPerHourForIdle < 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'EvaluateEc2IncidentParams',
      'maxNetworkBytesPerHourForIdle must be a finite non-negative number',
      [{ path: 'maxNetworkBytesPerHourForIdle', message: 'Expected finite non-negative number' }],
    );
  }
  if (!Number.isInteger(minActivitySamples) || minActivitySamples < 1) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'EvaluateEc2IncidentParams',
      'minActivitySamples must be a positive integer',
      [{ path: 'minActivitySamples', message: 'Expected positive integer' }],
    );
  }
  if (!Number.isInteger(trustedActivityAgeSeconds) || trustedActivityAgeSeconds < 1) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'EvaluateEc2IncidentParams',
      'trustedActivityAgeSeconds must be a positive integer',
      [{ path: 'maxActivityAgeSeconds', message: 'Expected positive integer' }],
    );
  }
  if (!Number.isFinite(horizonHours) || horizonHours <= 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'EvaluateEc2IncidentParams',
      'horizonHours must be a positive finite number',
      [{ path: 'horizonHours', message: 'Expected positive finite number' }],
    );
  }
  if (!Number.isFinite(proposalTtlSeconds) || proposalTtlSeconds <= 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'EvaluateEc2IncidentParams',
      'proposalTtlSeconds must be a positive finite number',
      [{ path: 'proposalTtlSeconds', message: 'Expected positive finite number' }],
    );
  }
  if (!Number.isFinite(maxObservationAgeSeconds) || maxObservationAgeSeconds < 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'EvaluateEc2IncidentParams',
      'maxObservationAgeSeconds must be a finite non-negative number',
      [{ path: 'maxObservationAgeSeconds', message: 'Expected finite non-negative number' }],
    );
  }

  const builtInventory = buildPricedEc2InventoryWithRationals({
    observations: params.observations,
    catalog,
    inventoryRecordedAtUtc,
    priorDuplicatesCollapsed: params.priorDuplicatesCollapsed,
  });
  const inventoryItem = builtInventory.item;

  if (
    inventoryItem.accountAlias !== intent.accountAlias ||
    inventoryItem.region !== intent.region ||
    inventoryItem.resourceId !== intent.resourceId
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      `EC2 inventory scope (${inventoryItem.accountAlias}/${inventoryItem.region}/${inventoryItem.resourceId}) does not match Ec2WorkloadIntent (${intent.accountAlias}/${intent.region}/${intent.resourceId})`,
      [{ path: 'resourceId', message: 'EC2 inventory scope must match workload intent scope' }],
    );
  }

  const refMs = Date.parse(referenceUtc);
  const parsedAdditional = (params.additionalEvidence ?? []).map((ev) => parseEvidence(ev));
  const evidenceItems: Evidence[] = [];
  const staleOrInconsistentReasons: string[] = [];

  for (const ev of parsedAdditional) {
    if (
      ev.accountAlias !== intent.accountAlias ||
      ev.region !== intent.region ||
      ev.resourceId !== intent.resourceId
    ) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        `Additional EC2 evidence '${ev.evidenceId}' scope (${ev.accountAlias}/${ev.region}/${ev.resourceId}) does not match target scope (${intent.accountAlias}/${intent.region}/${intent.resourceId})`,
        [{ path: 'additionalEvidence', message: 'Additional evidence must match EC2 incident scope' }],
      );
    }

    // Recompute freshness at decision time against referenceUtc so aged collector
    // evidence cannot masquerade as fresh via stale collection-time status.
    const recomputedFreshness = evaluateFreshness(
      ev.freshness.observedAtUtc,
      referenceUtc,
      Math.min(ev.freshness.maxAgeSeconds, maxObservationAgeSeconds),
    );
    const effectiveFreshness =
      ev.freshness.status !== 'fresh' ? ev.freshness : recomputedFreshness;

    if (effectiveFreshness.status !== 'fresh') {
      staleOrInconsistentReasons.push(
        `EC2 evidence '${ev.evidenceId}' is ${effectiveFreshness.status} at decision time (${referenceUtc}).`,
      );
    } else if (
      (effectiveFreshness.observedAtUtc !== null &&
        Date.parse(effectiveFreshness.observedAtUtc) > refMs) ||
      Date.parse(ev.freshness.evaluatedAtUtc) > refMs
    ) {
      staleOrInconsistentReasons.push(
        `EC2 evidence '${ev.evidenceId}' contains future timestamps relative to referenceUtc (${referenceUtc}).`,
      );
    }

    // Keep source collector evidence immutable under its original ID while enforcing
    // decision-time freshness in memory against referenceUtc.
    evidenceItems.push(ev);
  }

  const inventoryFreshness = evaluateFreshness(
    builtInventory.latestEventAtUtc,
    referenceUtc,
    maxObservationAgeSeconds,
  );

  evidenceItems.push(
    parseEvidence({
      schemaVersion: SCHEMA_VERSION_V1,
      evidenceId: deterministicId(
        'evd-ec2-inv',
        {
          inventoryId: inventoryItem.inventoryId,
          currentState: inventoryItem.currentState,
          totalHourlyRunningUsd: inventoryItem.totalHourlyRunningUsd.exactUsd,
          missingPrices: inventoryItem.missingPrices,
          referenceUtc,
          freshness: inventoryFreshness,
        },
        sha256,
      ),
      accountAlias: inventoryItem.accountAlias,
      region: inventoryItem.region,
      resourceId: inventoryItem.resourceId,
      kind: 'ec2-inventory',
      sourceObservationIds: [...inventoryItem.sourceObservationIds],
      summary: `EC2 inventory ${inventoryItem.inventoryId}: state=${inventoryItem.currentState}, $${inventoryItem.totalHourlyRunningUsd.displayUsd}/hr running ($${inventoryItem.residualHourlyStoppedUsd.displayUsd}/hr residual EBS+IPv4), eventToArrival=${inventoryItem.timing.eventToArrivalSeconds}s, arrivalToInventory=${inventoryItem.timing.arrivalToInventorySeconds}s, duplicatesCollapsed=${inventoryItem.duplicateEventsCollapsed}`,
      measuredValue: `${inventoryItem.currentState} / $${inventoryItem.totalHourlyRunningUsd.displayUsd}/hr`,
      unit: 'state+USD/hr',
      window: null,
      freshness: inventoryFreshness,
      redactionLevel: 'redacted-alias',
    }),
  );

  if (Date.parse(inventoryItem.inventoryRecordedAtUtc) > refMs) {
    staleOrInconsistentReasons.push(
      `EC2 inventory timestamp (${inventoryItem.inventoryRecordedAtUtc}) is in the future relative to referenceUtc (${referenceUtc}).`,
    );
  }
  if (inventoryFreshness.status !== 'fresh') {
    const isFuture = Date.parse(builtInventory.latestEventAtUtc) > refMs;
    staleOrInconsistentReasons.push(
      isFuture
        ? `Latest EC2 lifecycle event (${builtInventory.latestEventAtUtc}) exceeds referenceUtc (${referenceUtc}).`
        : `EC2 lifecycle evidence is ${inventoryFreshness.status} (age ${String(inventoryFreshness.ageSeconds)}s > max ${inventoryFreshness.maxAgeSeconds}s).`,
    );
  }

  let parsedActivity: Ec2ActivitySnapshot | null = null;
  let activityFreshness = evaluateFreshness(null, referenceUtc, trustedActivityAgeSeconds);
  let retrievalFreshnessStatus: 'missing' | 'fresh' | 'stale' = 'missing';
  let measurementFreshnessStatus: 'missing' | 'fresh' | 'stale' = 'missing';
  let effectiveActivityAgeSeconds = trustedActivityAgeSeconds;
  let measurementElapsedMs = 0;

  if (params.activitySnapshot !== undefined && params.activitySnapshot !== null) {
    parsedActivity = parseEc2ActivitySnapshot(params.activitySnapshot);
    if (
      parsedActivity.accountAlias !== intent.accountAlias ||
      parsedActivity.region !== intent.region ||
      parsedActivity.resourceId !== intent.resourceId
    ) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        `EC2 activity snapshot scope (${parsedActivity.accountAlias}/${parsedActivity.region}/${parsedActivity.resourceId}) does not match target scope (${intent.accountAlias}/${intent.region}/${intent.resourceId})`,
        [{ path: 'activitySnapshot', message: 'Activity snapshot must match EC2 incident scope' }],
      );
    }

    // Untrusted snapshot.maxAgeSeconds may tighten the TTL, never extend past trustedActivityAgeSeconds,
    // and lifecycle maxObservationAgeSeconds must never relax activity measurement freshness.
    effectiveActivityAgeSeconds = Math.min(trustedActivityAgeSeconds, parsedActivity.maxAgeSeconds);
    const limitMs = effectiveActivityAgeSeconds * 1000;

    const rawRetrievalFreshness = evaluateFreshness(
      parsedActivity.observedAtUtc,
      referenceUtc,
      effectiveActivityAgeSeconds,
    );
    const retrievalObservedMs = Date.parse(parsedActivity.observedAtUtc);
    const retrievalElapsedMs = refMs - retrievalObservedMs;
    const retrievalFreshness =
      (retrievalElapsedMs > limitMs || retrievalObservedMs > refMs) &&
      rawRetrievalFreshness.status === 'fresh'
        ? { ...rawRetrievalFreshness, status: 'stale' as const }
        : rawRetrievalFreshness;
    retrievalFreshnessStatus = retrievalFreshness.status;

    const rawMeasurementFreshness = evaluateFreshness(
      parsedActivity.window.endUtc,
      referenceUtc,
      effectiveActivityAgeSeconds,
    );
    const measurementEndMs = Date.parse(parsedActivity.window.endUtc);
    measurementElapsedMs = refMs - measurementEndMs;
    const measurementFreshness =
      (measurementElapsedMs > limitMs || measurementEndMs > refMs) &&
      rawMeasurementFreshness.status === 'fresh'
        ? { ...rawMeasurementFreshness, status: 'stale' as const }
        : rawMeasurementFreshness;
    measurementFreshnessStatus = measurementFreshness.status;

    activityFreshness =
      measurementFreshness.status !== 'fresh' ? measurementFreshness : retrievalFreshness;
    evidenceItems.push(
      parseEvidence({
        schemaVersion: SCHEMA_VERSION_V1,
        evidenceId: deterministicId(
          'evd-ec2-act',
          {
            accountAlias: intent.accountAlias,
            region: intent.region,
            resourceId: intent.resourceId,
            source: parsedActivity.source,
            window: parsedActivity.window,
            observedAtUtc: parsedActivity.observedAtUtc,
            averageCpuPercent: parsedActivity.averageCpuPercent,
            networkBytesPerHour: parsedActivity.networkBytesPerHour,
            sampleCount: parsedActivity.sampleCount,
            referenceUtc,
            freshness: activityFreshness,
          },
          sha256,
        ),
        accountAlias: intent.accountAlias,
        region: intent.region,
        resourceId: intent.resourceId,
        kind: 'ec2-activity',
        sourceObservationIds: [...inventoryItem.sourceObservationIds],
        summary: `EC2 activity (${parsedActivity.source}): avgCpu=${parsedActivity.averageCpuPercent}%, network=${parsedActivity.networkBytesPerHour} B/hr, samples=${parsedActivity.sampleCount} over [${parsedActivity.window.startUtc}, ${parsedActivity.window.endUtc})`,
        measuredValue: `${parsedActivity.averageCpuPercent}% CPU / ${parsedActivity.networkBytesPerHour} B/hr`,
        unit: 'cpu%+bytes/hr',
        window: parsedActivity.window,
        freshness: activityFreshness,
        redactionLevel: 'redacted-alias',
      }),
    );
  } else if (inventoryItem.currentState === 'running' && intent.expectedState !== 'running') {
    evidenceItems.push(
      parseEvidence({
        schemaVersion: SCHEMA_VERSION_V1,
        evidenceId: deterministicId(
          'evd-ec2-act-missing',
          {
            accountAlias: intent.accountAlias,
            region: intent.region,
            resourceId: intent.resourceId,
            referenceUtc,
          },
          sha256,
        ),
        accountAlias: intent.accountAlias,
        region: intent.region,
        resourceId: intent.resourceId,
        kind: 'ec2-activity',
        sourceObservationIds: [...inventoryItem.sourceObservationIds],
        summary: 'No EC2 CPU/network activity telemetry available to verify whether instance is idle or actively running.',
        measuredValue: 'missing',
        unit: 'cpu%+bytes/hr',
        window: null,
        freshness: activityFreshness,
        redactionLevel: 'redacted-alias',
      }),
    );
  }

  const inProtectedWindow = intent.protectedWindows.some(
    (w) => refMs >= Date.parse(w.startUtc) && refMs < Date.parse(w.endUtc),
  );
  const inPlannedWindow = intent.plannedWorkWindows.some(
    (w) => refMs >= Date.parse(w.startUtc) && refMs < Date.parse(w.endUtc),
  );
  const isProtectedStatus =
    intent.protectionStatus === 'protected' || intent.protectionStatus === 'guard-infrastructure';
  const protectedTagMatches = findProtectedTagMatches(
    inventoryItem.instanceSpecs.tags,
    intent.protectedTagKeys,
  );
  const hasProtectedTag =
    protectedTagMatches.length > 0 || inventoryItem.instanceSpecs.protectedTagDetected === true;

  if (inventoryItem.instanceSpecs.stopProtectionKnown === false) {
    staleOrInconsistentReasons.push(
      'EC2 DisableApiStop protection state is unknown (missing from DescribeInstanceAttribute); target remains ineligible for stop proposals.',
    );
  }
  for (const warn of inventoryItem.instanceSpecs.specsWarnings ?? []) {
    if (!staleOrInconsistentReasons.includes(warn)) {
      staleOrInconsistentReasons.push(warn);
    }
  }

  const runningStartMs =
    builtInventory.runningSinceUtc !== null
      ? Date.parse(builtInventory.runningSinceUtc)
      : Date.parse(inventoryItem.firstEventAtUtc);
  const runningAgeSeconds = Math.floor((refMs - runningStartMs) / 1000);
  const endedPlannedEndMsList = intent.plannedWorkWindows
    .map((w) => Date.parse(w.endUtc))
    .filter((endMs) => endMs <= refMs);
  const latestEndedPlannedWindowEndMs =
    endedPlannedEndMsList.length > 0 ? Math.max(...endedPlannedEndMsList) : null;
  const postPlannedAgeSeconds =
    latestEndedPlannedWindowEndMs !== null
      ? Math.floor((refMs - latestEndedPlannedWindowEndMs) / 1000)
      : null;

  // Key incidentId on redacted workload scope so out-of-order delayed 'pending'
  // notifications preserve the same incident identity.
  const incidentId = deterministicId(
    'inc-ec2',
    {
      accountAlias: intent.accountAlias,
      region: intent.region,
      resourceId: intent.resourceId,
      class: 'ec2-forgotten-instance',
    },
    sha256,
  );

  const blockedReasons: string[] = [];
  let status: IncidentStatus = 'open';
  let explanation = '';
  let proposalDecisionReason = '';
  let proposal: Ec2StopProposal | null = null;

  const isTooNewOrPostPlannedCooldown =
    runningAgeSeconds < minRunningAgeSeconds ||
    (postPlannedAgeSeconds !== null && postPlannedAgeSeconds < minRunningAgeSeconds);

  const activityWindowInvalidReasons: string[] = [];
  if (parsedActivity !== null) {
    if (measurementFreshnessStatus !== 'fresh') {
      activityWindowInvalidReasons.push(
        `EC2 activity measurement window end (${parsedActivity.window.endUtc}) is stale at decision time (${referenceUtc}) (${(measurementElapsedMs / 1000).toFixed(3)}s > ${effectiveActivityAgeSeconds}s limit).`,
      );
    } else if (retrievalFreshnessStatus !== 'fresh') {
      activityWindowInvalidReasons.push(
        `EC2 activity retrieval telemetry is ${retrievalFreshnessStatus} at decision time (${referenceUtc}).`,
      );
    }
    if (Date.parse(parsedActivity.window.endUtc) > refMs) {
      activityWindowInvalidReasons.push(
        `EC2 activity window end (${parsedActivity.window.endUtc}) exceeds referenceUtc (${referenceUtc}).`,
      );
    }
    if (Date.parse(parsedActivity.window.startUtc) < runningStartMs) {
      activityWindowInvalidReasons.push(
        'EC2 activity observation window precedes the current running state transition.',
      );
    }
    if (
      latestEndedPlannedWindowEndMs !== null &&
      Date.parse(parsedActivity.window.startUtc) < latestEndedPlannedWindowEndMs
    ) {
      activityWindowInvalidReasons.push(
        'EC2 activity observation window overlaps declared planned work window.',
      );
    }
    if (parsedActivity.sampleCount < minActivitySamples) {
      activityWindowInvalidReasons.push(
        `EC2 activity sample count (${parsedActivity.sampleCount}) is below required minimum (${minActivitySamples}).`,
      );
    }
  }

  const isActivityActive =
    parsedActivity !== null &&
    activityWindowInvalidReasons.length === 0 &&
    (parsedActivity.averageCpuPercent > maxCpuPercentForIdle ||
      parsedActivity.networkBytesPerHour > maxNetworkBytesPerHourForIdle);

  if (isProtectedStatus || inProtectedWindow || hasProtectedTag) {
    status = 'protected-preserved';
    const reason = isProtectedStatus
      ? `Target protectionStatus is '${intent.protectionStatus}'; EC2 workload preserved.`
      : inProtectedWindow
        ? 'EC2 instance is inside an active protected live slot window; workload preserved.'
        : protectedTagMatches.length > 0
          ? `EC2 instance carries protected tag(s) [${protectedTagMatches.join(', ')}]; workload preserved.`
          : 'EC2 instance carries a redacted protection tag signal; workload preserved.';
    blockedReasons.push(reason);
    explanation = `EC2 instance (${inventoryItem.instanceSpecs.instanceType}, $${inventoryItem.totalHourlyRunningUsd.displayUsd}/hr) is protected and preserved unchanged.`;
    proposalDecisionReason = `No proposal generated: ${reason}`;
  } else if (inPlannedWindow) {
    status = 'suppressed-planned';
    const reason = 'EC2 instance is running inside its declared planned-work window.';
    blockedReasons.push(reason);
    explanation = `EC2 instance running inside declared planned-work window; stop proposal suppressed while tracking $${inventoryItem.totalHourlyRunningUsd.displayUsd}/hr burn.`;
    proposalDecisionReason = `No proposal generated: ${reason}`;
  } else if (staleOrInconsistentReasons.length > 0 || inventoryItem.coverageStatus !== 'complete') {
    status = 'insufficient-evidence';
    for (const reason of staleOrInconsistentReasons) {
      blockedReasons.push(reason);
    }
    if (inventoryItem.coverageStatus !== 'complete') {
      blockedReasons.push(
        `EC2 price coverage is ${inventoryItem.coverageStatus}; missing rates: ${inventoryItem.missingPrices.join(', ')}.`,
      );
    }
    const summaryReason = blockedReasons.join(' ');
    explanation = `Incomplete or stale EC2 evidence prevents a safe cost-based stop proposal. ${summaryReason}`;
    proposalDecisionReason = `Proposal blocked by incomplete or stale evidence: ${summaryReason}`;
  } else if (inventoryItem.currentState !== 'running') {
    status = 'below-threshold';
    const reason = `EC2 instance state is '${inventoryItem.currentState}', not running.`;
    blockedReasons.push(reason);
    explanation =
      inventoryItem.currentState === 'pending'
        ? `EC2 instance is in 'pending' state (compute billing starts upon entering 'running'); residual storage/address charges accrue at $${inventoryItem.residualHourlyStoppedUsd.displayUsd}/hr.`
        : `EC2 instance is '${inventoryItem.currentState}'; compute is $0.00/hr while residual storage/address charges continue at $${inventoryItem.residualHourlyStoppedUsd.displayUsd}/hr.`;
    proposalDecisionReason = `No stop proposal needed: ${reason}`;
  } else if (intent.expectedState === 'running') {
    status = 'below-threshold';
    const reason = `Workload intent specifies expectedState='running'; stop proposal suppressed.`;
    blockedReasons.push(reason);
    explanation = `EC2 instance (${inventoryItem.instanceSpecs.instanceType}, $${inventoryItem.totalHourlyRunningUsd.displayUsd}/hr) matches declared expectedState='running'.`;
    proposalDecisionReason = `No stop proposal needed: ${reason}`;
  } else if (isTooNewOrPostPlannedCooldown) {
    status = 'open';
    const reason =
      runningAgeSeconds < minRunningAgeSeconds
        ? `Unexpected running state detected (${runningAgeSeconds}s old < ${minRunningAgeSeconds}s minimum idle threshold); monitoring workload before classifying as forgotten.`
        : `Post-planned cooldown active (${String(postPlannedAgeSeconds)}s since planned window ended < ${minRunningAgeSeconds}s); withholding stop proposal.`;
    blockedReasons.push(reason);
    explanation = `EC2 instance (${inventoryItem.instanceSpecs.instanceType}, $${inventoryItem.totalHourlyRunningUsd.displayUsd}/hr) recorded in immediate inventory, but running age is below the forgotten-work threshold. ${reason}`;
    proposalDecisionReason = `No stop proposal generated yet: ${reason}`;
  } else if (parsedActivity === null || activityWindowInvalidReasons.length > 0) {
    status = 'insufficient-evidence';
    if (parsedActivity === null) {
      blockedReasons.push(
        'Missing fresh EC2 activity telemetry; positive idle confirmation is required before proposing stop.',
      );
    } else {
      for (const reason of activityWindowInvalidReasons) {
        blockedReasons.push(reason);
      }
    }
    const summaryReason = blockedReasons.join(' ');
    explanation = `EC2 instance is aged past expected '${intent.expectedState}' window, but cannot be stopped without fresh post-window idle telemetry. ${summaryReason}`;
    proposalDecisionReason = `Proposal blocked by missing or stale activity evidence: ${summaryReason}`;
  } else if (isActivityActive) {
    status = 'below-threshold';
    const reason = `EC2 instance exhibits active workload utilization (${parsedActivity.averageCpuPercent}% CPU, ${parsedActivity.networkBytesPerHour} B/hr network); not forgotten/idle.`;
    blockedReasons.push(reason);
    explanation = `EC2 instance (${inventoryItem.instanceSpecs.instanceType}, $${inventoryItem.totalHourlyRunningUsd.displayUsd}/hr) is actively working (${parsedActivity.averageCpuPercent}% CPU); stop proposal suppressed.`;
    proposalDecisionReason = `No stop proposal needed: ${reason}`;
  } else if (
    inventoryItem.instanceSpecs.rootDeviceType !== 'ebs' ||
    inventoryItem.instanceSpecs.managedByGroup ||
    inventoryItem.instanceSpecs.stopProtectionEnabled ||
    intent.protectionStatus !== 'opted-in' ||
    !intent.optedInActions.includes('stop-ec2-instance')
  ) {
    status = 'open';
    if (inventoryItem.instanceSpecs.rootDeviceType !== 'ebs') {
      blockedReasons.push('Instance-store root device workloads cannot be safely stopped without data loss.');
    }
    if (inventoryItem.instanceSpecs.managedByGroup) {
      blockedReasons.push('Managed-group EC2 instances are excluded from standalone stop.');
    }
    if (inventoryItem.instanceSpecs.stopProtectionEnabled) {
      blockedReasons.push('EC2 StopProtection is enabled on the instance.');
    }
    if (
      intent.protectionStatus !== 'opted-in' ||
      !intent.optedInActions.includes('stop-ec2-instance')
    ) {
      blockedReasons.push('Workload is not opted into stop-ec2-instance.');
    }
    explanation = `Forgotten running EC2 instance ($${inventoryItem.totalHourlyRunningUsd.displayUsd}/hr) is ineligible for automatic stop: ${blockedReasons.join(' ')}`;
    proposalDecisionReason = `No proposal generated: ${blockedReasons.join(' ')}`;
  } else {
    status = 'awaiting-approval';
    const runningHourly = builtInventory.totalRunningRational;
    const residualHourly = builtInventory.residualStoppedRational;
    const horizonRat = rationalFromNumber(horizonHours);
    const baselineHorizon = mulRational(runningHourly, horizonRat);
    const stoppedResidualHorizon = mulRational(residualHourly, horizonRat);
    const avoidableHorizon = maxRational(
      ZERO_USD,
      subRational(baselineHorizon, stoppedResidualHorizon),
    );
    const expiresAtUtc = new Date(Date.parse(referenceUtc) + proposalTtlSeconds * 1000).toISOString();
    const observedPreState = {
      state: inventoryItem.currentState,
      stopProtectionEnabled: inventoryItem.instanceSpecs.stopProtectionEnabled,
      rootDeviceType: inventoryItem.instanceSpecs.rootDeviceType,
      managedByGroup: inventoryItem.instanceSpecs.managedByGroup,
    };
    const proposalDigest = sha256(
      canonicalizeEc2ProposalForDigest({
        accountAlias: intent.accountAlias,
        region: intent.region,
        resourceId: intent.resourceId,
        service: 'aws-ec2',
        action: 'stop-ec2-instance',
        observedPreState,
        policyVersion,
        expiresAtUtc,
      }),
    );

    proposal = {
      schemaVersion: SCHEMA_VERSION_V1,
      proposalId: deterministicId('prop-ec2', { incidentId, proposalDigest }, sha256),
      incidentId,
      accountAlias: intent.accountAlias,
      region: intent.region,
      resourceId: intent.resourceId,
      service: 'aws-ec2',
      mode: 'ask',
      dryRun: true,
      action: 'stop-ec2-instance',
      observedPreState,
      expectedEffects: {
        horizonHours: formatExactDecimal(horizonRat),
        baselineHorizonCostUsd: toMoney(baselineHorizon),
        stoppedResidualHorizonCostUsd: toMoney(stoppedResidualHorizon),
        estimatedAvoidableCostUsd: toMoney(avoidableHorizon),
        residualChargesNote: `Residual EBS (${inventoryItem.instanceSpecs.attachedEbsGb} GB ${inventoryItem.instanceSpecs.ebsVolumeType}) and public IPv4 ($${inventoryItem.residualHourlyStoppedUsd.displayUsd}/hr, $${toMoney(stoppedResidualHorizon).displayUsd}/${horizonHours}h) continue after stop.`,
        undoLimitsNote:
          'Restarting the EBS-backed instance restores running state if unchanged, but in-memory session state is lost and unassociated public IPs may change.',
      },
      citedEvidenceIds: evidenceItems.map((e) => e.evidenceId),
      policyVersion,
      expiresAtUtc,
      proposalDigest,
    };

    explanation = `Idle EC2 instance (${inventoryItem.instanceSpecs.instanceType}, ${Math.floor(runningAgeSeconds / 60)} min running, ${parsedActivity.averageCpuPercent}% CPU) costs $${inventoryItem.totalHourlyRunningUsd.displayUsd}/hr. Stopping avoids $${proposal.expectedEffects.estimatedAvoidableCostUsd.displayUsd} compute over ${horizonHours}h while $${proposal.expectedEffects.stoppedResidualHorizonCostUsd.displayUsd} in EBS/IPv4 residual charges continue.`;
    proposalDecisionReason = `Dry-run Ask proposal ${proposal.proposalId} recommends stopping the idle opted-in EBS-backed instance: saves $${proposal.expectedEffects.estimatedAvoidableCostUsd.displayUsd} over ${horizonHours}h ($${inventoryItem.residualHourlyStoppedUsd.displayUsd}/hr residual continues).`;
  }

  const severity =
    status === 'protected-preserved' || status === 'awaiting-approval'
      ? 'high'
      : status === 'insufficient-evidence'
        ? 'medium'
        : 'info';

  return parseEc2IncidentAssessment({
    schemaVersion: SCHEMA_VERSION_V1,
    isSynthetic: inventoryItem.isSynthetic,
    inventoryItem,
    incidentId,
    dedupeKey: `${intent.accountAlias}:${intent.region}:${intent.resourceId}:ec2-forgotten-instance`,
    accountAlias: intent.accountAlias,
    region: intent.region,
    resourceId: intent.resourceId,
    service: 'aws-ec2',
    class: 'ec2-forgotten-instance',
    status,
    severity,
    firstObservedUtc: inventoryItem.firstEventAtUtc,
    lastObservedUtc: referenceUtc,
    detectorVersion,
    priceVersion: catalog.priceVersion,
    evidence: evidenceItems,
    proposal,
    proposalDecisionReason,
    blockedReasons,
    explanation,
  });
}
