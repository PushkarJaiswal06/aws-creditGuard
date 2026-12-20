/**
 * Live AWS adapters for the EC2 forgotten-instance path (R14 live / A-EC2).
 *
 * Everything here is a narrow boundary: AWS responses are untrusted input and are
 * normalised into small typed records before any decision code sees them.
 */
import {
  CloudWatchClient,
  GetMetricDataCommand,
  type MetricDataQuery,
} from '@aws-sdk/client-cloudwatch';
import {
  DescribeInstanceAttributeCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  EC2Client,
  StartInstancesCommand,
  StopInstancesCommand,
  type Instance,
} from '@aws-sdk/client-ec2';
import { GetProductsCommand, PricingClient } from '@aws-sdk/client-pricing';
import {
  SCHEMA_VERSION_V1,
  parseEc2PriceCatalog,
  type Ec2InstanceState,
  type Ec2PriceCatalog,
} from '@credit-guard/contracts';

export const CREDIT_GUARD_OPT_IN_TAG = 'credit-guard:opt-in';
export const CREDIT_GUARD_PROTECTED_TAG = 'credit-guard:protected';
const MANAGED_GROUP_TAGS = [
  'aws:autoscaling:groupName',
  'aws:ec2spot:fleet-request-id',
  'aws:ec2:fleet-id',
  'eks:nodegroup-name',
  'aws:elasticmapreduce:job-flow-id',
];

export type LiveEc2VolumeType = 'gp3' | 'gp2' | 'io2' | 'io1' | 'st1' | 'sc1' | 'standard' | 'unknown';

export interface LiveEc2Instance {
  readonly instanceId: string;
  readonly state: Ec2InstanceState;
  readonly launchTimeUtc: string;
  readonly instanceType: string;
  readonly operatingSystem: 'Linux' | 'Windows' | 'RHEL' | null;
  readonly tenancy: 'shared' | 'dedicated' | 'host';
  readonly rootDeviceType: 'ebs' | 'instance-store';
  readonly volumes: readonly { readonly volumeType: LiveEc2VolumeType; readonly sizeGb: number }[];
  readonly volumesComplete: boolean;
  readonly elasticIpCount: number;
  readonly stopProtectionEnabled: boolean | null;
  readonly managedByGroup: boolean;
  readonly isSpot: boolean;
  readonly tags: Readonly<Record<string, string>>;
}

export interface Ec2LiveClient {
  listInstances(params: { readonly maxInstances: number }): Promise<readonly LiveEc2Instance[]>;
  describeInstance(instanceId: string): Promise<LiveEc2Instance | null>;
  stopInstance(instanceId: string): Promise<{ readonly previousState: string; readonly currentState: string }>;
  startInstance(instanceId: string): Promise<{ readonly previousState: string; readonly currentState: string }>;
}

export interface Ec2ActivityReading {
  readonly averageCpuPercent: number | null;
  readonly networkBytesTotal: number;
  readonly sampleCount: number;
}

export interface Ec2ActivityReader {
  read(params: {
    readonly instanceId: string;
    readonly startUtc: string;
    readonly endUtc: string;
  }): Promise<Ec2ActivityReading>;
}

export interface Ec2PriceCatalogReader {
  read(params: {
    readonly region: string;
    readonly computeKeys: readonly {
      readonly instanceType: string;
      readonly operatingSystem: 'Linux' | 'Windows' | 'RHEL';
      readonly tenancy: 'shared' | 'dedicated' | 'host';
    }[];
    readonly volumeTypes: readonly LiveEc2VolumeType[];
    readonly includePublicIpv4: boolean;
    readonly nowUtc: string;
  }): Promise<Ec2PriceCatalog | null>;
}

const INSTANCE_ID = /^i-[a-f0-9]{8,17}$/;

export function assertInstanceId(instanceId: string): string {
  if (!INSTANCE_ID.test(instanceId)) {
    throw new Error('Expected a valid EC2 instance ID');
  }
  return instanceId;
}

function mapState(raw: string | undefined): Ec2InstanceState {
  switch (raw) {
    case 'pending':
    case 'running':
    case 'stopping':
    case 'stopped':
    case 'shutting-down':
    case 'terminated':
      return raw;
    default:
      throw new Error(`Unrecognised EC2 instance state '${String(raw)}'`);
  }
}

function mapOs(instance: Instance): LiveEc2Instance['operatingSystem'] {
  const details = instance.PlatformDetails ?? '';
  if (details === 'Linux/UNIX') return 'Linux';
  if (details.startsWith('Red Hat Enterprise Linux') && !details.includes('with')) return 'RHEL';
  if (details === 'Windows') return 'Windows';
  return null;
}

function mapTenancy(raw: string | undefined): LiveEc2Instance['tenancy'] {
  if (raw === 'dedicated') return 'dedicated';
  if (raw === 'host') return 'host';
  return 'shared';
}

function mapVolumeType(raw: string | undefined): LiveEc2VolumeType {
  switch (raw) {
    case 'gp3':
    case 'gp2':
    case 'io2':
    case 'io1':
    case 'st1':
    case 'sc1':
    case 'standard':
      return raw;
    default:
      return 'unknown';
  }
}

function tagsOf(instance: Instance): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const tag of instance.Tags ?? []) {
    if (typeof tag.Key === 'string' && tag.Key.length > 0 && tag.Key.length <= 128) {
      tags[tag.Key] = String(tag.Value ?? '').slice(0, 256);
    }
  }
  return tags;
}

export function createAwsSdkEc2LiveClient(params: {
  readonly region: string;
  readonly client?: EC2Client;
}): Ec2LiveClient {
  const ec2 = params.client ?? new EC2Client({ region: params.region });

  async function normalise(instances: readonly Instance[]): Promise<LiveEc2Instance[]> {
    const volumeIds = instances.flatMap((i) =>
      (i.BlockDeviceMappings ?? [])
        .map((m) => m.Ebs?.VolumeId)
        .filter((v): v is string => typeof v === 'string'),
    );
    const volumes = new Map<string, { volumeType: LiveEc2VolumeType; sizeGb: number }>();
    for (let i = 0; i < volumeIds.length; i += 200) {
      const chunk = volumeIds.slice(i, i + 200);
      const res = await ec2.send(new DescribeVolumesCommand({ VolumeIds: chunk }));
      for (const vol of res.Volumes ?? []) {
        if (vol.VolumeId && typeof vol.Size === 'number' && vol.Size > 0) {
          volumes.set(vol.VolumeId, { volumeType: mapVolumeType(vol.VolumeType), sizeGb: vol.Size });
        }
      }
    }
    const out: LiveEc2Instance[] = [];
    for (const instance of instances) {
      if (!instance.InstanceId || !INSTANCE_ID.test(instance.InstanceId) || !instance.LaunchTime) continue;
      const tags = tagsOf(instance);
      const attached = (instance.BlockDeviceMappings ?? [])
        .map((m) => m.Ebs?.VolumeId)
        .filter((v): v is string => typeof v === 'string');
      const resolved = attached.map((id) => volumes.get(id)).filter((v) => v !== undefined);
      let stopProtectionEnabled: boolean | null = null;
      try {
        const attr = await ec2.send(
          new DescribeInstanceAttributeCommand({
            InstanceId: instance.InstanceId,
            Attribute: 'disableApiStop',
          }),
        );
        stopProtectionEnabled = attr.DisableApiStop?.Value === true;
      } catch {
        stopProtectionEnabled = null;
      }
      const elasticIpCount = (instance.NetworkInterfaces ?? []).reduce((count, ni) => {
        const owner = ni.Association?.IpOwnerId;
        return owner && owner !== 'amazon' ? count + 1 : count;
      }, 0);
      out.push({
        instanceId: instance.InstanceId,
        state: mapState(instance.State?.Name),
        launchTimeUtc: new Date(instance.LaunchTime).toISOString().replace(/\.\d{3}Z$/, 'Z'),
        instanceType: String(instance.InstanceType ?? 'unknown'),
        operatingSystem: mapOs(instance),
        tenancy: mapTenancy(instance.Placement?.Tenancy),
        rootDeviceType: instance.RootDeviceType === 'instance-store' ? 'instance-store' : 'ebs',
        volumes: resolved,
        volumesComplete: resolved.length === attached.length,
        elasticIpCount,
        stopProtectionEnabled,
        managedByGroup:
          MANAGED_GROUP_TAGS.some((k) => k in tags) || instance.InstanceLifecycle === 'spot',
        isSpot: instance.InstanceLifecycle === 'spot',
        tags,
      });
    }
    return out;
  }

  return {
    async listInstances({ maxInstances }) {
      const collected: Instance[] = [];
      let nextToken: string | undefined;
      do {
        const res = await ec2.send(
          new DescribeInstancesCommand({
            Filters: [
              { Name: 'instance-state-name', Values: ['pending', 'running', 'stopping', 'stopped'] },
            ],
            MaxResults: 100,
            NextToken: nextToken,
          }),
        );
        for (const reservation of res.Reservations ?? []) {
          for (const instance of reservation.Instances ?? []) collected.push(instance);
        }
        nextToken = res.NextToken;
      } while (nextToken && collected.length < maxInstances);
      return normalise(collected.slice(0, maxInstances));
    },
    async describeInstance(instanceId) {
      assertInstanceId(instanceId);
      try {
        const res = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
        const found = (res.Reservations ?? []).flatMap((r) => r.Instances ?? []);
        if (found.length !== 1) return null;
        const [normalised] = await normalise(found);
        return normalised ?? null;
      } catch (error) {
        if (error instanceof Error && error.name === 'InvalidInstanceID.NotFound') return null;
        throw error;
      }
    },
    async stopInstance(instanceId) {
      assertInstanceId(instanceId);
      const res = await ec2.send(new StopInstancesCommand({ InstanceIds: [instanceId] }));
      const change = res.StoppingInstances?.[0];
      return {
        previousState: String(change?.PreviousState?.Name ?? 'unknown'),
        currentState: String(change?.CurrentState?.Name ?? 'unknown'),
      };
    },
    async startInstance(instanceId) {
      assertInstanceId(instanceId);
      const res = await ec2.send(new StartInstancesCommand({ InstanceIds: [instanceId] }));
      const change = res.StartingInstances?.[0];
      return {
        previousState: String(change?.PreviousState?.Name ?? 'unknown'),
        currentState: String(change?.CurrentState?.Name ?? 'unknown'),
      };
    },
  };
}

/** CPUUtilization (Average) and NetworkIn+NetworkOut (Sum) over basic 5-minute monitoring. */
export function createAwsSdkEc2ActivityReader(params: {
  readonly region: string;
  readonly client?: CloudWatchClient;
}): Ec2ActivityReader {
  const cw = params.client ?? new CloudWatchClient({ region: params.region });
  return {
    async read({ instanceId, startUtc, endUtc }) {
      assertInstanceId(instanceId);
      const dims = [{ Name: 'InstanceId', Value: instanceId }];
      const query = (id: string, metric: string, stat: string): MetricDataQuery => ({
        Id: id,
        MetricStat: {
          Metric: { Namespace: 'AWS/EC2', MetricName: metric, Dimensions: dims },
          Period: 300,
          Stat: stat,
        },
        ReturnData: true,
      });
      const res = await cw.send(
        new GetMetricDataCommand({
          StartTime: new Date(startUtc),
          EndTime: new Date(endUtc),
          ScanBy: 'TimestampAscending',
          MetricDataQueries: [
            query('cpu', 'CPUUtilization', 'Average'),
            query('netin', 'NetworkIn', 'Sum'),
            query('netout', 'NetworkOut', 'Sum'),
          ],
        }),
      );
      const series = (id: string) =>
        (res.MetricDataResults ?? []).find((r) => r.Id === id)?.Values ?? [];
      const cpu = series('cpu').filter((v) => Number.isFinite(v));
      const net = [...series('netin'), ...series('netout')].filter((v) => Number.isFinite(v) && v >= 0);
      return {
        averageCpuPercent:
          cpu.length > 0 ? Math.min(100, Math.max(0, cpu.reduce((a, b) => a + b, 0) / cpu.length)) : null,
        networkBytesTotal: net.reduce((a, b) => a + b, 0),
        sampleCount: cpu.length,
      };
    },
  };
}

const PRICING_TENANCY = { shared: 'Shared', dedicated: 'Dedicated', host: 'Host' } as const;

function firstOnDemandUsd(
  priceListItem: string,
): { usd: string; sku: string; effective: string; usagetype: string } | null {
  try {
    const parsed = JSON.parse(priceListItem) as {
      product?: { sku?: string; attributes?: { usagetype?: string } };
      terms?: {
        OnDemand?: Record<
          string,
          {
            effectiveDate?: string;
            priceDimensions?: Record<string, { pricePerUnit?: { USD?: string }; beginRange?: string }>;
          }
        >;
      };
    };
    const terms = Object.values(parsed.terms?.OnDemand ?? {});
    for (const term of terms) {
      for (const dim of Object.values(term.priceDimensions ?? {})) {
        const usd = dim.pricePerUnit?.USD;
        if (typeof usd === 'string' && /^\d+(\.\d+)?$/.test(usd) && (dim.beginRange ?? '0') === '0') {
          return {
            usd: usd.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, ''),
            sku: String(parsed.product?.sku ?? 'unknown'),
            effective: String(term.effectiveDate ?? ''),
            usagetype: String(parsed.product?.attributes?.usagetype ?? ''),
          };
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Reads on-demand rates from the AWS Price List API (us-east-1 endpoint) for exactly the
 * instance types, EBS volume types and public IPv4 meter the sweep needs. Any rate it
 * cannot read is simply absent, so the detector reports partial coverage rather than
 * guessing a price.
 */
export function createAwsSdkEc2PriceCatalogReader(params?: {
  readonly client?: PricingClient;
}): Ec2PriceCatalogReader {
  const pricing = params?.client ?? new PricingClient({ region: 'us-east-1' });
  async function getOne(
    serviceCode: string,
    filters: Record<string, string>,
    acceptUsageType: (usagetype: string) => boolean = () => true,
  ): Promise<{ usd: string; sku: string; effective: string } | null> {
    const res = await pricing.send(
      new GetProductsCommand({
        ServiceCode: serviceCode,
        Filters: Object.entries(filters).map(([Field, Value]) => ({ Type: 'TERM_MATCH', Field, Value })),
        MaxResults: 20,
      }),
    );
    for (const item of res.PriceList ?? []) {
      // SDK v3 returns LazyJsonString wrappers whose string form is the product JSON.
      const raw = typeof item === 'string' ? item : String(item);
      const found = firstOnDemandUsd(raw.startsWith('{') ? raw : JSON.stringify(item));
      if (found && Number(found.usd) > 0 && acceptUsageType(found.usagetype)) return found;
    }
    return null;
  }
  return {
    async read({ region, computeKeys, volumeTypes, includePublicIpv4, nowUtc }) {
      const priceVersion = `ec2-live-${nowUtc.slice(0, 13).replace(/[-:T]/g, '')}`;
      const interval = (effective: string) => ({
        startUtc:
          /^\d{4}-\d{2}-\d{2}T/.test(effective) && Date.parse(effective) <= Date.parse(nowUtc)
            ? new Date(Date.parse(effective)).toISOString().replace(/\.\d{3}Z$/, 'Z')
            : '2020-01-01T00:00:00Z',
        endUtc: new Date(Date.parse(nowUtc) + 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      });
      const rates: unknown[] = [];
      const seen = new Set<string>();
      for (const key of computeKeys) {
        const id = `${region}-ec2-${key.instanceType}-${key.operatingSystem}-${key.tenancy}`.toLowerCase();
        if (seen.has(id)) continue;
        seen.add(id);
        const found = await getOne('AmazonEC2', {
          regionCode: region,
          instanceType: key.instanceType,
          operatingSystem: key.operatingSystem,
          tenancy: PRICING_TENANCY[key.tenancy],
          preInstalledSw: 'NA',
          capacitystatus: 'Used',
          licenseModel: 'No License required',
        }, (u) => u.includes('BoxUsage:') && !u.includes('HostBoxUsage') && !u.includes('DedicatedUsage'));
        if (!found) continue;
        rates.push({
          schemaVersion: SCHEMA_VERSION_V1,
          priceVersion,
          rateId: id.replace(/[^a-z0-9-]/g, '-'),
          service: 'aws-ec2',
          region,
          sku: found.sku,
          meter: 'ec2-compute',
          unit: 'instance-hours',
          dimensions: {
            instanceType: key.instanceType,
            operatingSystem: key.operatingSystem,
            tenancy: key.tenancy,
          },
          currency: 'USD',
          ratePerUnitUsd: found.usd,
          effectiveInterval: interval(found.effective),
          source: 'aws-price-list-api',
          roundingMode: 'HALF_UP',
        });
      }
      for (const volumeType of new Set(volumeTypes)) {
        if (volumeType === 'unknown') continue;
        const found = await getOne(
          'AmazonEC2',
          { regionCode: region, productFamily: 'Storage', volumeApiName: volumeType },
          (u) => u.endsWith(`EBS:VolumeUsage.${volumeType}`) || (volumeType === 'standard' && u.endsWith('EBS:VolumeUsage')),
        );
        if (!found) continue;
        rates.push({
          schemaVersion: SCHEMA_VERSION_V1,
          priceVersion,
          rateId: `${region}-ebs-${volumeType}`,
          service: 'aws-ec2',
          region,
          sku: found.sku,
          meter: 'ebs-storage',
          unit: 'gb-months',
          dimensions: { ebsVolumeType: volumeType },
          currency: 'USD',
          ratePerUnitUsd: found.usd,
          effectiveInterval: interval(found.effective),
          source: 'aws-price-list-api',
          roundingMode: 'HALF_UP',
        });
      }
      if (includePublicIpv4) {
        const found = await getOne('AmazonVPC', {
          regionCode: region,
          productFamily: 'VPC Public IPv4 Address',
          group: 'VPCPublicIPv4Address',
        });
        if (found) {
          rates.push({
            schemaVersion: SCHEMA_VERSION_V1,
            priceVersion,
            rateId: `${region}-public-ipv4`,
            service: 'aws-ec2',
            region,
            sku: found.sku,
            meter: 'public-ipv4',
            unit: 'address-hours',
            dimensions: {},
            currency: 'USD',
            ratePerUnitUsd: found.usd,
            effectiveInterval: interval(found.effective),
            source: 'aws-price-list-api',
            roundingMode: 'HALF_UP',
          });
        }
      }
      if (rates.length === 0) return null;
      return parseEc2PriceCatalog({
        schemaVersion: SCHEMA_VERSION_V1,
        priceVersion,
        publishedAtUtc: nowUtc,
        currency: 'USD',
        rates,
      });
    },
  };
}
